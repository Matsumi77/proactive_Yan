/**
 * Unit tests for the single model-facing `proactive` tool (dsh 0.4 / M1–M3
 * single-tool refactor): schema budget, op dispatch (set / list / cancel /
 * reclaim), spread batches, prompt × note combinations, local-time + countdown
 * listing, failed-alarm surfacing and cross-session cancellation.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectToolSchema, validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { proactiveToolDefinitions, type ToolServices } from "../src/tools.js";
import { resolveConfig } from "../src/config.js";
import { SYSTEM_DEFAULT_TIME_ZONE } from "../src/zone.js";
import { DEFAULT_WAKE_PROMPT, formatLocalClock, validateSpread, sampleSpreadTimes, type Alarm, type RunRecord } from "../src/domain.js";
import { ProactiveStore } from "../src/store.js";
import { ProactiveScheduler } from "../src/scheduler.js";
import type { WakeDriver } from "../src/wake.js";

const NOW = Date.parse("2026-09-01T09:00:00.000Z");
/** Old 6-tool serialized schema baseline (researcher measurement, 0.4.0-rc.1). */
const OLD_SIX_TOOL_BASELINE_CHARS = 19705;
const SCHEMA_BUDGET_CAP = Math.floor(OLD_SIX_TOOL_BASELINE_CHARS / 2);

/**
 * Minimal in-memory store with a persist-failure switch. The atomic commit
 * methods mirror ProactiveStore's read-committed contract: mutations land on a
 * staged copy, readers keep seeing the last committed table until persist()
 * resolves, and a rejection discards the staged copy (the tool layer never
 * needs hand-written rollbacks).
 */
class FakeStore {
  corrupt = false;
  alarms: Alarm[] = [];
  failPersist = false;
  private staged: Alarm[] | null = null;
  private writeTarget(): Alarm[] { return this.staged ?? this.alarms; }
  listAlarms(): readonly Alarm[] { return this.alarms; }
  getAlarm(id: string): Alarm | undefined { return this.alarms.find((a) => a.id === id); }
  addAlarm(alarm: Alarm): void { this.writeTarget().push(alarm); }
  addAlarms(alarms: readonly Alarm[]): void { this.writeTarget().push(...alarms); }
  replaceAlarm(updated: Alarm): boolean {
    const target = this.writeTarget();
    const i = target.findIndex((a) => a.id === updated.id);
    if (i < 0) return false;
    target[i] = updated;
    return true;
  }
  removeAlarm(id: string): Alarm | undefined {
    const target = this.writeTarget();
    const i = target.findIndex((a) => a.id === id);
    if (i < 0) return undefined;
    return target.splice(i, 1)[0];
  }
  removeAlarms(ids: readonly string[]): Alarm[] {
    const target = this.writeTarget();
    const removed: Alarm[] = [];
    for (const id of ids) {
      const i = target.findIndex((a) => a.id === id);
      if (i < 0) continue;
      const [record] = target.splice(i, 1);
      if (record !== undefined) removed.push(record);
    }
    return removed;
  }
  async persist(): Promise<void> { if (this.failPersist) throw new Error("disk full"); }
  async transactAlarms<T>(mutate: () => T, options?: { persistWhen?: (result: T) => boolean }): Promise<T> {
    const staged = [...this.alarms];
    this.staged = staged;
    let result: T;
    try {
      result = mutate();
    } finally {
      this.staged = null;
    }
    if (options?.persistWhen !== undefined && !options.persistWhen(result)) return result;
    await this.persist();
    this.alarms = staged;
    return result;
  }
  commitAddAlarms(alarms: readonly Alarm[]): Promise<void> {
    return this.transactAlarms(() => { this.addAlarms(alarms); });
  }
  commitReplaceAlarm(updated: Alarm): Promise<void> {
    return this.transactAlarms(() => { this.replaceAlarm(updated); });
  }
  commitRemoveAlarms(ids: readonly string[]): Promise<Alarm[]> {
    return this.transactAlarms(() => this.removeAlarms(ids));
  }
  async flush(): Promise<void> { await this.persist(); }
  async appendRun(_record: RunRecord): Promise<void> { /* no-op */ }
  budgetFor(): number { return 0; }
  async spendBudget(): Promise<number> { return 0; }
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("waitFor timed out");
}

function seqRandom(values: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = values[index % values.length] ?? 0;
    index += 1;
    return value;
  };
}

function harness(extra: Partial<ToolServices> = {}) {
  const store = new FakeStore();
  const activeWakes = new Set<string>();
  let requestDrives = 0;
  let concluded = 0;
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-tools-"));
  const config = resolveConfig(dir);
  const services = {
    store: store as unknown as ProactiveStore,
    config,
    driver: { isActiveWake: (id: string) => activeWakes.has(id) } as unknown as WakeDriver,
    scheduler: { requestDrive: () => { requestDrives += 1; } } as unknown as ProactiveScheduler,
    now: () => NOW,
    ...extra
  } satisfies ToolServices;
  // Agent carries a live sessions facade: its own session has one user rpc
  // message carrying the browser zone, so omitted time_zone resolves there.
  const sessionsFacade = {
    get: (id: string) => (id === "s1"
      ? { events: [{ type: "user/message", time: 100, data: { source: { kind: "user", rpcId: "r1", clientTimeZone: "Asia/Tokyo" } } }] }
      : undefined)
  };
  const agent = {
    session: { id: "s1", header: { cwd: "/work" } },
    // Cordis-shaped ctx: services resolve through get(name, false), so the
    // mock exposes the sessions facade the same way the runtime does.
    ctx: { get: (name: string) => (name === "sessions" ? sessionsFacade : undefined) }
  } as unknown as Agent;
  const defs = proactiveToolDefinitions(agent, services);
  assert.equal(defs.length, 1, "exactly one model tool must be registered");
  const def = defs[0]!;
  const exec = { agent, concludeTurn: () => { concluded += 1; } } as unknown as ToolRunContext;
  const outputSchema = (def as unknown as { output: { schema: Parameters<typeof validateJsonSchemaValue>[0] } }).output.schema;
  const run = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const value = await def.execute(args, exec);
    assert.deepEqual(
      validateJsonSchemaValue(outputSchema, value as never, "value"),
      [],
      "every result must satisfy the declared output schema: " + JSON.stringify(value)
    );
    return value as Record<string, unknown>;
  };
  const cleanup = () => { rmSync(dir, { recursive: true, force: true }); };
  return {
    store, activeWakes, agent, services, def, defs, config, dir, run, cleanup, outputSchema,
    concluded: () => concluded,
    get requestDrives() { return requestDrives; }
  };
}

const code = (v: unknown): string | undefined => (v as { code?: string })["code"];
const asArray = (v: unknown): Array<Record<string, unknown>> => v as Array<Record<string, unknown>>;

async function rejectsInvalidArgs(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (err: unknown) => (err as { code?: string })["code"] === "INVALID_ARGS");
}

function v2Fixture(id: string, owner: string, status: Alarm["status"] = "scheduled", overrides: Partial<Alarm> = {}): Alarm {
  return {
    id,
    ownerSessionId: owner,
    target: { mode: "resume", sessionId: owner },
    type: "once",
    trigger: { at: "2026-09-02T00:00:00.000Z" },
    prompt: "p",
    respectQuietHours: false,
    timeZone: "UTC",
    status,
    nextDueAt: "2026-09-01T10:00:00.000Z",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    runCount: 0,
    lastRunAt: null,
    ...overrides
  };
}

/* ------------------------------------------------- single tool + schema ---- */

