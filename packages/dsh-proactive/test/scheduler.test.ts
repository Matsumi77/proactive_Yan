import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProactiveScheduler } from "../src/scheduler.js";
import { WakeDriver } from "../src/wake.js";
import type { WorkspaceWakePort } from "../src/workspace.js";
import { ProactiveStore } from "../src/store.js";
import { resolveConfig, type ProactiveConfig, type QuietHours } from "../src/config.js";
import type { Alarm, RunDecision } from "../src/domain.js";

function alarm(id: string, overrides: Partial<Alarm> = {}): Alarm {
  return {
    id,
    ownerSessionId: "s1",
    target: { mode: "resume", sessionId: "s1" },
    type: "once",
    trigger: { at: "2026-09-02T00:00:00.000Z" },
    prompt: "p" + id,
    respectQuietHours: false,
    timeZone: "UTC",
    status: "scheduled",
    nextDueAt: "2026-09-01T00:00:00.000Z",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    runCount: 0,
    lastRunAt: null,
    ...overrides
  };
}

/** every-alarm helper: type + trigger in one call. */
function everyAlarm(id: string, everySeconds: number, anchor: string, jitterSeconds?: number, overrides: Partial<Alarm> = {}): Alarm {
  return alarm(id, {
    type: "every",
    trigger: { everySeconds, anchor, ...(jitterSeconds !== undefined ? { jitterSeconds } : {}) },
    ...overrides
  });
}

const BASE_NOW = Date.parse("2026-09-01T09:00:00.000Z");

/**
 * Persistent store writes are fire-and-forget in these tests; a racing
 * async persist can re-create files inside the dir while rmSync walks it,
 * surfacing as ENOTEMPTY. Retry briefly before giving up. Async so the
 * event loop can drain the pending persist completion between attempts.
 */
async function rmSyncSafe(dir: string, maxAttempts = 20): Promise<void> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      /* busy: an in-flight persist re-created a file; yield and retry */
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

interface Outcome {
  outcome: "ok" | "busy" | "failed" | "skipped" | "defer";
  sessionId?: string;
  skipReason?: string;
  deferUntilMs?: number;
  error?: string;
  permanent?: boolean;
  analysis?: { decision: RunDecision; budgetDelta: number; note?: string; reasoningSummary?: string; replySummary?: string };
}

interface Harness {
  store: ProactiveStore;
  scheduler: ProactiveScheduler;
  fired: Alarm[];
  outcomes: Outcome[];
  dir: string;
  clock: { t: number };
  config: ProactiveConfig;
  flush(cond?: () => boolean): Promise<void>;
}

async function harness(opts: { quietHours?: QuietHours; maxRetriesPerFire?: number; random?: () => number } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-"));
  const config = resolveConfig(dir);
  config.quietHours = opts.quietHours ?? { start: "23:00", end: "08:00", timeZone: "UTC" };
  if (opts.maxRetriesPerFire !== undefined) config.maxRetriesPerFire = opts.maxRetriesPerFire;
  const store = new ProactiveStore(dir);
  const clock = { t: BASE_NOW };
  const fired: Alarm[] = [];
  const outcomes: Outcome[] = [];
  const scheduler = new ProactiveScheduler({
    store,
    config,
    runWake: async (alarm) => {
      fired.push(alarm);
      const first = outcomes.shift() ?? { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
      return first;
    },
    now: () => clock.t,
    ...(opts.random !== undefined ? { random: opts.random } : {}),
    log: () => undefined
  });
  const flush = async (cond?: () => boolean) => {
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 10));
      if (cond === undefined || cond()) return;
    }
  };
  return { store, scheduler, fired, outcomes, dir, clock, config, flush };
}

test("due one-shot fires and completes; run record written", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.store.addAlarm(alarm("a1"));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("a1")?.status === "completed");
  assert.equal(h.fired.length, 1);
  assert.equal(h.store.getAlarm("a1")?.status, "completed");
  assert.equal(h.store.getAlarm("a1")?.runCount, 1);
  const runs = readFileSync(join(h.dir, "runs.jsonl"), "utf8");
  assert.match(runs, /"decision":"no_reply"/);
});

test("wake summaries round-trip from analysis to runs.jsonl and listRecentRuns", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({
    outcome: "ok",
    analysis: { decision: "no_reply", budgetDelta: 0, reasoningSummary: "该提醒昨天已处理过，静默收尾。", replySummary: "" }
  });
  h.store.addAlarm(alarm("s1"));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("s1")?.status === "completed");
  const runs = readFileSync(join(h.dir, "runs.jsonl"), "utf8");
  assert.match(runs, /"reasoningSummary":"该提醒昨天已处理过，静默收尾。"/);
  const rows = await h.store.listRecentRuns(10);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.reasoningSummary, "该提醒昨天已处理过，静默收尾。");
  assert.equal(rows[0]!.decision, "no_reply");
});

test("skipped runs carry no summary fields", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  // Budget exhausted → a quiet-hours-respecting wake is skipped (no analysis summaries).
  h.store.addAlarm(alarm("k1", { respectQuietHours: true }));
  h.config.maxDeliveriesPerDay = 1;
  await h.store.spendBudget("2026-09-01", 1);
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("k1")?.runCount === 1);
  const rows = await h.store.listRecentRuns(10);
  assert.equal(rows[0]!.decision, "skipped");
  assert.equal(rows[0]!.reasoningSummary, undefined);
  assert.equal(rows[0]!.replySummary, undefined);
});

test("runWake skip outcome: once completes with the reason in the run record, never retried", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  // The destination resolver found nothing eligible (only archived /
  // subagent / plugin-created sessions): a legitimate no-op, not a failure.
  h.outcomes.push({
    outcome: "skipped",
    skipReason: "workspace ws-a has no eligible session to wake (only archived, subagent-owned, or this plugin's own created sessions); use target_mode new to wake a fresh session"
  });
  h.store.addAlarm(alarm("sk1"));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("sk1")?.status === "completed");
  assert.equal(h.fired.length, 1, "a skip is terminal for the occurrence — no retry");
  assert.equal(h.store.getAlarm("sk1")?.runCount, 1);
  const runs = readFileSync(join(h.dir, "runs.jsonl"), "utf8");
  assert.match(runs, /"decision":"skipped"/);
  assert.match(runs, /"note":"workspace ws-a has no eligible session to wake/);
  const rows = await h.store.listRecentRuns(10);
  assert.equal(rows[0]!.budgetDelta, 0);
});

