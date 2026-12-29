import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProactiveStore, MAX_CREATED_SESSIONS } from "../src/store.js";
import type { Alarm, RunRecord } from "../src/domain.js";

function alarm(id: string, ownerSessionId = "s1", nextDueAt = "2026-09-02T00:00:00.000Z"): Alarm {
  return {
    id,
    ownerSessionId,
    target: { mode: "resume", sessionId: ownerSessionId },
    type: "once",
    trigger: { at: "2026-09-02T00:00:00.000Z" },
    prompt: "跟进一下",
    respectQuietHours: true,
    timeZone: "UTC",
    status: "scheduled",
    nextDueAt,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    runCount: 0,
    lastRunAt: null
  };
}

test("store CRUD + round-trip persistence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-store-"));
  try {
    const store = new ProactiveStore(dir);
    store.addAlarm(alarm("a1"));
    store.addAlarm(alarm("a2"));
    store.addAlarm(alarm("a3"));
    assert.equal(store.listAlarms().length, 3);
    assert.equal(store.getAlarm("a2")?.id, "a2");
    const removed = store.removeAlarm("a2");
    assert.equal(removed?.id, "a2");
    assert.equal(store.listAlarms().length, 2);
    await store.persist();

    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.corrupt, false);
    assert.equal(loaded.store.listAlarms().length, 2);
    assert.equal(loaded.store.getAlarm("a1")?.ownerSessionId, "s1");
    assert.equal(loaded.store.getAlarm("a1")?.target.mode, "resume");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v1 alarms.json migrates in memory to v2 (sessionId->owner+target, reasons->respect, jitter->seconds)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-migrate-"));
  try {
    const v1 = {
      version: 1,
      alarms: [
        {
          id: "a1",
          sessionId: "s1",
          mode: "one-shot",
          trigger: { at: "2026-09-02T00:00:00.000Z" },
          prompt: "p",
          wakeReason: "alarm",
          deliveryHint: { chat: true, push: false, wechat: false }, // legacy, must drop
          timeZone: "UTC",
          status: "scheduled",
          nextDueAt: "2026-09-02T00:00:00.000Z",
          createdAt: "2026-09-01T00:00:00.000Z",
          updatedAt: "2026-09-01T00:00:00.000Z",
          runCount: 0,
          lastRunAt: null
        },
        {
          id: "a2",
          sessionId: "s2",
          mode: "repeat",
          trigger: { everySeconds: 3600, anchor: "2026-09-01T00:00:00.000Z", jitter: 0.5 },
          prompt: "p2",
          wakeReason: "heartbeat",
          timeZone: "Asia/Shanghai",
          status: "scheduled",
          nextDueAt: "2026-09-01T01:00:00.000Z",
          createdAt: "2026-09-01T00:00:00.000Z",
          updatedAt: "2026-09-01T00:00:00.000Z",
          runCount: 1,
          lastRunAt: "2026-09-01T00:00:00.000Z"
        }
      ]
    };
    writeFileSync(join(dir, "alarms.json"), JSON.stringify(v1), "utf8");
    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.corrupt, false);
    const alarms = loaded.store.listAlarms();
    assert.equal(alarms.length, 2);

    const [oneShot, repeat] = alarms;
    assert.equal(oneShot.ownerSessionId, "s1");
    assert.deepEqual(oneShot.target, { mode: "resume", sessionId: "s1" });
    assert.equal(oneShot.type, "once");
    assert.equal(oneShot.respectQuietHours, false); // legacy "alarm" reason
    assert.ok(!("deliveryHint" in oneShot));

    assert.equal(repeat.ownerSessionId, "s2");
    assert.equal(repeat.type, "every");
    assert.equal(repeat.respectQuietHours, true); // legacy "heartbeat" reason
    assert.equal((repeat.trigger as { everySeconds?: number }).everySeconds, 3600);
    assert.equal((repeat.trigger as { jitterSeconds?: number }).jitterSeconds, 1800); // round(0.5 * 3600)

    // First persist rewrites the file as version 2.
    await loaded.store.persist();
    const raw = JSON.parse(readFileSync(join(dir, "alarms.json"), "utf8"));
    assert.equal(raw.version, 2);
    assert.equal(raw.alarms[0].ownerSessionId, "s1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v1 records with unusable triggers drop and flag corrupt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-migrate-bad-"));
  try {
    const v1 = {
      version: 1,
      alarms: [
        { id: "a1", sessionId: "s1", mode: "one-shot", trigger: { at: "2026-09-02T00:00:00.000Z" }, nextDueAt: "2026-09-02T00:00:00.000Z" },
        { id: "a2", sessionId: "s2", mode: "weird", trigger: {}, nextDueAt: "2026-09-02T00:00:00.000Z" }
      ]
    };
    writeFileSync(join(dir, "alarms.json"), JSON.stringify(v1), "utf8");
    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.corrupt, true);
    assert.equal(loaded.store.listAlarms().length, 1);
    assert.equal(loaded.store.listAlarms()[0].id, "a1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown version degrades to empty store flagged corrupt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-version-"));
  try {
    writeFileSync(join(dir, "alarms.json"), JSON.stringify({ version: 99, alarms: [] }), "utf8");
    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.corrupt, true);
    assert.deepEqual(loaded.store.listAlarms(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt alarms.json degrades to empty store flagged corrupt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-corrupt-"));
  try {
    writeFileSync(join(dir, "alarms.json"), "{ not json", "utf8");
    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.corrupt, true);
    assert.deepEqual(loaded.store.listAlarms(), []);
    const store = loaded.store;
    store.addAlarm(alarm("x"));
    await store.persist();
    const again = await ProactiveStore.load(dir);
    assert.equal(again.corrupt, false);
    assert.equal(again.store.listAlarms().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("budget resets on a new UTC day and persists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-budget-"));
  try {
    const store = new ProactiveStore(dir);
    assert.equal(store.budgetFor("2026-09-01"), 0);
    assert.equal(await store.spendBudget("2026-09-01", 1), 1);
    assert.equal(await store.spendBudget("2026-09-01", 2), 3);
    assert.equal(store.budgetFor("2026-09-01"), 3);
    assert.equal(store.budgetFor("2026-09-02"), 0);
    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.store.budgetFor("2026-09-01"), 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appendRun appends one JSON line per record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-runs-"));
  try {
    const store = new ProactiveStore(dir);
    const rec: RunRecord = { id: "r1", alarmId: "a1", sessionId: "s1", firedAt: "2026-09-01T00:00:00.000Z", decision: "no_reply", budgetDelta: 0 };
    await store.appendRun(rec);
    await store.appendRun({ ...rec, id: "r2", decision: "reply", budgetDelta: 1 });
    const file = readFileSync(join(dir, "runs.jsonl"), "utf8");
    const lines = file.trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).id, "r1");
    assert.equal(JSON.parse(lines[1]).decision, "reply");
    assert.equal(existsSync(join(dir, "alarms.json")), false); // appendRun should not create it
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recordCreatedSession bookkeeps kinds, round-trips through load, and is idempotent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-created-"));
  try {
    const store = new ProactiveStore(dir);
    assert.equal(store.createdSessionKind("s-new"), undefined);
    await store.recordCreatedSession("s-new", "new");
    await store.recordCreatedSession("s-fork", "fork");
    // same id again: kind is NOT rewritten (first bookkeeping wins)
    await store.recordCreatedSession("s-new", "fork");
    assert.equal(store.createdSessionKind("s-new"), "new");
    assert.equal(store.createdSessionKind("s-fork"), "fork");
    assert.equal(store.createdSessionKind("s-other"), undefined);

    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.store.createdSessionKind("s-new"), "new");
    assert.equal(loaded.store.createdSessionKind("s-fork"), "fork");

    const raw = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.equal(raw.createdSessions.length, 2);
    assert.equal(raw.createdSessions[0].sessionId, "s-new");
    assert.equal(raw.createdSessions[0].kind, "new");
    assert.equal(typeof raw.createdSessions[0].createdAt, "string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createdSessions cap: newest last, oldest ages out beyond MAX_CREATED_SESSIONS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-created-cap-"));
  try {
    // Preseed a full ledger via the constructor (no per-record persistence).
    const full = Array.from({ length: MAX_CREATED_SESSIONS }, (_unused, index) => ({
      sessionId: "s-" + index,
      kind: "new" as const,
      createdAt: "2026-09-01T00:00:00.000Z"
    }));
    const store = new ProactiveStore(dir, undefined, { date: "2026-09-01", delivered: 0, createdSessions: full });
    await store.recordCreatedSession("s-fresh", "fork");
    assert.equal(store.createdSessionKind("s-0"), undefined); // oldest aged out
    assert.equal(store.createdSessionKind("s-1"), "new");
    assert.equal(store.createdSessionKind("s-fresh"), "fork");

    const raw = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.equal(raw.createdSessions.length, MAX_CREATED_SESSIONS);
    assert.equal(raw.createdSessions[raw.createdSessions.length - 1].sessionId, "s-fresh");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state.json with a corrupt createdSessions array degrades to an empty ledger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-created-bad-"));
  try {
    writeFileSync(join(dir, "state.json"), JSON.stringify({
      date: "2026-09-01",
      delivered: 2,
      createdSessions: [{ sessionId: "ok", kind: "new", createdAt: "t" }, { noKind: true }, "junk", 42]
    }), "utf8");
    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.corrupt, false);
    assert.equal(loaded.store.createdSessionKind("ok"), "new");
    assert.equal(loaded.store.createdSessionKind("junk"), undefined);
    assert.equal(loaded.store.budgetFor("2026-09-01"), 2); // budget survived the tolerant read
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy v2 alarms.json loads losslessly (368-record production-shaped store, zero corruption)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-legacy-v2-"));
  try {
    const records: Record<string, unknown>[] = [];
    for (let i = 0; i < 124; i++) {
      records.push({
        id: "alarm_once_" + i, ownerSessionId: "s-" + (i % 7),
        target: { mode: "resume", sessionId: "s-" + (i % 7) },
        type: "once", trigger: { at: "2026-09-02T00:00:00.000Z" },
        prompt: "once " + i, respectQuietHours: false, compaction: "minimal", timeZone: "Asia/Shanghai",
        status: i % 5 === 0 ? "completed" : "scheduled", nextDueAt: "2026-09-02T00:00:00.000Z",
        createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", runCount: i, lastRunAt: null
      });
      records.push({
        id: "alarm_every_" + i, ownerSessionId: "s1",
        target: { mode: "resume", sessionId: "s1" },
        type: "every", trigger: { everySeconds: 3600, anchor: "2026-09-01T00:00:00.000Z", jitterSeconds: 120 },
        prompt: "every " + i, respectQuietHours: true, compaction: "aggressive", minIdleSeconds: 600, timeZone: "UTC",
        status: "scheduled", nextDueAt: "2026-09-02T00:00:00.000Z",
        createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", runCount: 0, lastRunAt: null
      });
      records.push({
        id: "alarm_cron_" + i, ownerSessionId: "s2",
        target: { mode: "resume", sourceType: "session", sessionId: "s2" },
        type: "cron", trigger: { expr: "0 9 * * 1-5" },
        prompt: "cron " + i, respectQuietHours: false, compaction: "minimal", timeZone: "Asia/Shanghai",
        status: "scheduled", nextDueAt: "2026-09-02T01:00:00.000Z",
        createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", runCount: 0, lastRunAt: null
      });
    }
    // 372 above + the 261009 file handle, its declared child, a legacy v2
    // workspace target and paused/failed rows: > 368 production-shaped records.
    records.push(
      {
        id: "alarm_handle", ownerSessionId: "s1",
        target: { mode: "resume", sessionId: "s1" }, type: "file", trigger: { file: "/ws/.life/wake_schedule.json", jitterSeconds: 30 },
        prompt: "handle", respectQuietHours: false, compaction: "minimal", timeZone: "UTC",
        status: "scheduled", nextDueAt: "2026-09-02T00:00:00.000Z",
        createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", runCount: 0, lastRunAt: null
      },
      {
        id: "declared_child", ownerSessionId: "s1",
        target: { mode: "resume", sessionId: "s1" }, type: "once", trigger: { at: "2026-09-02T00:00:00.000Z" },
        prompt: "child", respectQuietHours: false, compaction: "minimal", timeZone: "UTC",
        status: "scheduled", nextDueAt: "2026-09-02T00:00:00.000Z",
        declared: { file: "/ws/.life/wake_schedule.json", entry: "e1", hash: "h", sourceId: "alarm_handle" },
        createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", runCount: 0, lastRunAt: null
      },
      {
        id: "alarm_legacy_workspace", ownerSessionId: "s3",
        target: { mode: "workspace", workspaceId: "11111111-1111-4111-8111-111111111111" },
        type: "once", trigger: { at: "2026-09-02T00:00:00.000Z" },
        prompt: "legacy workspace", respectQuietHours: false, timeZone: "UTC",
        status: "scheduled", nextDueAt: "2026-09-02T00:00:00.000Z",
        createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", runCount: 0, lastRunAt: null
      },
      { ...alarm("paused_one", "s1"), status: "paused" },
      { ...alarm("failed_one", "s1"), status: "failed" },
      { ...alarm("inflight_one", "s1"), status: "in-flight" }
    );
    assert.ok(records.length >= 368, "fixture must cover the production record count");
    writeFileSync(join(dir, "alarms.json"), JSON.stringify({ version: 2, alarms: records }, null, 2), "utf8");

    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.corrupt, false, "every production-shaped v2 record must load without flagging corrupt");
    const alarms = loaded.store.listAlarms();
    assert.equal(alarms.length, records.length);
    // The loader preserves each record verbatim (no field dropped or invented).
    assert.deepEqual(alarms, records);
    // A no-op persist round-trips byte-stable, keeping version 2.
    await loaded.store.persist();
    const raw = JSON.parse(readFileSync(join(dir, "alarms.json"), "utf8")) as { version: number; alarms: unknown[] };
    assert.equal(raw.version, 2);
    assert.deepEqual(raw.alarms, records);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("new optional fields (note / batchId / lastError / lastErrorAt) round-trip and validate on load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-optional-fields-"));
  try {
    const withFields: Alarm = {
      ...alarm("rich"),
      note: "一行备注",
      batchId: "batch_abc",
      lastError: "target session missing",
      lastErrorAt: "2026-09-01T08:30:00.000Z"
    };
    const store = new ProactiveStore(dir);
    store.addAlarm(withFields);
    await store.persist();
    const loaded = await ProactiveStore.load(dir);
    assert.equal(loaded.corrupt, false);
    assert.deepEqual(loaded.store.getAlarm("rich"), withFields);

    // Malformed optional fields mark the file corrupt and drop only the bad record.
    const badDir = mkdtempSync(join(tmpdir(), "dsh-proactive-optional-bad-"));
    try {
      const badRecords = [
        { ...alarm("ok"), note: "fine" },
        { ...alarm("bad-note"), note: "" },
        { ...alarm("bad-note-type"), note: 42 },
        { ...alarm("bad-batch"), batchId: "" },
        { ...alarm("bad-batch-type"), batchId: 7 },
        { ...alarm("bad-last-error"), lastError: 42 },
        { ...alarm("bad-last-error-at"), lastErrorAt: null }
      ];
      writeFileSync(join(badDir, "alarms.json"), JSON.stringify({ version: 2, alarms: badRecords }), "utf8");
      const bad = await ProactiveStore.load(badDir);
      assert.equal(bad.corrupt, true);
      assert.deepEqual(bad.store.listAlarms().map((a) => a.id), ["ok"]);
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("addAlarms / removeAlarms mutate as one batch and emit a single change each", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-batch-store-"));
  try {
    const store = new ProactiveStore(dir);
    let changes = 0;
    store.onChange(() => { changes += 1; });
    const batch = [alarm("b1"), { ...alarm("b2"), batchId: "batch_x" }, { ...alarm("b3"), batchId: "batch_x" }];
    store.addAlarms(batch);
    assert.equal(store.listAlarms().length, 3);
    assert.equal(changes, 1, "addAlarms emits one change notification");
    store.addAlarms([]);
    assert.equal(changes, 1, "an empty batch is a no-op");
    const removed = store.removeAlarms(["b3", "missing", "b1"]);
    assert.deepEqual(removed.map((a) => a.id), ["b3", "b1"], "removed records come back in ids order, unknown ids skipped");
    assert.deepEqual(store.listAlarms().map((a) => a.id), ["b2"]);
    assert.equal(changes, 2, "removeAlarms emits one change notification");
    store.removeAlarms(["nope"]);
    assert.equal(changes, 2, "removing nothing emits no change");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-committed isolation: staged alarms stay invisible to readers until persist() succeeds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-readcommitted-"));
  try {
    const store = new ProactiveStore(dir);
    store.addAlarm(alarm("committed"));
    await store.flush();
    const realPersist = store.persist.bind(store);
    let release: (() => void) | undefined;
    let calls = 0;
    let changes = 0;
    store.onChange(() => { changes += 1; });
    store.persist = () => {
      calls += 1;
      if (calls === 1) {
        // Release runs the real persist while the staged snapshot is still the
        // pending transaction state, so the write exercises the staging path.
        return new Promise<void>((resolve, reject) => {
          release = () => { realPersist().then(resolve, reject); };
        });
      }
      return realPersist();
    };
    const tx = store.commitAddAlarms([alarm("staged")]);
    for (let i = 0; i < 100 && release === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(release !== undefined, "the staged transaction must reach persist()");
    // While persist hangs, every reader sees only the last committed snapshot.
    assert.deepEqual(store.listAlarms().map((a) => a.id), ["committed"]);
    assert.equal(store.getAlarm("staged"), undefined);
    // Out-of-band whole-table writes are rejected while the lock is held.
    assert.throws(() => store.addAlarm(alarm("rogue")), /exclusive commit lock/);
    assert.equal(changes, 0, "no change notification before the commit lands");
    release!();
    await tx;
    assert.deepEqual(store.listAlarms().map((a) => a.id), ["committed", "staged"]);
    assert.equal(changes, 1, "exactly one change notification after the commit lands");
    const reloaded = await ProactiveStore.load(dir);
    assert.deepEqual(reloaded.store.listAlarms().map((a) => a.id), ["committed", "staged"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-committed isolation: a rejected transaction leaves readers, disk and subscribers untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-readcommitted-reject-"));
  try {
    const store = new ProactiveStore(dir);
    store.addAlarm(alarm("committed"));
    await store.flush();
    const realPersist = store.persist.bind(store);
    let rejectPersist: ((error: Error) => void) | undefined;
    let calls = 0;
    let changes = 0;
    store.onChange(() => { changes += 1; });
    store.persist = () => {
      calls += 1;
      if (calls === 1) return new Promise<void>((_resolve, reject) => { rejectPersist = reject; });
      return realPersist();
    };
    const tx = store.commitAddAlarms([alarm("failed-batch-1"), alarm("failed-batch-2")]);
    for (let i = 0; i < 100 && rejectPersist === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(rejectPersist !== undefined, "the staged transaction must reach persist()");
    assert.deepEqual(store.listAlarms().map((a) => a.id), ["committed"], "staged rows never become visible");
    rejectPersist!(new Error("disk full"));
    await assert.rejects(tx, /disk full/);
    assert.deepEqual(store.listAlarms().map((a) => a.id), ["committed"], "committed table unchanged after rollback");
    assert.equal(changes, 0, "a rolled-back commit emits nothing");
    const reloaded = await ProactiveStore.load(dir);
    assert.deepEqual(reloaded.store.listAlarms().map((a) => a.id), ["committed"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replaceAlarm reports whether a stored record was actually replaced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-replace-bool-"));
  try {
    const store = new ProactiveStore(dir);
    store.addAlarm(alarm("a1"));
    assert.equal(store.replaceAlarm({ ...alarm("a1"), prompt: "updated" }), true);
    assert.equal(store.getAlarm("a1")?.prompt, "updated");
    assert.equal(store.replaceAlarm(alarm("missing")), false, "an absent record must not look like a successful replace");
    // Inside a transaction the boolean reflects the staged table.
    const txReplaced = await store.transactAlarms(() => store.replaceAlarm({ ...alarm("a1"), prompt: "tx" }));
    assert.equal(txReplaced, true);
    assert.equal(store.getAlarm("a1")?.prompt, "tx");
    const txMissed = await store.transactAlarms(() => store.replaceAlarm(alarm("nope")), { persistWhen: () => false });
    assert.equal(txMissed, false);
    assert.equal(store.getAlarm("nope"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