test("only ONE tool is registered: proactive, with the narrowed parameter surface", () => {
  const h = harness();
  try {
    const defs = proactiveToolDefinitions(h.agent, h.services);
    assert.equal(defs.length, 1);
    assert.deepEqual(defs.map((d: ToolDefinition) => d.name), ["proactive"]);
    // The six legacy tool names must all be gone.
    for (const legacy of ["proactive_set", "proactive_list", "proactive_cancel", "proactive_update", "proactive_reclaim", "proactive_update_settings"]) {
      assert.ok(!defs.some((d: ToolDefinition) => d.name === legacy), "legacy tool must not be registered: " + legacy);
    }
    const params = projectToolSchema(defs[0]!, true).parameters as { properties?: Record<string, unknown>; required?: string[] };
    const keys = Object.keys(params.properties ?? {}).sort();
    assert.deepEqual(keys, [
      "after_seconds", "all", "at", "batch_id", "cron", "every_seconds", "id", "jitter_seconds",
      "min_idle_seconds", "note", "op", "prompt", "reason", "respect_quiet_hours", "reveal_times",
      "spread", "target_session_id"
    ]);
    // Low-frequency knobs stay panel-only: none may leak into the model schema.
    for (const banned of [
      "fork", "new", "workspace", "preset", "schedule_file", "compaction", "time_zone",
      "target_mode", "target_source", "target_workspace_id", "target_workspace_path",
      "target_preset_id", "target_provider", "target_model", "wake_reason", "delivery"
    ]) {
      assert.ok(!keys.includes(banned), banned + " must not be in the tool schema");
    }
    assert.deepEqual((params.properties!["op"] as { enum?: string[] }).enum, ["set", "list", "cancel", "reclaim"]);
    assert.deepEqual(params.required, ["op"], "op is the only required parameter");
    // default_prompt / update_settings never surface as tool schema words.
    const desc = h.def.description;
    assert.ok(desc.length <= 1000, "description must stay under 1000 chars, was " + desc.length);
  } finally {
    h.cleanup();
  }
});

test("schema budget: the single proactive tool stays under half the old 6-tool baseline", () => {
  const h = harness();
  try {
    const projected = projectToolSchema(h.def, true) as { name: string; description: string; parameters: unknown };
    const serialized = JSON.stringify({ name: projected.name, description: projected.description, parameters: projected.parameters });
    assert.equal(projected.name, "proactive");
    assert.ok(
      serialized.length <= SCHEMA_BUDGET_CAP,
      "serialized proactive schema was " + serialized.length + " chars; hard cap is " + SCHEMA_BUDGET_CAP + " (half of " + OLD_SIX_TOOL_BASELINE_CHARS + ")"
    );
    // Leave margin below the hard cap: the refactor targeted <= 8000 chars.
    assert.ok(serialized.length <= 8000, "schema should stay <= 8000 chars, was " + serialized.length);
  } finally {
    h.cleanup();
  }
});

test("unknown or missing op is blocked by the closed schema gate; foreign exec is internal_error", async () => {
  const h = harness();
  try {
    const exec = { agent: h.agent, concludeTurn: () => undefined } as unknown as ToolRunContext;
    // The op enum is closed at the schema gate: update/update_settings are gone.
    await rejectsInvalidArgs(h.def.execute({ op: "update" }, exec));
    await rejectsInvalidArgs(h.def.execute({}, exec));
    await rejectsInvalidArgs(h.def.execute({ prompt: "x", after_seconds: 5 }, { agent: h.agent, concludeTurn: () => undefined } as unknown as ToolRunContext));
    const foreign = { agent: { session: { id: "s9" } }, concludeTurn: () => undefined } as unknown as ToolRunContext;
    const res = await h.def.execute({ op: "set", prompt: "x", after_seconds: 5 }, foreign) as { code?: string };
    assert.equal(res.code, "internal_error");
  } finally {
    h.cleanup();
  }
});

/* -------------------------------------------------------------- op=set ---- */

test("set: prompt × note four combinations write the right fields", async () => {
  const h = harness();
  try {
    const both = await h.run({ op: "set", prompt: "自定义提示", note: "  备注一  ", after_seconds: 300 });
    assert.equal(both["kind"], "alarm");
    const bothView = both["alarm"] as Record<string, unknown>;
    assert.equal(bothView["prompt"], "自定义提示");
    assert.equal(bothView["note"], "备注一");
    assert.equal(h.store.alarms[0]?.prompt, "自定义提示");
    assert.equal(h.store.alarms[0]?.note, "备注一");

    const noteOnly = await h.run({ op: "set", note: "只有备注", after_seconds: 300 });
    const noteOnlyView = noteOnly["alarm"] as Record<string, unknown>;
    assert.equal(h.store.alarms[1]?.prompt, h.config.defaultPrompt);
    assert.equal(h.store.alarms[1]?.prompt, DEFAULT_WAKE_PROMPT);
    assert.equal(noteOnlyView["prompt"], h.config.defaultPrompt);
    assert.equal(noteOnlyView["note"], "只有备注");

    const promptOnly = await h.run({ op: "set", prompt: "仅提示", after_seconds: 300 });
    const promptOnlyView = promptOnly["alarm"] as Record<string, unknown>;
    assert.equal(promptOnlyView["prompt"], "仅提示");
    assert.equal("note" in promptOnlyView, false, "no note -> the view carries no note key");
    assert.equal("note" in (h.store.alarms[2] ?? {}), false, "no note -> not persisted");

    const neither = await h.run({ op: "set", after_seconds: 300 });
    const neitherView = neither["alarm"] as Record<string, unknown>;
    assert.equal(neitherView["prompt"], h.config.defaultPrompt);
    assert.equal("note" in neitherView, false);
    assert.equal("note" in (h.store.alarms[3] ?? {}), false);
  } finally {
    h.cleanup();
  }
});

test("set: note is validated (single line, non-empty, bounded) and rejects before writing", async () => {
  const h = harness();
  try {
    for (const bad of ["", "   ", "line1\nline2", "line1\rline2", "x".repeat(501)]) {
      const res = await h.run({ op: "set", after_seconds: 300, note: bad });
      assert.equal(code(res), "invalid_trigger", "bad note must be invalid_trigger: " + JSON.stringify(bad));
    }
    // Non-string notes are rejected at the schema gate.
    await rejectsInvalidArgs(h.def.execute({ op: "set", after_seconds: 300, note: 42 }, { agent: h.agent, concludeTurn: () => undefined } as unknown as ToolRunContext));
    assert.equal(h.store.alarms.length, 0);
    assert.equal(h.requestDrives, 0);
    // Code-point boundary: 500 emoji are 500 code points and must pass.
    const emojiNote = "🚀".repeat(500);
    const ok = await h.run({ op: "set", after_seconds: 300, note: emojiNote });
    assert.equal(ok["kind"], "alarm");
    assert.equal((ok["alarm"] as Record<string, unknown>)["note"], emojiNote);
  } finally {
    h.cleanup();
  }
});

test("set: trigger validation (selectors, ranges, cron, jitter, quiet hours, min_idle)", async () => {
  const h = harness();
  try {
    assert.equal(code(await h.run({ op: "set", prompt: "x" })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", at: "2026-09-02T00:00:00Z", after_seconds: 5 })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", after_seconds: 0 })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", after_seconds: 10 * 365 * 86400 + 1 })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", every_seconds: 299 })), "frequency_too_high");
    assert.equal(code(await h.run({ op: "set", prompt: "x", every_seconds: 10 * 365 * 86400 + 1 })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "   ", after_seconds: 5 })), "invalid_prompt");
    // cron validation stays closed.
    assert.equal(code(await h.run({ op: "set", prompt: "x", cron: "* * * * *" })), "frequency_too_high");
    assert.equal(code(await h.run({ op: "set", prompt: "x", cron: "*/4 * * * *" })), "frequency_too_high");
    assert.equal(code(await h.run({ op: "set", prompt: "x", cron: "61 * * * *" })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", cron: "0 9 * *" })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", cron: "0 9 * * ?" })), "invalid_trigger");
    // Bad `at` values.
    assert.equal(code(await h.run({ op: "set", prompt: "x", at: "2026-09-01T09:00:00" })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", at: { date: "2026-09-02", time: "14:00:00", time_zone: "Not/AZone" } })), "invalid_time_zone");
    // jitter bounds and the every cap.
    assert.equal(code(await h.run({ op: "set", prompt: "x", every_seconds: 300, jitter_seconds: -1 })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", every_seconds: 300, jitter_seconds: 86401 })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", every_seconds: 300, jitter_seconds: 301 })), "invalid_trigger");
    await rejectsInvalidArgs(h.def.execute({ op: "set", prompt: "x", every_seconds: 300, jitter_seconds: "0.1" }, { agent: h.agent, concludeTurn: () => undefined } as unknown as ToolRunContext));
    assert.equal(code(await h.run({ op: "set", prompt: "x", after_seconds: 5, min_idle_seconds: -1 })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "set", prompt: "x", after_seconds: 5, min_idle_seconds: 86401 })), "invalid_trigger");
    await rejectsInvalidArgs(h.def.execute({ op: "set", prompt: "x", after_seconds: 5, respect_quiet_hours: "yes" }, { agent: h.agent, concludeTurn: () => undefined } as unknown as ToolRunContext));
    assert.equal(h.store.alarms.length, 0);
    assert.equal(h.requestDrives, 0);
  } finally {
    h.cleanup();
  }
});