test("runWake skip outcome: every alarm advances to the next grid occurrence", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({ outcome: "skipped", skipReason: "no session is running preset dev" });
  h.store.addAlarm(everyAlarm("sk2", 3600, "2026-09-01T08:00:00.000Z"));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("sk2")?.runCount === 1);
  const alarmRow = h.store.getAlarm("sk2")!;
  assert.equal(alarmRow.status, "scheduled");
  assert.equal(alarmRow.nextDueAt, "2026-09-01T10:00:00.000Z"); // next grid point strictly after BASE_NOW
});

test("runWake skip outcome does not burn the hourly cap", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  // With a 1-per-hour cap, a skipped fire must not consume the window: the
  // next alarm's real wake still runs instead of being deflected.
  h.config.maxWakeupsPerHour = 1;
  h.outcomes.push({ outcome: "skipped", skipReason: "nothing eligible" });
  h.outcomes.push({ outcome: "ok", analysis: { decision: "no_reply", budgetDelta: 0 } });
  h.store.addAlarm(alarm("skipA"));
  h.store.addAlarm(alarm("skipB"));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("skipB")?.runCount === 1);
  assert.equal(h.fired.length, 2, "the skipped fire leaves the hourly window intact for skipB");
  assert.equal(h.store.getAlarm("skipA")?.status, "completed");
  assert.equal(h.store.getAlarm("skipB")?.status, "completed");
});

test("every advances to the next anchor", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  const anchor = BASE_NOW - 300_000;
  h.store.addAlarm(everyAlarm("r1", 300, new Date(anchor).toISOString(), undefined, { nextDueAt: new Date(BASE_NOW - 1).toISOString() }));
  h.scheduler.start();
  await h.flush(() => h.fired.length >= 1 && h.store.getAlarm("r1")?.runCount === 1);
  assert.equal(h.store.getAlarm("r1")?.status, "scheduled");
  assert.equal(h.store.getAlarm("r1")?.runCount, 1);
  assert.ok(Date.parse(h.store.getAlarm("r1")!.nextDueAt) > BASE_NOW);
});

test("jittered every: pre-drawn delay lands on top of the anchor grid", async (tctx) => {
  // random()=1 -> delay = jitter_seconds*1000 fully applied; random()=0 -> the bare grid.
  const anchor = BASE_NOW - 3600_000;
  {
    const h = await harness({ random: () => 1 });
    tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
    h.store.addAlarm(everyAlarm("j1", 3600, new Date(anchor).toISOString(), 600, { nextDueAt: new Date(BASE_NOW - 1).toISOString() }));
    h.scheduler.start();
    await h.flush(() => h.fired.length >= 1 && h.store.getAlarm("j1")?.runCount === 1);
    // grid = anchor + 2*3600s = now + 3600s; plus the full 600s delay.
    assert.equal(Date.parse(h.store.getAlarm("j1")!.nextDueAt), BASE_NOW + 3600_000 + 600_000);
  }
  {
    const h = await harness({ random: () => 0 });
    tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
    h.store.addAlarm(everyAlarm("j2", 3600, new Date(anchor).toISOString(), 600, { nextDueAt: new Date(BASE_NOW - 1).toISOString() }));
    h.scheduler.start();
    await h.flush(() => h.fired.length >= 1 && h.store.getAlarm("j2")?.runCount === 1);
    assert.equal(Date.parse(h.store.getAlarm("j2")!.nextDueAt), BASE_NOW + 3600_000);
  }
});

test("busy defers and advances after maxRetriesPerFire", async (tctx) => {
  const h = await harness({ maxRetriesPerFire: 2 });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({ outcome: "busy" }, { outcome: "busy" });
  h.store.addAlarm(alarm("b1"));
  h.scheduler.start();
  await h.flush(() => h.fired.length >= 1 && h.store.getAlarm("b1")?.status === "scheduled" && Date.parse(h.store.getAlarm("b1")!.nextDueAt) > BASE_NOW);
  assert.equal(h.fired.length, 1); // first attempt: busy -> deferred 30s
  assert.equal(h.store.getAlarm("b1")?.status, "scheduled");
  // advance the clock past the retry window: second busy attempt hits maxRetriesPerFire=2
  h.clock.t += 31_000;
  h.scheduler.requestDrive();
  await h.flush(() => h.store.getAlarm("b1")?.status === "completed");
  assert.equal(h.fired.length, 2);
  assert.equal(h.store.getAlarm("b1")?.status, "completed"); // max retries reached -> skip+advance
});

test("failed once alarm terminates after maxRetriesPerFire", async (tctx) => {
  const h = await harness({ maxRetriesPerFire: 2 });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({ outcome: "failed", error: "first boom" }, { outcome: "failed", error: "second boom" });
  h.store.addAlarm(alarm("f1"));
  h.scheduler.start();
  await h.flush(() => h.fired.length >= 1 && h.store.getAlarm("f1")?.status === "scheduled" && Date.parse(h.store.getAlarm("f1")!.nextDueAt) > BASE_NOW);
  assert.equal(h.fired.length, 1);
  assert.equal(h.store.getAlarm("f1")?.status, "scheduled");
  // The failure echo is persisted while the alarm is still retrying.
  assert.equal(h.store.getAlarm("f1")?.lastError, "first boom");
  assert.equal(h.store.getAlarm("f1")?.lastErrorAt, new Date(BASE_NOW).toISOString());
  h.clock.t += 31_000;
  h.scheduler.requestDrive();
  await h.flush(() => h.store.getAlarm("f1")?.status === "failed");
  assert.equal(h.fired.length, 2);
  assert.equal(h.store.getAlarm("f1")?.status, "failed");
  assert.equal(h.store.getAlarm("f1")?.lastError, "second boom");
  assert.equal(h.store.getAlarm("f1")?.lastErrorAt, new Date(BASE_NOW + 31_000).toISOString());
});