test("set: low-frequency keys are ignored (not in schema) and never reach the alarm", async () => {
  const h = harness();
  try {
    // schedule_file alone leaves no trigger -> closed invalid_trigger, nothing stored.
    const noTrigger = await h.run({ op: "set", prompt: "x", schedule_file: "/ws/.life/wake_schedule.json" });
    assert.equal(code(noTrigger), "invalid_trigger");
    assert.equal(h.store.alarms.length, 0);
    // A legacy target_mode/compaction/time_zone/update-style key is dropped, not honored.
    const created = await h.run({
      op: "set", prompt: "x", after_seconds: 5,
      target_mode: "new", compaction: "off", time_zone: "Not/AZone", target_session_id: "s2"
    });
    const alarm = h.store.alarms[0]!;
    assert.deepEqual(alarm.target, { mode: "resume", sourceType: "session", sessionId: "s2" }, "only the high-frequency target_session_id is forwarded");
    assert.equal(alarm.compaction, "minimal", "compaction is panel-only: default minimal stays");
    assert.equal(alarm.timeZone, "Asia/Tokyo", "time_zone is not a tool arg: the session browser zone rules");
    assert.equal((created["alarm"] as Record<string, unknown>)["session_id"], "s1", "the view's session_id is the owner session");
  } finally {
    h.cleanup();
  }
});

test("set: creates once/every/cron end to end with local time, countdown and quiet-hour/min-idle knobs", async () => {
  const h = harness();
  try {
    const one = await h.run({ op: "set", prompt: "提醒喝水", after_seconds: 3600 });
    assert.equal(one["kind"], "alarm");
    const oneView = one["alarm"] as Record<string, unknown>;
    assert.equal(oneView["id"], h.store.alarms[0]?.id);
    assert.equal(oneView["session_id"], "s1");
    assert.equal(oneView["state"], "scheduled");
    assert.equal(oneView["type"], "once");
    assert.equal(oneView["countdown_seconds"], 3600);
    assert.equal(oneView["prompt"], "提醒喝水");
    assert.equal(oneView["next_due_local"], "2026-09-01 19:00:00 (+09:00, Asia/Tokyo)");
    assert.equal(h.store.alarms[0]?.timeZone, "Asia/Tokyo", "client zone from the session's newest user message");
    assert.equal(h.store.alarms[0]?.respectQuietHours, false);
    assert.equal(h.requestDrives, 1);

    const rep = await h.run({ op: "set", prompt: "检查 TODO", every_seconds: 300, jitter_seconds: 120, respect_quiet_hours: true, min_idle_seconds: 600 });
    const repView = rep["alarm"] as Record<string, unknown>;
    assert.equal(repView["type"], "every");
    assert.equal(repView["every_seconds"], 300);
    // jitter 0..120 s is baked into nextDueAt, so the countdown lands in [300, 420].
    const countdown = repView["countdown_seconds"] as number;
    assert.ok(countdown >= 300 && countdown <= 420, "jittered countdown must stay within 300..420, was " + countdown);
    assert.equal(h.store.alarms[1]?.respectQuietHours, true);
    assert.equal(h.store.alarms[1]?.minIdleSeconds, 600);
    assert.equal("min_idle_seconds" in repView, false, "the compact view has no min_idle field");

    const cron = await h.run({ op: "set", prompt: "工作日早晨", cron: "0 9 * * 1-5" });
    const cronView = cron["alarm"] as Record<string, unknown>;
    assert.equal(cronView["type"], "cron");
    assert.equal(cronView["cron"], "0 9 * * 1-5");

    const at = await h.run({ op: "set", prompt: "两点叫我", at: { date: "2026-09-02", time: "14:00:00", time_zone: "Asia/Shanghai" } });
    assert.equal(at["kind"], "alarm");
    assert.equal(h.store.alarms[3]?.timeZone, "Asia/Shanghai", "a local at object's zone is reflected on the stored alarm");
    assert.equal(h.store.alarms.length, 4);
    assert.equal(h.requestDrives, 4);
  } finally {
    h.cleanup();
  }
});

test("set: omitted time_zone falls back to the host zone when the session has no browser zone", async () => {
  const h = harness();
  try {
    const bareAgent = { session: { id: "s2" }, ctx: { get: () => undefined } } as unknown as Agent;
    const bareDef = proactiveToolDefinitions(bareAgent, h.services)[0]!;
    const exec = { agent: bareAgent, concludeTurn: () => undefined } as unknown as ToolRunContext;
    await bareDef.execute({ op: "set", prompt: "x", after_seconds: 60 }, exec);
    assert.equal(h.store.alarms[0]?.timeZone, SYSTEM_DEFAULT_TIME_ZONE);
  } finally {
    h.cleanup();
  }
});

test("set: corrupt store is closed and persistence failure rolls back", async () => {
  const h = harness();
  try {
    h.store.corrupt = true;
    assert.equal(code(await h.run({ op: "set", prompt: "x", after_seconds: 5 })), "corrupt_store");
    assert.equal(h.store.alarms.length, 0);
    h.store.corrupt = false;
    h.store.failPersist = true;
    const res = await h.run({ op: "set", prompt: "x", after_seconds: 5 });
    assert.equal(code(res), "persistence_uncertain");
    assert.equal(h.store.alarms.length, 0, "the alarm must be rolled back");
    assert.equal(h.requestDrives, 0);
  } finally {
    h.cleanup();
  }
});

/* ------------------------------------------------------------ spread ------ */

test("spread: creates count one-shot alarms in the window with a reproducible random source", async () => {
  const dirRandom = [0.5, 0.1, 0.9, 0.5];
  const h = harness({ random: seqRandom(dirRandom) });
  try {
    const res = await h.run({ op: "set", prompt: "ping", spread: { start_in_seconds: 100, end_in_seconds: 1000, count: 3 } });
    assert.equal(res["kind"], "spread");
    assert.equal(res["count"], 3);
    assert.equal(res["window_seconds"], 900);
    assert.equal(res["reveal_times"], false);
    assert.equal("times" in res, false, "reveal_times=false must not leak any concrete instant");
    const zone = "Asia/Tokyo";
    assert.equal(res["window_start_local"], formatLocalClock(NOW + 100_000, zone));
    assert.equal(res["window_end_local"], formatLocalClock(NOW + 1_000_000, zone));
    const batchId = res["batch_id"] as string;
    assert.ok(batchId.startsWith("batch_"));
    // Deterministic sampling: slack = 900 - 2*300 = 300 -> slots [30, 150, 270].
    const expectedOffsets = [100 + 30, 100 + 150 + 300, 100 + 270 + 600];
    assert.equal(h.store.alarms.length, 3);
    assert.deepEqual(h.store.alarms.map((a) => Date.parse(a.nextDueAt) - NOW), expectedOffsets.map((s) => s * 1000));
    for (const alarm of h.store.alarms) {
      assert.equal(alarm.batchId, batchId);
      assert.equal(alarm.type, "once");
      assert.equal(alarm.status, "scheduled");
      assert.equal(alarm.prompt, "ping");
      assert.equal(alarm.timeZone, zone);
      assert.ok("at" in alarm.trigger && alarm.trigger.at === alarm.nextDueAt);
      assert.equal(alarm.respectQuietHours, false);
    }
    const ids = h.store.alarms.map((a) => a.id);
    assert.equal(new Set(ids).size, 3, "every alarm gets its own id");
    assert.equal(h.requestDrives, 1, "one drive request for the whole batch");

    // Same random sequence (and same clock) reproduces batch_id and instants exactly.
    const h2 = harness({ random: seqRandom(dirRandom) });
    try {
      const res2 = await h2.run({ op: "set", prompt: "ping", spread: { start_in_seconds: 100, end_in_seconds: 1000, count: 3 } });
      assert.equal(res2["batch_id"], batchId);
      assert.deepEqual(h2.store.alarms.map((a) => a.nextDueAt), h.store.alarms.map((a) => a.nextDueAt));
    } finally {
      h2.cleanup();
    }
  } finally {
    h.cleanup();
  }
});