test("failed wake records the driver's error text in the run note (not as reasoningSummary)", async (tctx) => {
  const h = await harness({ maxRetriesPerFire: 1 });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({ outcome: "failed", error: "cannot get property \"agent\" without inject", sessionId: "session-wake-target-1" });
  const a = alarm("ferr");
  h.store.addAlarm(a);
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("ferr")?.status === "failed");
  const runs = readFileSync(join(h.dir, "runs.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const failed = runs.find((run) => run["decision"] === "failed");
  assert.ok(failed !== undefined, "a failed run record must exist");
  assert.match(String(failed["note"]), /wake failed \(attempt 1\): cannot get property "agent" without inject/);
  assert.equal(failed["sessionId"], "session-wake-target-1", "the wake session id must land in sessionId, not reasoningSummary");
  assert.equal(failed["reasoningSummary"], undefined, "the misfiled historical sessionId-as-reasoningSummary must not regress");
});

test("failed repeating alarm advances to next occurrence after maxRetriesPerFire", async (tctx) => {
  const h = await harness({ maxRetriesPerFire: 2 });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({ outcome: "failed", error: "still broken" }, { outcome: "failed", error: "still broken" });
  const anchor = BASE_NOW - 7200_000;
  h.store.addAlarm(everyAlarm("fr1", 3600, new Date(anchor).toISOString(), undefined, { nextDueAt: new Date(BASE_NOW - 1).toISOString() }));
  h.scheduler.start();
  await h.flush(() => h.fired.length >= 1 && h.store.getAlarm("fr1")?.status === "scheduled" && Date.parse(h.store.getAlarm("fr1")!.nextDueAt) > BASE_NOW);
  assert.equal(h.fired.length, 1);
  assert.equal(h.store.getAlarm("fr1")?.status, "scheduled");
  h.clock.t += 31_000;
  h.scheduler.requestDrive();
  await h.flush(() => h.fired.length === 2 && h.store.getAlarm("fr1")?.status === "scheduled" && Date.parse(h.store.getAlarm("fr1")!.nextDueAt) === BASE_NOW + 31_000 + 3600_000);
  assert.equal(h.fired.length, 2);
  assert.equal(h.store.getAlarm("fr1")?.status, "scheduled");
  assert.equal(Date.parse(h.store.getAlarm("fr1")!.nextDueAt), BASE_NOW + 31_000 + 3600_000);
  // Advancing keeps the failure echo so the panel/list surfaces why it failed.
  assert.equal(h.store.getAlarm("fr1")?.lastError, "still broken");
  assert.equal(h.store.getAlarm("fr1")?.lastErrorAt, new Date(BASE_NOW + 31_000).toISOString());
});

test("a transient failure echo is cleared by a later successful retry", async (tctx) => {
  const h = await harness({ maxRetriesPerFire: 3 });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push(
    { outcome: "failed", error: "transient wake failure" },
    { outcome: "ok", analysis: { decision: "no_reply", budgetDelta: 0 } }
  );
  h.store.addAlarm(alarm("echo1", { nextDueAt: new Date(BASE_NOW).toISOString() }));
  h.scheduler.start();
  await h.flush(() => h.fired.length >= 1 && h.store.getAlarm("echo1")?.status === "scheduled" && Date.parse(h.store.getAlarm("echo1")!.nextDueAt) > BASE_NOW);
  const failed = h.store.getAlarm("echo1")!;
  assert.equal(failed.status, "scheduled");
  assert.equal(failed.lastError, "transient wake failure");
  assert.equal(failed.lastErrorAt, new Date(BASE_NOW).toISOString());
  // Durable before the retry: a restart mid-retry still explains the failure.
  const reloaded = await ProactiveStore.load(h.dir);
  assert.equal(reloaded.store.getAlarm("echo1")?.lastError, "transient wake failure");
  // past the 30s retry window: success clears the echo and completes the once alarm
  h.clock.t += 31_000;
  h.scheduler.requestDrive();
  await h.flush(() => h.store.getAlarm("echo1")?.status === "completed");
  const cleared = h.store.getAlarm("echo1")!;
  assert.equal(cleared.status, "completed");
  assert.equal("lastError" in cleared, false);
  assert.equal("lastErrorAt" in cleared, false);
});

test("permanent wake failures terminate once and repeating alarms immediately without retry spin", async (tctx) => {
  // once alarm: one attempt -> failed, never rescheduled
  const once = await harness({ maxRetriesPerFire: 4 });
  tctx.after(async () => { once.scheduler.stop(); rmSyncSafe(once.dir); });
  once.outcomes.push({ outcome: "failed", error: "fork unavailable: parent session could not be read", permanent: true });
  once.store.addAlarm(alarm("perm-once", { nextDueAt: new Date(BASE_NOW).toISOString() }));
  once.scheduler.start();
  await once.flush(() => once.store.getAlarm("perm-once")?.status === "failed");
  const onceAlarm = once.store.getAlarm("perm-once")!;
  assert.equal(onceAlarm.status, "failed");
  assert.equal(onceAlarm.lastError, "fork unavailable: parent session could not be read");
  assert.equal(onceAlarm.lastErrorAt, new Date(BASE_NOW).toISOString());
  assert.equal(once.fired.length, 1, "permanent failures never retry");
  // A later drive finds nothing scheduled: no retry spin.
  once.clock.t += 31_000;
  once.scheduler.requestDrive();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(once.fired.length, 1);
  const runs = readFileSync(join(once.dir, "runs.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(runs.filter((run) => run["decision"] === "failed").length, 1, "one failed run record, no retry records");

  // repeating alarm: terminates as failed too (no advance, no retry)
  const rep = await harness({ maxRetriesPerFire: 4 });
  tctx.after(async () => { rep.scheduler.stop(); rmSyncSafe(rep.dir); });
  rep.outcomes.push({ outcome: "failed", error: "parent session has no completed turn", permanent: true });
  rep.store.addAlarm(everyAlarm("perm-every", 3600, "2026-09-01T08:00:00.000Z", undefined, { nextDueAt: new Date(BASE_NOW).toISOString() }));
  rep.scheduler.start();
  await rep.flush(() => rep.store.getAlarm("perm-every")?.status === "failed");
  const repAlarm = rep.store.getAlarm("perm-every")!;
  assert.equal(repAlarm.status, "failed");
  assert.equal(repAlarm.lastError, "parent session has no completed turn");
  assert.equal(rep.fired.length, 1, "a permanent repeating failure terminates instead of retrying");
  rep.clock.t += 31_000;
  rep.scheduler.requestDrive();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(rep.fired.length, 1);
});

test("every alarm drifts based on actual wake time with jitter", async (tctx) => {
  // Wake occurs at BASE_NOW + 15 minutes (900s). The next due instant must be
  // computed from that actual wake time, not the original anchor.
  const wakeOffset = 900_000;
  const h = await harness({ random: () => 0.5 });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.clock.t += wakeOffset; // actual wake runs at 09:15:00
  h.outcomes.push({ outcome: "ok", analysis: { decision: "no_reply", budgetDelta: 0 } });
  // every 1 hour (3600s), jitter 300s -> jitter delay = 150s (150_000ms)
  h.store.addAlarm(everyAlarm("drift1", 3600, "2026-09-01T08:00:00.000Z", 300, { nextDueAt: new Date(BASE_NOW + wakeOffset - 1).toISOString() }));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("drift1")?.runCount === 1);
  const row = h.store.getAlarm("drift1")!;
  assert.equal(row.status, "scheduled");
  // Next due = (BASE_NOW + 900s) + 3600s + 150s
  const expected = (BASE_NOW + wakeOffset) + 3600_000 + 150_000;
  assert.equal(Date.parse(row.nextDueAt), expected);
});

test("visible reply outcome spends budget", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({ outcome: "ok", analysis: { decision: "reply", budgetDelta: 1 } });
  h.store.addAlarm(alarm("v1"));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("v1")?.status === "completed");
  assert.equal(h.store.budgetFor("2026-09-01"), 1);
});

test("quiet hours drop quiet-respecting once alarms; user-requested alarms are exempt", async (tctx) => {
  const h = await harness({ quietHours: { start: "00:00", end: "23:59", timeZone: "UTC" } });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({ outcome: "ok", analysis: { decision: "no_reply", budgetDelta: 0 } });
  h.store.addAlarm(alarm("q1", { respectQuietHours: true }));
  h.store.addAlarm(alarm("q2", { respectQuietHours: false }));
  h.scheduler.start();
  await h.flush(() => h.fired.length >= 1 && h.store.getAlarm("q1")?.runCount === 1);
  // the model-initiated alarm is dropped (no late re-delivery), the user-requested one fired
  assert.equal(h.fired.length, 1);
  assert.equal(h.fired[0]?.id, "q2");
  assert.equal(h.store.getAlarm("q1")?.status, "completed");
  assert.equal(h.store.getAlarm("q1")?.runCount, 1);
  const runs = readFileSync(join(h.dir, "runs.jsonl"), "utf8");
  assert.match(runs, /quiet hours: once alarm due inside the quiet window is dropped/);
});

test("quiet hours fast-forward a repeating alarm to the first anchor outside the window", async (tctx) => {
  const h = await harness({ quietHours: { start: "09:00", end: "17:00", timeZone: "UTC" } });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  // BASE_NOW is 09:00Z (window start): occurrences 09:30..16:30 are inside,
  // 17:00 is the first one outside (the window end is exclusive).
  h.store.addAlarm(everyAlarm("ff1", 1800, "2026-09-01T08:00:00.000Z", undefined, { respectQuietHours: true, nextDueAt: "2026-09-01T09:00:00.000Z" }));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("ff1")?.runCount === 1);
  assert.equal(h.fired.length, 0, "no wake ran");
  const row = h.store.getAlarm("ff1")!;
  assert.equal(row.status, "scheduled");
  assert.equal(row.nextDueAt, "2026-09-01T17:00:00.000Z");
  assert.equal(row.runCount, 1, "the dropped occurrence is consumed");
  assert.equal(row.lastRunAt, "2026-09-01T09:00:00.000Z"); // the dropped instant
  const rows = await h.store.listRecentRuns(10);
  assert.equal(rows.length, 1, "one skipped run per window entry, not per occurrence");
  assert.match(rows[0]!.note ?? "", /quiet hours: skipped 15 occurrences/);
});

test("quiet hours fast-forward a cron alarm across the window", async (tctx) => {
  const h = await harness({ quietHours: { start: "09:00", end: "17:00", timeZone: "UTC" } });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.store.addAlarm(alarm("ff2", {
    type: "cron",
    trigger: { expr: "*/15 * * * *" },
    respectQuietHours: true,
    nextDueAt: "2026-09-01T09:00:00.000Z"
  }));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("ff2")?.runCount === 1);
  const row = h.store.getAlarm("ff2")!;
  assert.equal(row.status, "scheduled");
  assert.equal(row.nextDueAt, "2026-09-01T17:00:00.000Z"); // 09:15..16:45 are inside (31 occurrences)
  assert.equal(row.runCount, 1, "the dropped occurrence is consumed");
  const rows = await h.store.listRecentRuns(10);
  assert.match(rows[0]!.note ?? "", /skipped 31 occurrences/);
});

test("an occurrence exactly at the quiet window end fires normally", async (tctx) => {
  const h = await harness({ quietHours: { start: "08:00", end: "09:00", timeZone: "UTC" } });
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({ outcome: "ok", analysis: { decision: "no_reply", budgetDelta: 0 } });
  h.store.addAlarm(alarm("edge1", { respectQuietHours: true, nextDueAt: "2026-09-01T09:00:00.000Z" }));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("edge1")?.status === "completed");
  assert.equal(h.fired[0]?.id, "edge1"); // 09:00 is outside (end exclusive)
  assert.equal(h.store.getAlarm("edge1")?.status, "completed");
});