test("spread: reveal_times=true returns ascending local times; default hides them", async () => {
  const h = harness({ random: seqRandom([0.5, 0.1, 0.9, 0.5, 0.75, 0.2, 0.8, 0.4]), now: () => NOW });
  try {
    const hidden = await h.run({ op: "set", spread: { start_in_seconds: 100, end_in_seconds: 1000, count: 3 } });
    assert.equal("times" in hidden, false);
    const shown = await h.run({ op: "set", reveal_times: true, spread: { start_in_seconds: 100, end_in_seconds: 1000, count: 3 } });
    assert.equal(shown["reveal_times"], true);
    const times = shown["times"] as string[];
    assert.equal(times.length, 3);
    assert.deepEqual(times, [...times].sort(), "times must be ascending");
    const batchAlarms = h.store.alarms.filter((a) => a.batchId === shown["batch_id"]);
    assert.deepEqual(times, batchAlarms.map((a) => formatLocalClock(Date.parse(a.nextDueAt), "Asia/Tokyo")));
    assert.ok(shown["prompt"] === undefined);
    assert.equal(batchAlarms[0]?.prompt, h.config.defaultPrompt, "omitted prompt lands config.defaultPrompt");
  } finally {
    h.cleanup();
  }
});

test("spread: window and gap boundary behaviour", async () => {
  // slack === 0 -> deterministic uniform grid regardless of random draws.
  const h = harness({ random: seqRandom([0.5, 0.99, 0.01]) });
  try {
    await h.run({ op: "set", spread: { start_in_seconds: 10, end_in_seconds: 310, count: 2, min_gap_seconds: 300 } });
    assert.deepEqual(h.store.alarms.map((a) => (Date.parse(a.nextDueAt) - NOW) / 1000), [10, 310]);
  } finally {
    h.cleanup();
  }
  // count === 1: a single instant inside the window.
  const single = harness({ random: seqRandom([0.5, 0.5]) });
  try {
    const res = await single.run({ op: "set", spread: { start_in_seconds: 100, end_in_seconds: 200, count: 1 } });
    assert.equal(res["count"], 1);
    const offset = (Date.parse(single.store.alarms[0]!.nextDueAt) - NOW) / 1000;
    assert.ok(offset >= 100 && offset <= 200, "single spread instant must sit in the window, got " + offset);
    assert.equal(offset, 150);
  } finally {
    single.cleanup();
  }
  // random clamps: 0 -> window start, 1 -> window end, NaN -> 0.
  const edge = harness({ random: seqRandom([0.5, 1, 1]) });
  try {
    await edge.run({ op: "set", spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 2, min_gap_seconds: 300 } });
    assert.deepEqual(edge.store.alarms.map((a) => (Date.parse(a.nextDueAt) - NOW) / 1000), [700, 1000]);
  } finally {
    edge.cleanup();
  }
  const low = harness({ random: seqRandom([0.5, Number.NaN, -5]) });
  try {
    await low.run({ op: "set", spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 2, min_gap_seconds: 300 } });
    assert.deepEqual(low.store.alarms.map((a) => (Date.parse(a.nextDueAt) - NOW) / 1000), [10, 310]);
  } finally {
    low.cleanup();
  }
  // Maximum count (8) with the default gap: Math.random keeps every invariant.
  const max = harness();
  try {
    const res = await max.run({ op: "set", spread: { start_in_seconds: 10, end_in_seconds: 4000, count: 8 } });
    assert.equal(res["count"], 8);
    const offsets = max.store.alarms.map((a) => (Date.parse(a.nextDueAt) - NOW) / 1000).sort((a, b) => a - b);
    assert.equal(offsets.length, 8);
    assert.ok(offsets[0]! >= 10 && offsets[7]! <= 4000);
    for (let i = 1; i < offsets.length; i++) assert.ok(offsets[i]! - offsets[i - 1]! >= 300, "gap below min_gap_seconds");
  } finally {
    max.cleanup();
  }
});

test("spread: invalid parameters are closed errors and never write or drive", async () => {
  const h = harness({ random: seqRandom([0.5]) });
  try {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 0 } }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 9 } }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 1.5 } }, "INVALID_ARGS"], // schema: integer
      [{ spread: { start_in_seconds: 0, end_in_seconds: 1000, count: 1 } }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 100, end_in_seconds: 100, count: 1 } }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 100, end_in_seconds: 50, count: 1 } }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 10, end_in_seconds: 200, count: 2 } }, "invalid_trigger"], // default gap 300 > window 190
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 2, min_gap_seconds: 0 } }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 2, min_gap_seconds: 86401 } }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 1 }, jitter_seconds: 30 }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 1 }, at: "2026-09-02T00:00:00Z" }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 1 }, after_seconds: 5 }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 1 }, every_seconds: 300 }, "invalid_trigger"],
      [{ spread: { start_in_seconds: 10, end_in_1000: 1000, count: 1 } }, "INVALID_ARGS"], // schema: required keys missing
      [{ spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 1, bogus: true } }, "INVALID_ARGS"] // schema: closed spread object
    ];
    for (const [args, expected] of cases) {
      if (expected === "INVALID_ARGS") {
        await rejectsInvalidArgs(h.def.execute({ op: "set", ...args }, { agent: h.agent, concludeTurn: () => undefined } as unknown as ToolRunContext));
      } else {
        const res = await h.run({ op: "set", ...args });
        assert.equal(code(res), expected, "case " + JSON.stringify(args) + " -> " + JSON.stringify(res));
      }
    }
    assert.equal(h.store.alarms.length, 0);
    assert.equal(h.requestDrives, 0);
    // A bad note on a spread batch is also closed before any sample is drawn.
    assert.equal(code(await h.run({ op: "set", note: "  ", spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 1 } })), "invalid_trigger");
    assert.equal(h.store.alarms.length, 0);
    // Domain-level negative cases (unknown key inside spread -> invalid_trigger).
    for (const raw of [
      null, [], { start_in_seconds: 1, end_in_seconds: 10, count: 1.5 },
      { start_in_seconds: 1, end_in_seconds: 10, count: 1, extra: 1 }
    ]) {
      assert.throws(() => validateSpread(raw), (err: unknown) => (err as { code?: string }).code === "invalid_trigger");
    }
  } finally {
    h.cleanup();
  }
});