test("defer outcome re-arms at the driver's absolute time without recording", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.outcomes.push({ outcome: "defer", deferUntilMs: BASE_NOW + 120_000 });
  h.outcomes.push({ outcome: "ok", analysis: { decision: "no_reply", budgetDelta: 0 } });
  h.store.addAlarm(alarm("d1"));
  h.scheduler.start();
  await h.flush(() => Date.parse(h.store.getAlarm("d1")!.nextDueAt) === BASE_NOW + 120_000);
  assert.equal(h.fired.length, 1);
  assert.equal(h.store.getAlarm("d1")?.status, "scheduled");
  assert.equal(h.store.getAlarm("d1")?.runCount, 0, "deferral records no run");
  assert.equal((await h.store.listRecentRuns(10)).length, 0);
  // after the defer elapses, the wake runs and completes normally
  h.clock.t = BASE_NOW + 121_000;
  h.scheduler.requestDrive();
  await h.flush(() => h.store.getAlarm("d1")?.status === "completed");
  assert.equal(h.store.getAlarm("d1")?.runCount, 1);
});

test("daily budget gate skips quiet-respecting wakes at the cap", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  await h.store.spendBudget("2026-09-01", h.config.maxDeliveriesPerDay);
  h.store.addAlarm(alarm("c1", { respectQuietHours: true }));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("c1")?.runCount === 1);
  assert.equal(h.fired.length, 0);
  assert.equal(h.store.getAlarm("c1")?.status, "completed"); // skip + advance
  const runs = readFileSync(join(h.dir, "runs.jsonl"), "utf8");
  assert.match(runs, /"decision":"skipped"/);
});

test("boot overdue policy notify-only skips instead of firing", async (tctx) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-"));
  const config = resolveConfig(dir);
  config.bootOverduePolicy = "notify-only";
  const store = new ProactiveStore(dir);
  const clock = { t: BASE_NOW };
  let fired = 0;
  const scheduler = new ProactiveScheduler({
    store,
    config,
    runWake: async () => { fired += 1; return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } }; },
    now: () => clock.t,
    log: () => undefined
  });
  tctx.after(async () => { scheduler.stop(); rmSyncSafe(dir); });
  store.addAlarm(alarm("n1"));
  scheduler.start();
  for (let i = 0; i < 50 && store.getAlarm("n1")?.runCount !== 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(fired, 0);
  assert.equal(store.getAlarm("n1")?.status, "completed");
});

test("arms a real timer and fires a future-due alarm", async (tctx) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-"));
  const config = resolveConfig(dir);
  const store = new ProactiveStore(dir);
  const t0 = Date.now();
  let fired = 0;
  const scheduler = new ProactiveScheduler({
    store,
    config,
    runWake: async () => { fired += 1; return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } }; },
    now: () => BASE_NOW + (Date.now() - t0),
    log: () => undefined
  });
  tctx.after(async () => { scheduler.stop(); rmSyncSafe(dir); });
  store.addAlarm(alarm("t1", { nextDueAt: new Date(BASE_NOW + 150).toISOString() }));
  scheduler.start();
  // real timer fires ~150ms later; wait for the terminal state, not just the fire
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && store.getAlarm("t1")?.status !== "completed") await new Promise((r) => setTimeout(r, 25));
  assert.equal(fired, 1);
  assert.equal(store.getAlarm("t1")?.status, "completed");
});

test("persists in-flight while the wake runs, then completes", async (tctx) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-"));
  const config = resolveConfig(dir);
  const store = new ProactiveStore(dir);
  const observed: string[] = [];
  const scheduler = new ProactiveScheduler({
    store,
    config,
    runWake: async (a) => {
      // The scheduler must have marked the alarm in-flight before calling us.
      observed.push(store.getAlarm(a.id)?.status ?? "missing");
      return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
    },
    now: () => BASE_NOW,
    log: () => undefined
  });
  tctx.after(async () => { scheduler.stop(); rmSyncSafe(dir); });
  store.addAlarm(alarm("w1"));
  scheduler.start();
  await (async () => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && store.getAlarm("w1")?.status !== "completed") await new Promise((r) => setTimeout(r, 20));
  })();
  assert.equal(observed[0], "in-flight");
  assert.equal(store.getAlarm("w1")?.status, "completed");
  // a new scheduler booting against the same store recovers an in-flight residue
  store.replaceAlarm({ ...(store.getAlarm("w1") as Alarm), status: "in-flight" });
  const booted = new ProactiveScheduler({
    store,
    config,
    runWake: async () => ({ outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } }),
    now: () => BASE_NOW,
    log: () => undefined
  });
  booted.start();
  await (async () => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && store.getAlarm("w1")?.status !== "completed") await new Promise((r) => setTimeout(r, 20));
  })();
  assert.notEqual(store.getAlarm("w1")?.status, "in-flight");
  booted.stop();
});

test("malformed every alarm fails closed without killing the drive loop", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  // a corrupt every (trigger missing) next to a healthy one-shot
  h.store.addAlarm({ ...alarm("bad1", { type: "every" as const }), trigger: undefined as never });
  h.store.addAlarm(alarm("good1"));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("good1")?.status === "completed");
  assert.equal(h.store.getAlarm("good1")?.status, "completed"); // healthy alarm still fired
  assert.equal(h.store.getAlarm("bad1")?.status, "failed");     // corrupt alarm failed closed
  assert.equal(h.fired.length, 2);                              // both were attempted, none crashed the loop
  // the chain must still accept later drives (not permanently rejected)
  h.clock.t += 31_000;
  h.scheduler.requestDrive();
  await h.flush(() => h.store.getAlarm("good1")?.status === "completed");
});

test("a throwing runWake is contained and logged without killing later alarms", async (tctx) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-"));
  const config = resolveConfig(dir);
  const store = new ProactiveStore(dir);
  const scheduler = new ProactiveScheduler({
    store,
    config,
    runWake: async (a) => {
      if (a.id === "badX") throw new Error("boom in the agent world");
      return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
    },
    now: () => BASE_NOW,
    log: () => undefined
  });
  tctx.after(async () => { scheduler.stop(); rmSyncSafe(dir); });
  store.addAlarm(alarm("badX"));
  store.addAlarm(alarm("okY"));
  scheduler.start();
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && store.getAlarm("okY")?.status !== "completed") await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.getAlarm("badX")?.status, "failed"); // contained: recorded + advanced out
  assert.equal(store.getAlarm("okY")?.status, "completed"); // the next alarm still ran
  const runs = readFileSync(join(dir, "runs.jsonl"), "utf8");
  assert.match(runs, /exception in drive/);
  // loop survives: a later drive still processes work
  scheduler.requestDrive();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.getAlarm("okY")?.status, "completed");
});

test("recovers in-flight alarms on boot as scheduled", async (tctx) => {
  const h = await harness();
  tctx.after(async () => { h.scheduler.stop(); rmSyncSafe(h.dir); });
  h.store.addAlarm(alarm("i1", { status: "in-flight" }));
  h.scheduler.start();
  await h.flush(() => h.store.getAlarm("i1")?.status !== "in-flight");
  assert.notEqual(h.store.getAlarm("i1")?.status, "in-flight");
});

test("driver.fire skipped skipReason threads through the scheduler runWake seam into the run record", async (tctx) => {
  // Guards the index.ts wiring `runWake: (alarm) => driver.fire(alarm)`: the
  // driver's skipped field name must match the scheduler's, or the note
  // silently falls back to the generic "no eligible target session".
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-seam-"));
  const config = resolveConfig(dir);
  const store = new ProactiveStore(dir);
  const port: WorkspaceWakePort = {
    resolveTarget: async () => ({ kind: "none" }),
    attach: async () => { throw new Error("must not be called"); },
    cwdOf: async () => { throw new Error("must not be called"); }
  };
  const driver = new WakeDriver({ agents: { get: () => undefined as never, resume: async () => { throw new Error("unused"); }, create: async () => { throw new Error("unused"); } }, workspaces: port, modelSelection: () => undefined, store, config, log: () => undefined });
  const scheduler = new ProactiveScheduler({
    store, config,
    runWake: async (alarm) => driver.fire(alarm), // mirror index.ts verbatim — no field adaptation
    now: () => BASE_NOW,
    log: () => undefined
  });
  tctx.after(async () => { scheduler.stop(); rmSyncSafe(dir); });
  store.addAlarm(alarm("seam1", { target: { mode: "workspace", workspaceId: "ws-a" } }));
  scheduler.start();
  for (let i = 0; i < 100 && store.getAlarm("seam1")?.status !== "completed"; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.getAlarm("seam1")?.status, "completed", "a once skip completes the occurrence");
  const runs = readFileSync(join(dir, "runs.jsonl"), "utf8");
  assert.match(runs, /"decision":"skipped"/);
  assert.match(runs, /"note":"workspace ws-a has no eligible session to wake/);
  assert.ok(!runs.includes("no eligible target session"), "the fallback string must not appear — skipReason threaded verbatim");
});

/* ---------------------------------- missed-wake (final-review blocker) ---- */

interface SchedulerInternals {
  timer: ReturnType<typeof setTimeout> | null;
  drivePending: boolean;
  driveRunning: boolean;
  claimBackoffUntil: Map<string, number>;
}

test("missed-wake regression: a requestDrive during a running pass is not dropped — the alarm that came due while A ran still fires", async (tctx) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-race-"));
  const config = resolveConfig(dir);
  config.bootOverduePolicy = "fire";
  const store = new ProactiveStore(dir);
  const clock = { t: 100000 };
  const calls: Array<{ id: string; at: number }> = [];
  let scheduler!: ProactiveScheduler;
  scheduler = new ProactiveScheduler({
    store,
    config,
    now: () => clock.t,
    runWake: async (alarm) => {
      calls.push({ id: alarm.id, at: clock.t });
      if (alarm.id === "A") {
        // A runs for 2 seconds — past B's due instant (101000) — and pings the
        // loop mid-pass, then fails permanently (the exact review counterexample).
        clock.t += 2000;
        scheduler.requestDrive();
        return { outcome: "failed" as const, error: "permanent", permanent: true };
      }
      return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
    },
    log: () => undefined
  });
  tctx.after(async () => { scheduler.stop(); await rmSyncSafe(dir); });
  store.addAlarm(alarm("A", { nextDueAt: new Date(100000).toISOString() }));
  store.addAlarm(alarm("B", { nextDueAt: new Date(101000).toISOString() }));
  scheduler.start();
  for (let i = 0; i < 100 && store.getAlarm("B")?.status !== "completed"; i++) await new Promise((r) => setTimeout(r, 10));
  // Let the chain and its pending-flag bookkeeping settle.
  await new Promise((r) => setTimeout(r, 60));
  const internals = scheduler as unknown as SchedulerInternals;
  assert.deepEqual(calls, [{ id: "A", at: 100000 }, { id: "B", at: 102000 }], "B must wake at the advanced clock instant");
  assert.equal(store.getAlarm("A")?.status, "failed");
  assert.equal(store.getAlarm("A")?.lastError, "permanent");
  assert.equal(store.getAlarm("B")?.status, "completed");
  assert.equal(internals.timer, null, "no stray timer may remain after the loop drained");
  assert.equal(internals.drivePending, false, "no pending pass may be left behind");
  assert.equal(internals.driveRunning, false);
  // No busy spin: nothing more wakes or re-arms once the table is drained.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls.length, 2);
  assert.equal(internals.timer, null);
  const persisted = await ProactiveStore.load(dir);
  assert.equal(persisted.store.getAlarm("A")?.status, "failed");
  assert.equal(persisted.store.getAlarm("B")?.status, "completed");
});