test("spread: corrupt store and persist failure are closed (full rollback on persist failure)", async () => {
  const h = harness({ random: seqRandom([0.5, 0.2, 0.8, 0.4]) });
  try {
    h.store.corrupt = true;
    assert.equal(code(await h.run({ op: "set", spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 3 } })), "corrupt_store");
    h.store.corrupt = false;
    h.store.failPersist = true;
    const res = await h.run({ op: "set", spread: { start_in_seconds: 10, end_in_seconds: 1000, count: 3 } });
    assert.equal(code(res), "persistence_uncertain");
    assert.equal(h.store.alarms.length, 0, "the whole batch must roll back");
    assert.equal(h.requestDrives, 0);
  } finally {
    h.cleanup();
  }
});

test("sampleSpreadTimes: pure sampler invariants without the tool layer", () => {
  const spec = validateSpread({ start_in_seconds: 5, end_in_seconds: 500, count: 4, min_gap_seconds: 60 });
  const times = sampleSpreadTimes(NOW, spec, seqRandom([0.25, 0.75, 0.5, 0.0]));
  assert.equal(times.length, 4);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.ok(times[0]! >= NOW + 5000 && times[3]! <= NOW + 500000);
  for (let i = 1; i < times.length; i++) assert.ok(times[i]! - times[i - 1]! >= 60_000);
});

test("spread batch end to end: list(batch_id) finds the batch across sessions and cancel(batch_id) clears it", async () => {
  const h = harness({ random: seqRandom([0.5, 0.1, 0.9, 0.5]) });
  try {
    const created = await h.run({ op: "set", prompt: "散布提醒", spread: { start_in_seconds: 100, end_in_seconds: 1000, count: 3 } });
    const batchId = created["batch_id"] as string;
    // list by batch_id: the whole batch is visible with its batch_id echoed on each row.
    const listed = await h.run({ op: "list", batch_id: batchId });
    assert.equal(listed["scope"], "batch");
    assert.equal(listed["batch_id"], batchId);
    const rows = asArray(listed["alarms"]);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => r["batch_id"] === batchId));
    assert.ok(rows.every((r) => r["prompt"] === "散布提醒"));
    // default list also shows the batch in this session (plus other_sessions_count 0)
    const own = await h.run({ op: "list" });
    assert.equal(asArray(own["alarms"]).length, 3);
    assert.equal(own["other_sessions_count"], 0);
    // cancel by batch_id removes every member in one go.
    const cancelled = await h.run({ op: "cancel", batch_id: batchId });
    assert.deepEqual(cancelled["cancelled_ids"], rows.map((r) => r["id"]));
    assert.equal(cancelled["cancelled_count"], 3);
    assert.equal(h.store.alarms.length, 0);
    // batch disappears from list; a second cancel is not_found.
    assert.deepEqual((await h.run({ op: "list", batch_id: batchId }))["alarms"], []);
    assert.equal(code(await h.run({ op: "cancel", batch_id: batchId })), "not_found");
    assert.equal(h.requestDrives, 2, "one drive on spread create, one on cancel");
  } finally {
    h.cleanup();
  }
});

/* -------------------------------------------------------------- op=list ---- */

function listFixture(): Alarm[] {
  return [
    v2Fixture("own-late", "s1", "scheduled", { nextDueAt: "2026-09-01T10:00:00.000Z", timeZone: "UTC", note: "late memo", batchId: "batch_x" }),
    v2Fixture("own-soon", "s1", "scheduled", { nextDueAt: "2026-09-01T09:00:30.000Z" }),
    v2Fixture("own-overdue", "s1", "scheduled", { nextDueAt: "2026-09-01T08:59:00.000Z" }),
    v2Fixture("own-inflight", "s1", "in-flight", { nextDueAt: "2026-09-01T09:10:00.000Z" }),
    v2Fixture("own-paused", "s1", "paused", { nextDueAt: "2026-09-01T09:20:00.000Z" }),
    v2Fixture("own-done", "s1", "completed"),
    v2Fixture("own-cancelled", "s1", "cancelled"),
    v2Fixture("own-failed-old", "s1", "failed", { lastError: "boom old", lastErrorAt: "2026-09-01T08:00:00.000Z", batchId: "batch_x" }),
    v2Fixture("own-failed-new", "s1", "failed", { lastError: "boom new", lastErrorAt: "2026-09-01T08:30:00.000Z" }),
    v2Fixture("own-failed-none", "s1", "failed"),
    v2Fixture("foreign-1", "s2", "scheduled", { nextDueAt: "2026-09-01T09:05:00.000Z", batchId: "batch_x" }),
    v2Fixture("foreign-failed", "s2", "failed", { lastError: "nope", lastErrorAt: "2026-09-01T08:10:00.000Z" }),
    v2Fixture("decl-child", "s1", "scheduled", { declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h", sourceId: "handle" } })
  ];
}

test("list: default scope is this session with local times, countdowns, sorted rows and other_sessions_count", async () => {
  const h = harness();
  try {
    h.store.alarms = listFixture();
    const res = await h.run({ op: "list" });
    assert.equal(res["kind"], "list");
    assert.equal(res["scope"], "session");
    assert.equal(res["session_id"], "s1");
    assert.equal(res["now_local"], "2026-09-01 18:00:00 (+09:00, Asia/Tokyo)");
    assert.equal("other_sessions" in res, false, "default scope carries no other_sessions array");
    assert.equal(res["other_sessions_count"], 2, "counts other-session visible entries (scheduled + failed)");
    const rows = asArray(res["alarms"]);
    // Live rows in due order first (overdue still schedules), then failed by
    // lastErrorAt desc (missing lastErrorAt last).
    assert.deepEqual(rows.map((r) => r["id"]), [
      "own-overdue", "own-soon", "own-inflight", "own-paused", "own-late",
      "own-failed-new", "own-failed-old", "own-failed-none"
    ]);
    const byId = Object.fromEntries(rows.map((r) => [r["id"], r]));
    assert.equal(byId["own-overdue"]["state"], "overdue");
    assert.equal(byId["own-overdue"]["countdown_seconds"], 0);
    assert.equal(byId["own-soon"]["state"], "scheduled");
    assert.equal(byId["own-soon"]["countdown_seconds"], 30);
    assert.equal(byId["own-inflight"]["state"], "in-flight");
    assert.equal(byId["own-inflight"]["countdown_seconds"], 600);
    assert.equal(byId["own-paused"]["state"], "paused");
    assert.equal(byId["own-paused"]["countdown_seconds"], 1200);
    assert.equal(byId["own-late"]["countdown_seconds"], 3600);
    // next_due_local renders in each alarm's own time zone.
    assert.equal(byId["own-late"]["next_due_local"], "2026-09-01 10:00:00 (+00:00, UTC)");
    assert.equal(byId["own-soon"]["next_due_local"], "2026-09-01 09:00:30 (+00:00, UTC)");
    assert.equal(byId["own-late"]["note"], "late memo");
    assert.equal(byId["own-late"]["batch_id"], "batch_x");
    assert.equal("note" in byId["own-soon"], false);
    // Failed rows expose last_error / last_error_at and countdown 0.
    assert.equal(byId["own-failed-new"]["state"], "failed");
    assert.equal(byId["own-failed-new"]["last_error"], "boom new");
    assert.equal(byId["own-failed-new"]["last_error_at"], "2026-09-01T08:30:00.000Z");
    assert.equal(byId["own-failed-new"]["countdown_seconds"], 0);
    assert.equal(byId["own-failed-none"]["last_error_at"], undefined);
    // completed/cancelled/declared children are never listed.
    assert.equal(rows.some((r) => r["id"] === "own-done" || r["id"] === "own-cancelled" || r["id"] === "decl-child"), false);
    // list never cleans the failed alarms out of the store.
    assert.equal(h.store.alarms.filter((a) => a.status === "failed").length, 4);
  } finally {
    h.cleanup();
  }
});

test("list: all=true groups this session's alarms and other sessions' alarms", async () => {
  const h = harness();
  try {
    h.store.alarms = listFixture();
    const res = await h.run({ op: "list", all: true });
    assert.equal(res["scope"], "all");
    const own = asArray(res["alarms"]);
    const other = asArray(res["other_sessions"]);
    assert.deepEqual(own.map((r) => r["id"]), [
      "own-overdue", "own-soon", "own-inflight", "own-paused", "own-late",
      "own-failed-new", "own-failed-old", "own-failed-none"
    ]);
    assert.deepEqual(other.map((r) => r["id"]), ["foreign-1", "foreign-failed"]);
    assert.equal(res["other_sessions_count"], 2);
    assert.equal(other[0]["session_id"], "s2");
    assert.equal(other[1]["last_error"], "nope");
  } finally {
    h.cleanup();
  }
});

test("list: batch_id filters across sessions, ignores all, and returns success when empty", async () => {
  const h = harness();
  try {
    h.store.alarms = listFixture();
    const res = await h.run({ op: "list", batch_id: "batch_x", all: true });
    assert.equal(res["scope"], "batch");
    assert.equal(res["batch_id"], "batch_x");
    assert.equal(res["other_sessions_count"], 0);
    assert.equal("other_sessions" in res, false);
    // Cross-session uncleared members (own-late, foreign-1) ordered by due,
    // then the failed member (own-failed-old).
    assert.deepEqual(asArray(res["alarms"]).map((r) => r["id"]), ["foreign-1", "own-late", "own-failed-old"]);
    const empty = await h.run({ op: "list", batch_id: "batch_missing" });
    assert.equal(empty["scope"], "batch");
    assert.equal(empty["batch_id"], "batch_missing");
    assert.deepEqual(empty["alarms"], []);
    assert.equal(empty["other_sessions_count"], 0);
  } finally {
    h.cleanup();
  }
});

test("list: every uncleared failed alarm is surfaced (no cap) with its last_error", async () => {
  const h = harness();
  try {
    h.store.alarms = Array.from({ length: 14 }, (_, i) =>
      v2Fixture("failed-" + i, "s1", "failed", { lastError: "err-" + i, lastErrorAt: "2026-09-01T08:" + String(10 + i).padStart(2, "0") + ":00.000Z" }));
    const res = await h.run({ op: "list" });
    const rows = asArray(res["alarms"]);
    assert.equal(rows.length, 14, "no silent cap on failed alarms");
    assert.deepEqual(rows.map((r) => r["id"]), Array.from({ length: 14 }, (_, i) => "failed-" + (13 - i)), "newest failure first");
    assert.ok(rows.every((r) => typeof r["last_error"] === "string" && r["state"] === "failed"));
    // A handle alarm is visible with its schedule_file and hidden children.
    h.store.alarms.push(
      v2Fixture("handle-1", "s1", "scheduled", { type: "file", trigger: { file: "/ws/.life/w.json" }, prompt: "handle", nextDueAt: "2026-09-01T11:00:00.000Z" }),
      v2Fixture("decl-1", "s1", "scheduled", { declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h", sourceId: "handle-1" } })
    );
    const withHandle = asArray((await h.run({ op: "list" }))["alarms"]);
    const handleRow = withHandle.find((r) => r["id"] === "handle-1")!;
    assert.equal(handleRow["schedule_file"], "/ws/.life/w.json");
    assert.equal(handleRow["type"], "file");
    assert.equal(withHandle.some((r) => r["id"] === "decl-1"), false, "declared children stay hidden");
  } finally {
    h.cleanup();
  }
});

test("list survives a stored alarm whose nextDueAt is unparseable (store-valid record, schema-valid output)", async () => {
  // qa-reviewer 初审回归：alarmIsValid 只要求 nextDueAt 是 string，所以一份
  // 手改/损坏但能通过 store 校验的 alarms.json 会被整体加载；随后 list 构造
  // 该行时必须不抛 RangeError、countdown 为整数 0、时刻字段为字符串，且整条
  // 输出通过 output schema 校验（其余闹钟照常可见）。
  const dataDir = mkdtempSync(join(tmpdir(), "dsh-proactive-bad-due-"));
  try {
    const records = [
      { ...v2Fixture("bad-due", "s1"), nextDueAt: "not-a-date" },
      { ...v2Fixture("good-due", "s1"), nextDueAt: "2026-09-01T10:00:00.000Z" }
    ];
    writeFileSync(join(dataDir, "alarms.json"), JSON.stringify({ version: 2, alarms: records }), "utf8");
    const loaded = await ProactiveStore.load(dataDir);
    assert.equal(loaded.corrupt, false, "an unparseable string nextDueAt still passes store validation");
    assert.equal(loaded.store.listAlarms().length, 2);
    const h = harness({ store: loaded.store as unknown as ProactiveStore });
    try {
      // h.run() validates every result against the declared output schema.
      const res = await h.run({ op: "list" });
      assert.equal(res["kind"], "list");
      assert.deepEqual(
        validateJsonSchemaValue(h.outputSchema, res as never, "value"),
        [],
        "the list output with the corrupt row must satisfy the output schema (countdown_seconds integer)"
      );
      const rows = asArray(res["alarms"]);
      assert.equal(rows.length, 2, "the corrupt row must not break listing the healthy one");
      const bad = rows.find((r) => r["id"] === "bad-due")!;
      assert.ok(bad !== undefined);
      assert.equal(bad["state"], "scheduled");
      assert.equal(bad["countdown_seconds"], 0);
      assert.equal(Number.isInteger(bad["countdown_seconds"]), true);
      assert.equal(typeof bad["next_due_local"], "string");
      assert.equal(bad["next_due_local"], "invalid time (UTC)");
      const good = rows.find((r) => r["id"] === "good-due")!;
      assert.equal(good["state"], "scheduled");
      assert.equal(good["countdown_seconds"], 3600);
      assert.equal(good["next_due_local"], "2026-09-01 10:00:00 (+00:00, UTC)");
      // all=true path constructs the same rows for other sessions too.
      loaded.store.addAlarm(v2Fixture("foreign-bad-due", "s2", "scheduled", { nextDueAt: "also-not-a-date" }));
      const all = await h.run({ op: "list", all: true });
      const otherBad = asArray(all["other_sessions"])[0]!;
      assert.equal(otherBad["id"], "foreign-bad-due");
      assert.equal(otherBad["countdown_seconds"], 0);
      assert.equal(otherBad["next_due_local"], "invalid time (UTC)");
    } finally {
      h.cleanup();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------ op=cancel ---- */

test("cancel: by id removes any owner's alarm; unknown/completed/cancelled/declared are closed errors", async () => {
  const h = harness();
  try {
    h.store.alarms = [
      v2Fixture("a1", "s1"),
      v2Fixture("foreign", "s2"),
      v2Fixture("done", "s1", "completed"),
      v2Fixture("gone", "s1", "cancelled"),
      v2Fixture("decl", "s1", "scheduled", { declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h", sourceId: "handle" } })
    ];
    const ok = await h.run({ op: "cancel", id: "a1" });
    assert.deepEqual(ok, { kind: "cancel", cancelled_ids: ["a1"], cancelled_count: 1 });
    assert.equal(h.store.alarms.some((a) => a.id === "a1"), false);
    assert.equal(h.requestDrives, 1);
    // cross-session by exact id
    const foreign = await h.run({ op: "cancel", id: "foreign" });
    assert.deepEqual(foreign, { kind: "cancel", cancelled_ids: ["foreign"], cancelled_count: 1 });
    // unknown / finished
    assert.equal(code(await h.run({ op: "cancel", id: "nope" })), "not_found");
    assert.equal(code(await h.run({ op: "cancel", id: "done" })), "not_found");
    assert.equal(code(await h.run({ op: "cancel", id: "gone" })), "not_found");
    // a declared child cannot be cancelled individually
    const decl = await h.run({ op: "cancel", id: "decl" });
    assert.equal(code(decl), "invalid_action");
    assert.ok(String(decl["message"]).includes("declared by schedule file"));
    // nothing further was driven by the failures
    assert.equal(h.requestDrives, 2);
  } finally {
    h.cleanup();
  }
});

test("cancel: a failed alarm is cancellable and disappears from list once cleared", async () => {
  const h = harness();
  try {
    h.store.alarms = [
      v2Fixture("failed-1", "s1", "failed", { lastError: "gone wrong", lastErrorAt: "2026-09-01T08:30:00.000Z" }),
      v2Fixture("sched-1", "s1", "scheduled")
    ];
    const before = await h.run({ op: "list" });
    assert.equal(asArray(before["alarms"]).some((r) => r["id"] === "failed-1" && r["last_error"] === "gone wrong"), true);
    const res = await h.run({ op: "cancel", id: "failed-1" });
    assert.deepEqual(res, { kind: "cancel", cancelled_ids: ["failed-1"], cancelled_count: 1 });
    const after = await h.run({ op: "list" });
    assert.equal(asArray(after["alarms"]).some((r) => r["id"] === "failed-1"), false, "cancelled failed alarm is cleared from list");
    assert.equal(h.store.alarms.length, 1);
  } finally {
    h.cleanup();
  }
});

test("cancel: by batch_id removes every uncleared alarm in the batch and leaves terminal/declared items", async () => {
  const h = harness();
  try {
    h.store.alarms = [
      v2Fixture("b1", "s1", "scheduled", { batchId: "batch_1" }),
      v2Fixture("b2", "s2", "paused", { batchId: "batch_1" }),
      v2Fixture("b3", "s1", "failed", { batchId: "batch_1", lastError: "x", lastErrorAt: "2026-09-01T08:00:00.000Z" }),
      v2Fixture("b4", "s1", "completed", { batchId: "batch_1" }),
      v2Fixture("b5", "s1", "scheduled", { batchId: "batch_1", declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h", sourceId: "handle" } }),
      v2Fixture("other", "s1", "scheduled", { batchId: "batch_2" })
    ];
    const res = await h.run({ op: "cancel", batch_id: "batch_1" });
    assert.equal(res["kind"], "cancel");
    assert.equal(res["batch_id"], "batch_1");
    assert.deepEqual(res["cancelled_ids"], ["b1", "b2", "b3"]);
    assert.equal(res["cancelled_count"], 3);
    assert.equal("removed_children" in res, false);
    assert.deepEqual(h.store.alarms.map((a) => a.id).sort(), ["b4", "b5", "other"]);
    assert.equal(h.requestDrives, 1);
    // Second cancel finds nothing uncleared in the batch.
    const again = await h.run({ op: "cancel", batch_id: "batch_1" });
    assert.equal(code(again), "not_found");
    assert.equal(again["message"], "No uncleared alarm in batch batch_1.");
    assert.equal(code(await h.run({ op: "cancel", batch_id: "batch_missing" })), "not_found");
  } finally {
    h.cleanup();
  }
});

test("cancel: argument validation requires exactly one non-empty id or batch_id", async () => {
  const h = harness();
  try {
    h.store.alarms = [v2Fixture("b1", "s1", "scheduled", { batchId: "batch_1" })];
    assert.equal(code(await h.run({ op: "cancel" })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "cancel", id: "b1", batch_id: "batch_1" })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "cancel", id: "" })), "invalid_trigger");
    assert.equal(code(await h.run({ op: "cancel", batch_id: "" })), "invalid_trigger");
    await rejectsInvalidArgs(h.def.execute({ op: "cancel", id: 42 }, { agent: h.agent, concludeTurn: () => undefined } as unknown as ToolRunContext));
    assert.equal(h.store.alarms.length, 1, "nothing removed by invalid calls");
    assert.equal(h.requestDrives, 0);
  } finally {
    h.cleanup();
  }
});

test("cancel: persistence failures roll back single, batch and handle cancellations", async () => {
  const h = harness();
  try {
    h.store.alarms = [v2Fixture("a1", "s1")];
    h.store.failPersist = true;
    assert.equal(code(await h.run({ op: "cancel", id: "a1" })), "persistence_uncertain");
    assert.deepEqual(h.store.alarms.map((a) => a.id), ["a1"]);

    h.store.alarms = [
      v2Fixture("b1", "s1", "scheduled", { batchId: "batch_1" }),
      v2Fixture("b2", "s2", "failed", { batchId: "batch_1", lastError: "e", lastErrorAt: "2026-09-01T08:00:00.000Z" })
    ];
    assert.equal(code(await h.run({ op: "cancel", batch_id: "batch_1" })), "persistence_uncertain");
    assert.deepEqual(h.store.alarms.map((a) => a.id).sort(), ["b1", "b2"]);

    const handle = v2Fixture("alarm_handle", "s1", "scheduled", { type: "file", trigger: { file: "/ws/.life/w.json" }, prompt: "handle" });
    const child = v2Fixture("decl_child", "s1", "scheduled", { declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h", sourceId: "alarm_handle" } });
    h.store.alarms = [handle, child];
    assert.equal(code(await h.run({ op: "cancel", id: "alarm_handle" })), "persistence_uncertain");
    assert.deepEqual(h.store.alarms.map((a) => a.id).sort(), ["alarm_handle", "decl_child"]);
    assert.equal(h.requestDrives, 0);
  } finally {
    h.cleanup();
  }
});

test("cancel: cancelling a file handle takes its declared children with it", async () => {
  const h = harness();
  try {
    const handle = v2Fixture("alarm_handle", "s1", "scheduled", { type: "file", trigger: { file: "/ws/.life/w.json" }, prompt: "handle" });
    const child = v2Fixture("decl_child", "s1", "scheduled", { declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h", sourceId: "alarm_handle" } });
    h.store.alarms = [handle, child];
    const result = await h.run({ op: "cancel", id: "alarm_handle" });
    assert.equal(result["kind"], "cancel");
    assert.deepEqual(result["cancelled_ids"], ["alarm_handle", "decl_child"]);
    assert.equal(result["cancelled_count"], 2);
    assert.equal(result["removed_children"], 1);
    assert.deepEqual(h.store.alarms, []);
    assert.equal(h.requestDrives, 1);
  } finally {
    h.cleanup();
  }
});

/* ----------------------------------------------------------- op=reclaim ---- */

test("reclaim: concludes the turn during an active wake; closed outside a wake; reason bounded", async () => {
  const h = harness();
  try {
    // Outside an active wake: closed invalid_action, never concludes.
    const outside = await h.run({ op: "reclaim", reason: "x" });
    assert.equal(code(outside), "invalid_action");
    assert.ok(String(outside["message"]).includes("proactive({ op: \"reclaim\" }) is only available during an active dsh-proactive wake"));
    assert.equal(h.concluded(), 0);

    h.activeWakes.add("s1");
    const res = await h.run({ op: "reclaim", reason: "nothing to do" });
    assert.deepEqual(res, { kind: "reclaim", accepted: true, silent: true });
    assert.equal(h.concluded(), 1);
    // reason is optional
    const noReason = await h.run({ op: "reclaim" });
    assert.deepEqual(noReason, { kind: "reclaim", accepted: true, silent: true });
    assert.equal(h.concluded(), 2);
    // reason over the cap is rejected without concluding.
    const long = await h.run({ op: "reclaim", reason: "r".repeat(201) });
    assert.equal(code(long), "invalid_trigger");
    assert.equal(h.concluded(), 2);
  } finally {
    h.cleanup();
  }
});

/* ----------------------------------- exclusive commit lock regression ---- */

test("interleaved spread + set commits: a hung first persist never leaks into the second writer or the reloaded disk", async () => {
  // Cross-family final review blocker (§31/§32): with plain add+persist, a
  // hanging spread persist let a second set() snapshot the whole uncommitted
  // table, so rejecting the first left 3 alarms on disk vs 1 in memory and the
  // failed batch resurrected on restart. The exclusive commit lock must make
  // the second writer queue until the first settles, reject out-of-band
  // mutations, and roll the first batch back everywhere.
  const dataDir = mkdtempSync(join(tmpdir(), "dsh-proactive-race-"));
  try {
    const store = new ProactiveStore(dataDir);
    const realPersist = store.persist.bind(store);
    const gates: Array<{ reject: (error: Error) => void }> = [];
    let persistCalls = 0;
    let changes = 0;
    store.onChange(() => { changes += 1; });
    store.persist = () => {
      persistCalls += 1;
      if (persistCalls === 1) {
        return new Promise<void>((_resolve, reject) => { gates.push({ reject }); });
      }
      return realPersist();
    };
    const h = harness({ store: store as unknown as ProactiveStore });
    try {
      // First writer: a 2-alarm spread whose commit hangs inside persist().
      const first = h.run({ op: "set", prompt: "first spread", spread: { start_in_seconds: 1, end_in_seconds: 2, count: 2, min_gap_seconds: 1 } });
      await waitFor(() => persistCalls === 1);
      // Read-committed isolation: while the lock is held and persist hangs,
      // the staged batch is invisible to readers (store.listAlarms / op:list).
      assert.equal(store.listAlarms().length, 0, "uncommitted staging must be invisible to readers");
      const midList = await h.run({ op: "list" });
      assert.deepEqual(midList["alarms"], [], "op:list must not dirty-read the uncommitted batch");

      // Second writer arrives while the first persist is still hanging.
      const second = h.run({ op: "set", prompt: "second", after_seconds: 600 });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(persistCalls, 1, "the second writer must queue on the exclusive commit lock, not persist");
      assert.equal(store.listAlarms().length, 0, "the queued writer has not mutated the table yet");

      // A raw whole-table mutation outside the lock is rejected loudly (it
      // could otherwise hitch a ride onto the second writer's snapshot).
      assert.throws(
        () => store.addAlarm(v2Fixture("rogue", "s1")),
        /exclusive commit lock/,
        "out-of-band mutations while another commit holds the lock must throw"
      );

      // Fail the first persist: rollback + persistence_uncertain for the batch,
      // then the queued second writer runs and commits its single alarm.
      gates[0]!.reject(new Error("disk stalled"));
      const firstRes = await first;
      assert.equal(code(firstRes), "persistence_uncertain");
      const secondRes = await second;
      assert.equal(secondRes["kind"], "alarm");
      assert.equal(persistCalls, 2, "exactly one persist attempt per committed transaction");

      // Memory holds only the second alarm: the failed batch is gone, no batchId left.
      assert.deepEqual(store.listAlarms().map((a) => a.prompt), ["second"]);
      assert.equal(store.listAlarms().length, 1);
      assert.ok(store.listAlarms().every((a) => a.batchId === undefined));
      // The reloaded disk agrees — the failed spread batch must NOT resurrect.
      const reloaded = await ProactiveStore.load(dataDir);
      assert.equal(reloaded.corrupt, false);
      assert.deepEqual(reloaded.store.listAlarms().map((a) => a.prompt), ["second"]);
      assert.equal(reloaded.store.listAlarms().length, 1);
      assert.ok(reloaded.store.listAlarms().every((a) => a.batchId === undefined));
      // Only the successful commit notified subscribers; the rolled-back one stayed silent.
      assert.equal(changes, 1, "onChange must fire exactly once, for the committed writer");
      // The list view agrees with memory.
      const listed = await h.run({ op: "list" });
      assert.deepEqual(asArray(listed["alarms"]).map((r) => r["prompt"]), ["second"]);
    } finally {
      h.cleanup();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("cross-component: a hung spread write is invisible to list and the live scheduler — rejecting it leaves no ghost wake", async () => {
  // Cross-family final review revision 7 blocker: the uncommitted spread batch
  // used to be published to the shared table, so the scheduler's due scan saw
  // it, queued an in-flight replace that silently "succeeded" after rollback,
  // and then ran runWake on a ghost alarm. Read-committed isolation + atomic
  // claim must keep the batch invisible until commit; rejecting the write must
  // commit nothing to memory or disk and wake nothing.
  const dataDir = mkdtempSync(join(tmpdir(), "dsh-proactive-race-sched-"));
  try {
    const config = resolveConfig(dataDir);
    config.bootOverduePolicy = "fire";
    const store = new ProactiveStore(dataDir);
    const clock = { t: 100000 };
    const woken: Array<{ id: string; at: number }> = [];
    const scheduler = new ProactiveScheduler({
      store,
      config,
      now: () => clock.t,
      runWake: async (alarm) => {
        woken.push({ id: alarm.id, at: clock.t });
        return { outcome: "ok" as const, analysis: { decision: "no_reply" as const, budgetDelta: 0 } };
      },
      log: () => undefined
    });
    const agent = {
      session: { id: "s1", header: { cwd: "/work" } },
      ctx: { get: (name: string) => (name === "sessions" ? { get: () => undefined } : undefined) }
    } as unknown as Agent;
    const exec = { agent, concludeTurn: () => undefined } as unknown as ToolRunContext;
    const def = proactiveToolDefinitions(agent, {
      store,
      config,
      driver: { isActiveWake: () => false } as unknown as WakeDriver,
      scheduler,
      now: () => clock.t
    })[0]!;
    const run = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      return (await def.execute(args, exec)) as Record<string, unknown>;
    };
    const realPersist = store.persist.bind(store);
    const gates: Array<{ reject: (error: Error) => void }> = [];
    let persistCalls = 0;
    store.persist = () => {
      persistCalls += 1;
      if (persistCalls === 1) return new Promise<void>((_resolve, reject) => { gates.push({ reject }); });
      return realPersist();
    };
    try {
      // Start the live scheduler and let its idle first pass settle (now=100000).
      scheduler.start();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(woken.length, 0);

      // Real tool: a 2-alarm spread whose first persist hangs.
      const toolCall = run({ op: "set", prompt: "ghost batch", spread: { start_in_seconds: 1, end_in_seconds: 2, count: 2, min_gap_seconds: 1 } });
      await waitFor(() => persistCalls === 1);
      // Zero dirty reads: committed table is empty for both store and op:list.
      assert.equal(store.listAlarms().length, 0, "uncommitted spread batch must not be visible to readers");
      const listed = await run({ op: "list" });
      assert.equal(listed["kind"], "list");
      assert.deepEqual(listed["alarms"], []);
      assert.equal("batch_id" in listed, false, "no batch_id may leak while the batch is uncommitted");

      // The batch's due instants (now+1s/now+2s) pass while the write hangs:
      // the scheduler must not see it. requestDrive + one setImmediate scratch.
      clock.t += 3000;
      scheduler.requestDrive();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(woken.length, 0, "the live scheduler must not wake an uncommitted batch");

      // Reject the hung persist: the tool reports persistence_uncertain...
      gates[0]!.reject(new Error("disk stalled"));
      const toolRes = await toolCall;
      assert.equal(code(toolRes), "persistence_uncertain");
      // ...nothing is committed in memory or on disk, and later drives still wake nothing.
      assert.equal(store.listAlarms().length, 0);
      scheduler.requestDrive();
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(woken.length, 0, "no ghost alarm may wake after the failed commit");
      const reloaded = await ProactiveStore.load(dataDir);
      assert.equal(reloaded.corrupt, false);
      assert.equal(reloaded.store.listAlarms().length, 0);

      // The same live scheduler still works for a real subsequent commit.
      const good = await run({ op: "set", prompt: "real alarm", after_seconds: 60 });
      assert.equal(good["kind"], "alarm");
      const goodId = (good["alarm"] as Record<string, unknown>)["id"] as string;
      const afterCommit = await run({ op: "list" });
      assert.deepEqual(asArray(afterCommit["alarms"]).map((r) => r["id"]), [goodId]);
      clock.t += 61_000;
      scheduler.requestDrive();
      await waitFor(() => woken.length === 1 && store.getAlarm(goodId)?.status === "completed");
      assert.deepEqual(woken.map((w) => w.id), [goodId]);
      assert.equal(store.getAlarm(goodId)?.status, "completed");
    } finally {
      scheduler.stop();
      store.persist = realPersist;
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