test("missed-wake regression: arm()'s 0ms re-drive catches B even when the running wake never calls requestDrive", async (tctx) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-race-arm-"));
  const config = resolveConfig(dir);
  config.bootOverduePolicy = "fire";
  const store = new ProactiveStore(dir);
  const clock = { t: 100000 };
  const calls: Array<{ id: string; at: number }> = [];
  const scheduler = new ProactiveScheduler({
    store,
    config,
    now: () => clock.t,
    runWake: async (alarm) => {
      calls.push({ id: alarm.id, at: clock.t });
      if (alarm.id === "A") {
        // Only the clock advances; the scheduler itself must notice B is due.
        clock.t += 2000;
        return { outcome: "failed" as const, error: "permanent", permanent: true };
      }
      return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
    },
    log: () => undefined
  });
  tctx.after(async () => { scheduler.stop(); await rmSyncSafe(dir); });
  store.addAlarm(alarm("A", { nextDueAt: new Date(100000).toISOString() }));
  store.addAlarm(alarm("B", { nextDueAt: new Date(101000).toISOString() }));
  scheduler.start();
  for (let i = 0; i < 100 && store.getAlarm("B")?.status !== "completed"; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 60));
  const internals = scheduler as unknown as SchedulerInternals;
  assert.deepEqual(calls, [{ id: "A", at: 100000 }, { id: "B", at: 102000 }], "arm()'s 0ms re-drive must pick up the overdue B");
  assert.equal(store.getAlarm("A")?.status, "failed");
  assert.equal(store.getAlarm("B")?.status, "completed");
  assert.equal(internals.timer, null, "the 0ms timer must not linger after B settled");
  assert.equal(internals.drivePending, false);
  assert.equal(internals.driveRunning, false);
  // No busy wait: the 0ms re-drive runs once and the drained table arms nothing.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls.length, 2);
  assert.equal(internals.timer, null);
});

test("claim regression: an alarm removed before its atomic claim is skipped without waking", async (tctx) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-claim-cancel-"));
  const config = resolveConfig(dir);
  config.bootOverduePolicy = "fire";
  const store = new ProactiveStore(dir);
  const clock = { t: 100000 };
  const woken: string[] = [];
  const scheduler = new ProactiveScheduler({
    store,
    config,
    now: () => clock.t,
    runWake: async (a) => {
      woken.push(a.id);
      return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
    },
    log: () => undefined
  });
  tctx.after(async () => { scheduler.stop(); await rmSyncSafe(dir); });
  store.addAlarm(alarm("A", { nextDueAt: new Date(100000).toISOString() }));
  await store.flush();

  // Hold the exclusive commit lock with a hanging cancel of A.
  const realPersist = store.persist.bind(store);
  let release: (() => void) | undefined;
  let persistCalls = 0;
  store.persist = () => {
    persistCalls += 1;
    if (persistCalls === 1) {
      return new Promise<void>((resolve) => { release = resolve; });
    }
    return realPersist();
  };
  const cancel = store.commitRemoveAlarms(["A"]);
  for (let i = 0; i < 100 && release === undefined; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(release !== undefined, "the cancel transaction must reach persist()");

  // The scheduler starts while the lock is held: its due scan reads the
  // committed table (A still scheduled and due), then its claim transaction
  // queues behind the cancel.
  scheduler.start();
  await new Promise((r) => setTimeout(r, 20));
  release!();
  await cancel;
  await new Promise((r) => setTimeout(r, 60));

  assert.deepEqual(woken, [], "a concurrently cancelled alarm must never reach runWake");
  assert.equal(store.getAlarm("A"), undefined);
  assert.equal(store.listAlarms().length, 0);
  assert.equal(persistCalls, 1, "the rejected claim must not issue its own persist");
  const internals = scheduler as unknown as SchedulerInternals;
  assert.equal(internals.timer, null);
  assert.equal(internals.drivePending, false);
});

test("claim regression: an alarm rescheduled to the future before its claim is skipped and left untouched", async (tctx) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-claim-move-"));
  const config = resolveConfig(dir);
  config.bootOverduePolicy = "fire";
  const store = new ProactiveStore(dir);
  const clock = { t: 100000 };
  const woken: string[] = [];
  const scheduler = new ProactiveScheduler({
    store,
    config,
    now: () => clock.t,
    runWake: async (a) => {
      woken.push(a.id);
      return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
    },
    log: () => undefined
  });
  tctx.after(async () => { scheduler.stop(); await rmSyncSafe(dir); });
  const target = alarm("A", { nextDueAt: new Date(100000).toISOString() });
  store.addAlarm(target);
  await store.flush();

  // Hold the lock with a transaction that pushes A's due instant into the future.
  const rescheduled: Alarm = { ...target, nextDueAt: new Date(200000).toISOString(), updatedAt: new Date(100000).toISOString() };
  const realPersist = store.persist.bind(store);
  let release: (() => void) | undefined;
  let persistCalls = 0;
  store.persist = () => {
    persistCalls += 1;
    if (persistCalls === 1) {
      return new Promise<void>((resolve) => { release = resolve; });
    }
    return realPersist();
  };
  const move = store.commitReplaceAlarm(rescheduled);
  for (let i = 0; i < 100 && release === undefined; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(release !== undefined, "the reschedule transaction must reach persist()");

  scheduler.start();
  await new Promise((r) => setTimeout(r, 20));
  release!();
  await move;
  await new Promise((r) => setTimeout(r, 60));

  assert.deepEqual(woken, [], "an alarm rescheduled past its scan is stale and must not wake");
  const row = store.getAlarm("A")!;
  assert.equal(row.status, "scheduled", "the claim must not overwrite the rescheduled record");
  assert.equal(row.nextDueAt, rescheduled.nextDueAt);
  assert.equal(row.updatedAt, rescheduled.updatedAt);
  assert.equal(row.runCount, 0);
  assert.equal(persistCalls, 1, "the rejected claim writes nothing (no extra persist)");
  const internals = scheduler as unknown as SchedulerInternals;
  assert.notEqual(internals.timer, null, "the rescheduled future occurrence stays armed");
  assert.equal(internals.drivePending, false);
});

/* ------------------------- claim IO-failure backoff (revision 11) -------- */

test("claim IO backoff: continuous ENOSPC on one due alarm backs off on a 30s timer instead of spinning, never blocks other alarms, and heals after recovery", async () => {
  // Cross-family final review revision 11 blocker: a claim-persist IO error
  // used to be indistinguishable from a stale claim, so the still-due
  // scheduled row was re-armed at 0ms forever (8 writes / 8 errors within
  // 100ms at a fixed clock). The claim IO failure must back THAT alarm off in
  // memory (BUSY_RETRY_MS), keep other alarms working, and after recovery +
  // crossing the backoff floor wake the alarm exactly once.
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-enospc-"));
  const config = resolveConfig(dir);
  config.bootOverduePolicy = "fire";
  const store = new ProactiveStore(dir);
  const clock = { t: 100000 };
  const woken: string[] = [];
  const logs: string[] = [];
  const scheduler = new ProactiveScheduler({
    store,
    config,
    now: () => clock.t,
    runWake: async (a) => {
      woken.push(a.id);
      return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
    },
    log: (level, message) => logs.push(level + ":" + message)
  });
  const realPersist = store.persist.bind(store);
  let persistCalls = 0;
  let diskFailed = true;
  store.persist = async () => {
    persistCalls += 1;
    if (diskFailed) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return realPersist();
  };
  const internals = scheduler as unknown as SchedulerInternals;
  try {
    // Start the scheduler and let its idle first pass settle (now=100000).
    scheduler.start();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(woken.length, 0);

    // Inject a due once alarm while the disk is failing.
    store.addAlarm(alarm("A", { nextDueAt: new Date(100000).toISOString() }));
    scheduler.requestDrive();
    // Fixed clock: give the 0ms spin all the real time it needs to show up.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(persistCalls, 1, "a failing claim must be attempted exactly once in 100ms, not spun");
    assert.equal(woken.length, 0, "no wake may run when the in-flight claim did not persist");
    assert.equal(store.getAlarm("A")?.status, "scheduled", "the record stays scheduled, not overwritten");
    assert.equal(store.getAlarm("A")?.lastError, undefined, "an IO-failed claim writes nothing to the record");
    assert.equal(logs.filter((line) => line.includes("could not be claimed for wake")).length, 1, "exactly one claim error log");
    assert.ok(logs.some((line) => line.startsWith("error:") && line.includes("ENOSPC")));
    assert.equal(internals.claimBackoffUntil.get("A"), 130000, "backoff floor = now + 30s (in-memory only)");
    assert.equal(internals.drivePending, false);
    assert.equal(internals.driveRunning, false);
    assert.notEqual(internals.timer, null, "a retry timer must be armed");
    assert.equal((internals.timer as unknown as { _idleTimeout: number })._idleTimeout, 30_000, "the retry timer must be a 30s backoff, never 0/1ms");

    // Inside the backoff window an explicit requestDrive() must not retry.
    scheduler.requestDrive();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(persistCalls, 1, "no retry while inside the backoff window");
    assert.equal(woken.length, 0);
    assert.equal(logs.filter((line) => line.includes("could not be claimed for wake")).length, 1);
    assert.equal(internals.claimBackoffUntil.get("A"), 130000);

    // Disk recovers; an independent due alarm B must commit and wake normally
    // while A stays backed off (no head-of-line blocking).
    diskFailed = false;
    store.addAlarm(alarm("B", { nextDueAt: new Date(100000).toISOString() }));
    scheduler.requestDrive();
    for (let i = 0; i < 100 && store.getAlarm("B")?.status !== "completed"; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(woken, ["B"], "the healthy alarm B wakes while A is backing off");
    assert.equal(store.getAlarm("B")?.status, "completed");
    assert.equal(store.getAlarm("A")?.status, "scheduled", "A is still backed off and untouched");
    assert.equal(internals.claimBackoffUntil.get("A"), 130000, "A's backoff floor is preserved");

    // Advance the clock past the backoff floor: A is claimed and wakes exactly once.
    clock.t += 31_000; // now = 131000 > 130000
    scheduler.requestDrive();
    await new Promise((r) => setTimeout(r, 60));
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(woken, ["B", "A"], "after recovery A wakes exactly once");
    assert.equal(store.getAlarm("A")?.status, "completed");
    assert.equal(internals.claimBackoffUntil.has("A"), false, "the backoff entry is cleared once the alarm is claimed");
    assert.equal(internals.timer, null, "nothing remains scheduled, so no timer lingers");
    assert.equal(internals.drivePending, false);
    // No busy spin after recovery either.
    const callsAfterHeal = persistCalls;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(woken.length, 2);
    assert.equal(persistCalls, callsAfterHeal);
  } finally {
    scheduler.stop();
    store.persist = realPersist;
    await rmSyncSafe(dir);
  }
});

test("claim IO backoff entry is cleared when the backed-off alarm disappears from the scheduled set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-sched-enospc-clean-"));
  const config = resolveConfig(dir);
  config.bootOverduePolicy = "fire";
  const store = new ProactiveStore(dir);
  const clock = { t: 100000 };
  const woken: string[] = [];
  const scheduler = new ProactiveScheduler({
    store,
    config,
    now: () => clock.t,
    runWake: async (a) => {
      woken.push(a.id);
      return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
    },
    log: () => undefined
  });
  const realPersist = store.persist.bind(store);
  let persistCalls = 0;
  store.persist = async () => {
    persistCalls += 1;
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  };
  const internals = scheduler as unknown as SchedulerInternals;
  try {
    scheduler.start();
    await new Promise((r) => setTimeout(r, 30));
    store.addAlarm(alarm("A", { nextDueAt: new Date(100000).toISOString() }));
    scheduler.requestDrive();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(internals.claimBackoffUntil.get("A"), 130000, "backoff armed after the failed claim");
    assert.notEqual(internals.timer, null, "30s retry timer armed");
    assert.equal(persistCalls, 1);

    // The backed-off alarm is removed out-of-band (cancelled by the user).
    assert.equal(store.removeAlarm("A")?.id, "A");
    scheduler.requestDrive();
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(woken, [], "the removed alarm never wakes");
    assert.equal(internals.claimBackoffUntil.has("A"), false, "arm() drops backoff entries for vanished/cancelled alarms");
    assert.equal(internals.timer, null, "no retry timer for a vanished alarm");
    assert.equal(persistCalls, 1, "no further write was attempted for the vanished alarm");
    assert.equal(internals.drivePending, false);
  } finally {
    scheduler.stop();
    store.persist = realPersist;
    await rmSyncSafe(dir);
  }
});
