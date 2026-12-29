/**
 * M4 panel backend + contract regressions: optional prompt/note, the
 * create_spread / cancel_batch / purge_history closed actions, lastAction
 * bookkeeping, read-committed rollback on persist failure, session scope
 * guards, and the form -> args mappers.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProactiveStore } from "../src/store.js";
import { ProactivePanelService, type PanelServiceDeps } from "../src/panel/service.js";
import { DEFAULT_CONFIG, type ProactiveConfig } from "../src/config.js";
import {
  SPREAD_FORM_DEFAULTS,
  createArgsFromForm,
  spreadArgsFromForm,
  type PanelCreateForm,
  type PanelResult,
  type PanelSnapshot
} from "../src/panel/contract.js";
import type { Alarm } from "../src/domain.js";

const NOW = Date.parse("2026-10-01T12:00:00.000Z");

function fixtureAlarm(id: string, overrides: Partial<Alarm> = {}): Alarm {
  return {
    id,
    ownerSessionId: "sess-a",
    target: { mode: "resume", sourceType: "session", sessionId: "sess-a" },
    type: "once",
    trigger: { at: "2026-10-01T12:30:00.000Z" },
    prompt: "p " + id,
    respectQuietHours: false,
    timeZone: "UTC",
    status: "scheduled",
    nextDueAt: "2026-10-01T12:30:00.000Z",
    createdAt: "2026-10-01T11:00:00.000Z",
    updatedAt: "2026-10-01T11:00:00.000Z",
    runCount: 0,
    lastRunAt: null,
    ...overrides
  };
}

async function harness(extra: Partial<PanelServiceDeps> = {}, preloaded?: { dir: string; store: ProactiveStore }) {
  const dir = preloaded?.dir ?? mkdtempSync(join(tmpdir(), "dsh-proactive-panel-m4-"));
  const store = preloaded?.store ?? new ProactiveStore(dir);
  const config: ProactiveConfig = { ...DEFAULT_CONFIG, quietHours: { ...DEFAULT_CONFIG.quietHours } };
  let drives = 0;
  const service = new ProactivePanelService({
    store,
    config,
    scheduler: { requestDrive: () => { drives += 1; } },
    dataDir: dir,
    now: () => NOW,
    log: () => undefined,
    sessionTitle: (sessionId) => (sessionId === "sess-a" ? "Alpha" : ""),
    sessionEvents: (sessionId) => (sessionId.startsWith("sess-")
      ? [{ type: "user/message", time: 100, data: { source: { kind: "user", rpcId: "r1", clientTimeZone: "Asia/Tokyo" } } }]
      : undefined),
    ...extra
  });
  const action = (a: unknown, sessionId?: string): Promise<PanelResult> => service.action({ action: a }, sessionId);
  const snapshot = (sessionId?: string): Promise<PanelSnapshot> => service.snapshot(sessionId);
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, store, config, service, action, snapshot, cleanup, drives: () => drives };
}

/** Seed a real v2 alarms.json (duplicate ids included) and load it through ProactiveStore.load. */
async function loadStoreFromRecords(records: readonly unknown[]): Promise<{ dir: string; store: ProactiveStore }> {
  const dir = mkdtempSync(join(tmpdir(), "dsh-proactive-panel-m4-seed-"));
  writeFileSync(join(dir, "alarms.json"), JSON.stringify({ version: 2, alarms: records }, null, 2), "utf8");
  const loaded = await ProactiveStore.load(dir);
  assert.equal(loaded.corrupt, false, "fixture records must pass store validation");
  assert.equal(loaded.store.listAlarms().length, records.length);
  return { dir, store: loaded.store };
}

function okSnapshot(result: PanelResult): PanelSnapshot {
  assert.equal(result.ok, true, "expected ok result, got " + JSON.stringify(result));
  if (!result.ok) throw new Error("unreachable");
  return result.snapshot;
}

function errOf(result: PanelResult): { code: string; message: string } {
  assert.equal(result.ok, false, "expected error result, got a snapshot");
  if (result.ok) throw new Error("unreachable");
  return result.error;
}

/* --------------------------------------------------------- create_spread ---- */

test("panel create_spread: materializes one shared-batch spread with note, default prompt and drive", async () => {
  const h = await harness();
  try {
    const result = await h.action({
      kind: "create_spread",
      sessionId: "sess-a",
      args: {
        start_in_seconds: 60,
        end_in_seconds: 700,
        count: 3,
        min_gap_seconds: 120,
        note: "  散布备忘  ",
        respect_quiet_hours: true,
        min_idle_seconds: 60,
        target_session_id: "sess-b",
        time_zone: "Asia/Shanghai"
      }
    });
    const snap = okSnapshot(result);
    assert.equal(snap.server.lastAction, undefined, "lastAction is reserved for purge/cancel_batch");
    assert.equal(h.drives(), 1);
    const rows = snap.alarms;
    assert.equal(rows.length, 3);
    const stored = h.store.listAlarms();
    assert.equal(stored.length, 3);
    const batchId = stored[0]!.batchId;
    assert.ok(typeof batchId === "string" && batchId.startsWith("batch_"));
    const dues = stored.map((a) => Date.parse(a.nextDueAt)).sort((a, b) => a - b);
    for (const alarm of stored) {
      assert.equal(alarm.batchId, batchId, "all rows share one batch_id");
      assert.equal(alarm.ownerSessionId, "sess-a");
      assert.equal(alarm.type, "once");
      assert.equal(alarm.status, "scheduled");
      assert.ok("at" in alarm.trigger && alarm.trigger.at === alarm.nextDueAt, "each spread row is its own once alarm");
      assert.equal(alarm.prompt, h.config.defaultPrompt, "omitted prompt lands config.defaultPrompt");
      assert.equal(alarm.note, "散布备忘", "note is trimmed and persisted");
      assert.equal(alarm.respectQuietHours, true);
      assert.equal(alarm.minIdleSeconds, 60);
      assert.equal(alarm.timeZone, "Asia/Shanghai");
      assert.deepEqual(alarm.target, { mode: "resume", sourceType: "session", sessionId: "sess-b" });
    }
    assert.equal(new Set(stored.map((a) => a.id)).size, 3, "ids are unique");
    assert.ok(dues[0]! >= NOW + 60_000, "first instant inside the window");
    assert.ok(dues[2]! <= NOW + 700_000, "last instant inside the window");
    for (let i = 1; i < dues.length; i++) assert.ok(dues[i]! - dues[i - 1]! >= 120_000, "pairwise gap >= min_gap_seconds");
    // Every snapshot row exposes the new wire fields.
    assert.ok(rows.every((row) => row.batchId === batchId && row.note === "散布备忘" && row.prompt === h.config.defaultPrompt));
    // Read-committed persistence landed on disk too.
    const reloaded = await ProactiveStore.load(h.dir);
    assert.equal(reloaded.corrupt, false);
    assert.equal(reloaded.store.listAlarms().length, 3);
    // A session-scoped snapshot sees its own rows.
    const scoped = await h.snapshot("sess-a");
    assert.equal(scoped.alarms.length, 3);
  } finally {
    h.cleanup();
  }
});

test("panel create_spread: closed validation rejects bad/unknown args without writing or driving", async () => {
  const h = await harness();
  try {
    const base = { start_in_seconds: 60, end_in_seconds: 700, count: 2, min_gap_seconds: 60 };
    const cases: Array<[unknown, string | undefined, string]> = [
      [{ kind: "create_spread", sessionId: "", args: base }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: base }, "sess-b", "scope_mismatch"],
      [{ kind: "create_spread", sessionId: "sess-a", args: null }, undefined, "bad_action"],
      [{ kind: "create_spread", sessionId: "sess-a", args: "nope" }, undefined, "bad_action"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { ...base, target_mode: "new" } }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { ...base, jitter_seconds: 5 } }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { ...base, compaction: "off" } }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { ...base, target_workspace_id: "ws-1" } }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { start_in_seconds: 1, end_in_seconds: 2, count: 2, min_gap_seconds: 10 } }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { ...base, count: 9 } }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { ...base, count: 0 } }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { ...base, min_gap_seconds: 0 } }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { ...base, note: "a\nb" } }, undefined, "invalid_trigger"],
      [{ kind: "create_spread", sessionId: "sess-a", args: { start_in_seconds: 60, count: 1 } }, undefined, "invalid_trigger"]
    ];
    for (const [action, scope, expected] of cases) {
      const res = await h.action(action, scope);
      const err = errOf(res);
      assert.equal(err.code, expected, "case " + JSON.stringify(action) + " -> " + JSON.stringify(err));
    }
    // Unknown-key message enumerates the allowed closed key set.
    const unknown = errOf(await h.action({ kind: "create_spread", sessionId: "sess-a", args: { ...base, target_mode: "new" } }));
    for (const key of ["start_in_seconds", "end_in_seconds", "count", "min_gap_seconds", "note", "prompt", "respect_quiet_hours", "min_idle_seconds", "target_session_id", "time_zone"]) {
      assert.ok(unknown.message.includes(key), "closed-set message must list " + key);
    }
    assert.equal(h.store.listAlarms().length, 0, "invalid args never write");
    assert.equal(h.drives(), 0, "invalid args never request a drive");
    const snap = await h.snapshot();
    assert.equal(snap.server.lastAction, undefined);
  } finally {
    h.cleanup();
  }
});

test("panel create_spread: a failed persist leaves zero visible rows (read-committed) and reports persistence_uncertain", async () => {
  const h = await harness();
  const realPersist = h.store.persist.bind(h.store);
  try {
    h.store.persist = async () => { throw new Error("disk full"); };
    const failed = await h.action({
      kind: "create_spread",
      sessionId: "sess-a",
      args: { start_in_seconds: 60, end_in_seconds: 700, count: 2, min_gap_seconds: 60 }
    });
    assert.equal(errOf(failed).code, "persistence_uncertain");
    assert.equal(h.store.listAlarms().length, 0, "staged batch must not become visible");
    assert.equal(h.drives(), 0);
    const snap = await h.snapshot();
    assert.equal(snap.alarms.length, 0);
    assert.equal(snap.server.lastAction, undefined);

    // Once the disk heals the same action commits cleanly.
    h.store.persist = realPersist;
    const ok = okSnapshot(await h.action({
      kind: "create_spread",
      sessionId: "sess-a",
      args: { start_in_seconds: 60, end_in_seconds: 700, count: 2, min_gap_seconds: 60 }
    }));
    assert.equal(ok.alarms.length, 2);
    assert.equal(h.drives(), 1);
  } finally {
    h.store.persist = realPersist;
    h.cleanup();
  }
});

/* ------------------------------------------------------- create/edit note --- */

test("panel create: optional prompt falls back to config.defaultPrompt and note is validated + persisted", async () => {
  const h = await harness();
  try {
    // No prompt, no note -> host default prompt, no note key.
    const bare = okSnapshot(await h.action({ kind: "create", sessionId: "sess-a", args: { after_seconds: 60 } }));
    assert.equal(bare.alarms.length, 1);
    assert.equal(bare.alarms[0]!.prompt, h.config.defaultPrompt);
    assert.equal(bare.alarms[0]!.note, undefined);
    assert.equal("note" in (h.store.listAlarms()[0] ?? {}), false);

    // A blank prompt coming through the form is omitted by createArgsFromForm,
    // so the host falls back to config.defaultPrompt; the note is trimmed.
    const formArgs = createArgsFromForm({ kind: "once", prompt: "   ", afterSeconds: 60, note: "  只有备注  " });
    assert.equal("prompt" in formArgs, false);
    const noteOnly = okSnapshot(await h.action({ kind: "create", sessionId: "sess-a", args: formArgs }));
    assert.equal(noteOnly.alarms[1]!.prompt, h.config.defaultPrompt);
    assert.equal(noteOnly.alarms[1]!.note, "只有备注");

    // A raw blank prompt sent directly to the service is still rejected by the
    // shared closed validator (no silent rewrite of an explicit blank value).
    assert.equal(errOf(await h.action({ kind: "create", sessionId: "sess-a", args: { prompt: "   ", after_seconds: 60 } })).code, "invalid_prompt");

    // Explicit prompt + note both persist (prompt validated/trimmed by the shared validator).
    const both = okSnapshot(await h.action({ kind: "create", sessionId: "sess-a", args: { prompt: "  自定义  ", after_seconds: 60, note: "memo" } }));
    assert.equal(both.alarms[2]!.prompt, "自定义");
    assert.equal(both.alarms[2]!.note, "memo");

    // Bad notes are closed invalid_trigger and write nothing.
    const before = h.store.listAlarms().length;
    for (const note of ["", "   ", "line1\nline2", "x".repeat(501)]) {
      const res = await h.action({ kind: "create", sessionId: "sess-a", args: { after_seconds: 60, note } });
      assert.equal(errOf(res).code, "invalid_trigger", "bad note must be invalid_trigger: " + JSON.stringify(note));
    }
    assert.equal(h.store.listAlarms().length, before, "bad notes never write");
  } finally {
    h.cleanup();
  }
});

test("panel edit: replaces prompt/trigger/note, clears note when omitted, and keeps identity", async () => {
  const h = await harness();
  try {
    const created = okSnapshot(await h.action({ kind: "create", sessionId: "sess-a", args: { prompt: "orig", after_seconds: 60, note: "old memo" } }));
    const id = created.alarms[0]!.id;
    const originalCreatedAt = h.store.getAlarm(id)!.createdAt;

    const edited = okSnapshot(await h.action({ kind: "edit", id, args: { prompt: "edited", after_seconds: 120, note: "new memo" } }));
    assert.equal(edited.alarms[0]!.prompt, "edited");
    assert.equal(edited.alarms[0]!.note, "new memo");
    assert.equal(edited.alarms[0]!.id, id);
    assert.equal(h.store.getAlarm(id)!.createdAt, originalCreatedAt, "identity/createdAt preserved");

    // Omitting note and prompt clears the note and falls back to the default prompt.
    const cleared = okSnapshot(await h.action({ kind: "edit", id, args: { after_seconds: 30 } }));
    assert.equal(cleared.alarms[0]!.prompt, h.config.defaultPrompt);
    assert.equal(cleared.alarms[0]!.note, undefined);
    assert.equal("note" in (h.store.getAlarm(id) ?? {}), false);

    // Bad note on edit is closed and leaves the previous record intact.
    const bad = await h.action({ kind: "edit", id, args: { after_seconds: 30, note: "a\nb" } });
    assert.equal(errOf(bad).code, "invalid_trigger");
    assert.equal(h.store.getAlarm(id)!.prompt, h.config.defaultPrompt);
  } finally {
    h.cleanup();
  }
});

test("panel edit: a spread row keeps its batchId across a single-row edit", async () => {
  const h = await harness();
  try {
    const created = okSnapshot(await h.action({
      kind: "create_spread",
      sessionId: "sess-a",
      args: { start_in_seconds: 60, end_in_seconds: 700, count: 2, min_gap_seconds: 60, prompt: "batch cue", note: "batch memo" }
    }));
    const target = created.alarms[0]!;
    const batchId = target.batchId!;
    assert.ok(batchId.length > 0);

    const edited = okSnapshot(await h.action({ kind: "edit", id: target.id, args: { after_seconds: 90, prompt: "row cue", note: "row memo" } }));
    const row = edited.alarms.find((a) => a.id === target.id)!;
    assert.equal(row.batchId, batchId, "batch membership survives a single-row edit");
    assert.equal(row.prompt, "row cue");
    assert.equal(row.note, "row memo");
    const sibling = h.store.getAlarm(created.alarms[1]!.id)!;
    assert.equal(sibling.batchId, batchId, "sibling untouched");
    assert.equal(sibling.prompt, "batch cue");
    assert.equal(sibling.note, "batch memo");
  } finally {
    h.cleanup();
  }
});

/* --------------------------------------------------------- cancel_batch ----- */

test("panel cancel_batch: removes only uncleared non-declared rows of the batch and records lastAction", async () => {
  const h = await harness();
  try {
    h.store.addAlarms([
      fixtureAlarm("b-sched", { batchId: "batch_mix" }),
      fixtureAlarm("b-paused", { batchId: "batch_mix", status: "paused" }),
      fixtureAlarm("b-failed", { batchId: "batch_mix", status: "failed", lastError: "x", lastErrorAt: "2026-10-01T11:30:00.000Z" }),
      fixtureAlarm("b-done", { batchId: "batch_mix", status: "completed" }),
      fixtureAlarm("b-cancelled", { batchId: "batch_mix", status: "cancelled" }),
      fixtureAlarm("b-foreign", { batchId: "batch_mix", ownerSessionId: "sess-b", target: { mode: "resume", sourceType: "session", sessionId: "sess-b" } }),
      fixtureAlarm("b-declared", { batchId: "batch_mix", declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h", sourceId: "handle" } }),
      fixtureAlarm("other-batch", { batchId: "batch_other" })
    ]);
    await h.store.flush();

    const snap = okSnapshot(await h.action({ kind: "cancel_batch", batchId: "  batch_mix  " }));
    assert.deepEqual(snap.server.lastAction, {
      kind: "cancel_batch",
      removed: 4,
      batchId: "batch_mix",
      at: new Date(NOW).toISOString()
    });
    assert.equal(h.drives(), 1, "cancel_batch requests a drive");
    assert.deepEqual(h.store.listAlarms().map((a) => a.id).sort(), ["b-cancelled", "b-declared", "b-done", "other-batch"]);
    // Terminal/declared/other-batch rows were never touched.
    assert.equal(h.store.getAlarm("b-done")?.status, "completed");
    assert.equal(h.store.getAlarm("b-cancelled")?.status, "cancelled");
    assert.equal(h.store.getAlarm("b-declared")?.declared?.entry, "e1");
    assert.equal(h.store.getAlarm("other-batch")?.status, "scheduled");

    // Disk agrees with memory.
    const reloaded = await ProactiveStore.load(h.dir);
    assert.equal(reloaded.store.listAlarms().length, 4);

    // Second call: nothing uncleared left in the batch -> not_found (lastAction kept).
    const again = await h.action({ kind: "cancel_batch", batchId: "batch_mix" });
    const err = errOf(again);
    assert.equal(err.code, "not_found");
    assert.equal(err.message, "no uncleared alarm in batch batch_mix.");
    assert.equal(h.drives(), 1, "a failed cancel_batch does not drive");
    const after = await h.snapshot();
    assert.deepEqual(after.server.lastAction, {
      kind: "cancel_batch",
      removed: 4,
      batchId: "batch_mix",
      at: new Date(NOW).toISOString()
    });

    // Bad batchId shapes are closed bad_action.
    for (const batchId of ["", "   ", 42]) {
      const bad = await h.action({ kind: "cancel_batch", batchId });
      assert.equal(errOf(bad).code, "bad_action");
    }
  } finally {
    h.cleanup();
  }
});

test("panel cancel_batch: session scope rejects foreign batches with zero writes; host-wide may cancel them", async () => {
  const h = await harness();
  try {
    const seed = () => {
      h.store.addAlarms([
        fixtureAlarm("own-1", { batchId: "batch_cross" }),
        fixtureAlarm("foreign-1", { batchId: "batch_cross", ownerSessionId: "sess-b", target: { mode: "resume", sourceType: "session", sessionId: "sess-b" } })
      ]);
    };
    seed();
    await h.store.flush();
    const forbidden = await h.action({ kind: "cancel_batch", batchId: "batch_cross" }, "sess-a");
    const err = errOf(forbidden);
    assert.equal(err.code, "forbidden");
    assert.equal(err.message, "batch batch_cross contains alarms owned by another session.");
    assert.equal(h.store.listAlarms().length, 2, "forbidden cancel_batch writes nothing");
    assert.equal(h.drives(), 0);
    const snap = await h.snapshot();
    assert.equal(snap.server.lastAction, undefined);

    // A batch whose only completed member belongs to another session is NOT
    // forbidden under this scope: targets only cover uncleared rows.
    h.store.removeAlarm("own-1");
    h.store.replaceAlarm(fixtureAlarm("foreign-1", { batchId: "batch_cross", ownerSessionId: "sess-b", status: "completed", target: { mode: "resume", sourceType: "session", sessionId: "sess-b" } }));
    h.store.addAlarm(fixtureAlarm("own-2", { batchId: "batch_cross" }));
    await h.store.flush();
    const ownOnly = okSnapshot(await h.action({ kind: "cancel_batch", batchId: "batch_cross" }, "sess-a"));
    assert.deepEqual(ownOnly.server.lastAction, { kind: "cancel_batch", removed: 1, batchId: "batch_cross", at: new Date(NOW).toISOString() });
    assert.deepEqual(h.store.listAlarms().map((a) => a.id), ["foreign-1"], "only the owned uncleared row was removed");
    assert.equal(h.store.getAlarm("foreign-1")?.status, "completed");

    // Host-wide (no scope) may cancel a batch owned by another session.
    h.store.addAlarm(fixtureAlarm("foreign-2", { batchId: "batch_b", ownerSessionId: "sess-b", target: { mode: "resume", sourceType: "session", sessionId: "sess-b" } }));
    await h.store.flush();
    const host = okSnapshot(await h.action({ kind: "cancel_batch", batchId: "batch_b" }));
    assert.deepEqual(host.server.lastAction, { kind: "cancel_batch", removed: 1, batchId: "batch_b", at: new Date(NOW).toISOString() });
    assert.equal(h.store.getAlarm("foreign-2"), undefined);
  } finally {
    h.cleanup();
  }
});

test("panel cancel_batch: a failed persist rolls back and leaves the batch intact", async () => {
  const h = await harness();
  const realPersist = h.store.persist.bind(h.store);
  try {
    h.store.addAlarms([fixtureAlarm("x1", { batchId: "batch_fail" }), fixtureAlarm("x2", { batchId: "batch_fail" })]);
    await h.store.flush();
    h.store.persist = async () => { throw new Error("disk full"); };
    const res = await h.action({ kind: "cancel_batch", batchId: "batch_fail" });
    assert.equal(errOf(res).code, "persistence_uncertain");
    assert.deepEqual(h.store.listAlarms().map((a) => a.id).sort(), ["x1", "x2"], "read-committed rollback restored both rows");
    assert.equal(h.drives(), 0);
    const reloaded = await ProactiveStore.load(h.dir);
    assert.equal(reloaded.store.listAlarms().length, 2);
    const snap = await h.snapshot();
    assert.equal(snap.server.lastAction, undefined, "a failed cancel_batch records no lastAction");
  } finally {
    h.store.persist = realPersist;
    h.cleanup();
  }
});

/* -------------------------------------------------------- purge_history ----- */

test("panel purge_history: removes completed/cancelled non-file non-declared rows only (never active/failed/file/declared)", async () => {
  const h = await harness();
  try {
    h.store.addAlarms([
      fixtureAlarm("done-1", { status: "completed" }),
      fixtureAlarm("cancelled-1", { status: "cancelled", ownerSessionId: "sess-b", target: { mode: "resume", sourceType: "session", sessionId: "sess-b" } }),
      fixtureAlarm("done-2", { status: "completed", ownerSessionId: "sess-b", target: { mode: "resume", sourceType: "session", sessionId: "sess-b" } }),
      fixtureAlarm("scheduled-1"),
      fixtureAlarm("inflight-1", { status: "in-flight" }),
      fixtureAlarm("paused-1", { status: "paused" }),
      fixtureAlarm("failed-1", { status: "failed", lastError: "boom", lastErrorAt: "2026-10-01T11:30:00.000Z" }),
      fixtureAlarm("file-done", { type: "file", trigger: { file: "/ws/.life/w.json" }, status: "completed" }),
      fixtureAlarm("declared-done", { status: "completed", declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h", sourceId: "file-done" } })
    ]);
    await h.store.flush();

    // Session scope: only sess-a's history goes (done-1); sess-b's history stays.
    const scoped = okSnapshot(await h.action({ kind: "purge_history" }, "sess-a"));
    assert.deepEqual(scoped.server.lastAction, { kind: "purge_history", removed: 1, at: new Date(NOW).toISOString() });
    assert.equal(h.store.getAlarm("done-1"), undefined);
    assert.ok(h.store.getAlarm("cancelled-1") !== undefined, "foreign history survives a session-scoped purge");

    // Host-wide: removes every remaining completed/cancelled non-file non-declared row.
    const host = okSnapshot(await h.action({ kind: "purge_history" }));
    assert.deepEqual(host.server.lastAction, { kind: "purge_history", removed: 2, at: new Date(NOW).toISOString() });
    assert.deepEqual(h.store.listAlarms().map((a) => a.id).sort(), [
      "declared-done", "failed-1", "file-done", "inflight-1", "paused-1", "scheduled-1"
    ]);
    assert.equal(h.drives(), 2, "each purge that removed rows requests a drive");
    // The rejected categories are byte-identical to before.
    assert.equal(h.store.getAlarm("failed-1")?.lastError, "boom");
    assert.equal(h.store.getAlarm("file-done")?.status, "completed");
    assert.equal(h.store.getAlarm("declared-done")?.declared?.entry, "e1");

    // Disk agrees with memory.
    const reloaded = await ProactiveStore.load(h.dir);
    assert.deepEqual(reloaded.store.listAlarms().map((a) => a.id).sort(), [
      "declared-done", "failed-1", "file-done", "inflight-1", "paused-1", "scheduled-1"
    ]);
  } finally {
    h.cleanup();
  }
});

test("panel purge_history: nothing to purge is a zero-write no-drive ok with lastAction removed: 0", async () => {
  const h = await harness();
  const realPersist = h.store.persist.bind(h.store);
  let persistCalls = 0;
  try {
    h.store.addAlarms([fixtureAlarm("active-1"), fixtureAlarm("failed-1", { status: "failed" }), fixtureAlarm("file-1", { type: "file", trigger: { file: "/ws/.life/w.json" }, status: "completed" })]);
    await h.store.flush();
    h.store.persist = () => { persistCalls += 1; return realPersist(); };
    const snap = okSnapshot(await h.action({ kind: "purge_history" }));
    assert.deepEqual(snap.server.lastAction, { kind: "purge_history", removed: 0, at: new Date(NOW).toISOString() });
    assert.equal(persistCalls, 0, "a no-op purge must not write to disk");
    assert.equal(h.drives(), 0, "a no-op purge must not request a drive");
    assert.equal(h.store.listAlarms().length, 3);
  } finally {
    h.store.persist = realPersist;
    h.cleanup();
  }
});

test("panel purge_history: a failed persist rolls everything back and records no lastAction", async () => {
  const h = await harness();
  const realPersist = h.store.persist.bind(h.store);
  try {
    h.store.addAlarms([fixtureAlarm("done-1", { status: "completed" }), fixtureAlarm("done-2", { status: "cancelled" })]);
    await h.store.flush();
    h.store.persist = async () => { throw new Error("disk full"); };
    const res = await h.action({ kind: "purge_history" });
    assert.equal(errOf(res).code, "persistence_uncertain");
    assert.deepEqual(h.store.listAlarms().map((a) => a.id).sort(), ["done-1", "done-2"]);
    assert.equal(h.drives(), 0);
    const reloaded = await ProactiveStore.load(h.dir);
    assert.equal(reloaded.store.listAlarms().length, 2);
    const snap = await h.snapshot();
    assert.equal(snap.server.lastAction, undefined);
  } finally {
    h.store.persist = realPersist;
    h.cleanup();
  }
});

/* --------------------------------------------- lastAction + cancel failed --- */

test("panel cancel clears a failed alarm; toggle/fire/edit still reject failed rows", async () => {
  const h = await harness();
  try {
    h.store.addAlarms([
      fixtureAlarm("failed-clear", { status: "failed", lastError: "session missing", lastErrorAt: "2026-10-01T11:30:00.000Z" }),
      fixtureAlarm("failed-other", { status: "failed" })
    ]);
    await h.store.flush();
    for (const kind of ["toggle", "fire"] as const) {
      const res = await h.action({ kind, id: "failed-other" });
      assert.equal(errOf(res).code, "invalid_action", kind + " must reject a failed alarm");
    }
    assert.equal(errOf(await h.action({ kind: "edit", id: "failed-other", args: { after_seconds: 60 } })).code, "invalid_action");
    const snap = okSnapshot(await h.action({ kind: "cancel", id: "failed-clear" }));
    assert.equal(snap.alarms.some((a) => a.id === "failed-clear"), false, "cleared failed alarm leaves the snapshot");
    assert.equal(h.store.getAlarm("failed-clear"), undefined);
    assert.equal(h.drives(), 1);
    assert.equal(snap.server.lastAction, undefined, "plain cancel records no lastAction");
  } finally {
    h.cleanup();
  }
});

test("panel lastAction: any other successful action clears it; the latest destructive action replaces it", async () => {
  const h = await harness();
  try {
    h.store.addAlarms([fixtureAlarm("done-1", { status: "completed" }), fixtureAlarm("b1", { batchId: "batch_z" })]);
    await h.store.flush();
    const purged = okSnapshot(await h.action({ kind: "purge_history" }));
    assert.equal(purged.server.lastAction?.kind, "purge_history");
    // Another successful action clears it.
    const cfg = okSnapshot(await h.action({ kind: "update_config", patch: { max_deliveries_per_day: 4 } }));
    assert.equal(cfg.server.lastAction, undefined);
    // A batch cancel sets it again.
    const cancelled = okSnapshot(await h.action({ kind: "cancel_batch", batchId: "batch_z" }));
    assert.deepEqual(cancelled.server.lastAction, { kind: "cancel_batch", removed: 1, batchId: "batch_z", at: new Date(NOW).toISOString() });
    // A plain create clears it as well.
    const created = okSnapshot(await h.action({ kind: "create", sessionId: "sess-a", args: { after_seconds: 60 } }));
    assert.equal(created.server.lastAction, undefined);
  } finally {
    h.cleanup();
  }
});

/* ------------------------------------------------- contract form mappers ---- */

test("panel contract: SPREAD_FORM_DEFAULTS and spreadArgsFromForm map every field deterministically", () => {
  assert.deepEqual(SPREAD_FORM_DEFAULTS, { spreadStartSeconds: 1800, spreadEndSeconds: 5400, spreadCount: 3, spreadMinGapSeconds: 300 });

  // Defaults: only the four window keys are emitted.
  assert.deepEqual(spreadArgsFromForm({ kind: "spread" }), {
    start_in_seconds: 1800, end_in_seconds: 5400, count: 3, min_gap_seconds: 300
  });

  // Overrides + trimmed note/prompt + explicit quiet/idle/target/zone.
  const full = spreadArgsFromForm({
    kind: "spread",
    spreadStartSeconds: 60, spreadEndSeconds: 600, spreadCount: 2, spreadMinGapSeconds: 120,
    note: "  memo  ", prompt: "  cue  ",
    respectQuietHours: false, minIdleSeconds: 45,
    targetMode: "resume", targetSource: "session", targetSessionId: "  sess-9  ",
    timeZone: "  Asia/Shanghai  "
  });
  assert.deepEqual(full, {
    start_in_seconds: 60, end_in_seconds: 600, count: 2, min_gap_seconds: 120,
    note: "memo", prompt: "cue", respect_quiet_hours: false, min_idle_seconds: 45,
    target_session_id: "sess-9", time_zone: "Asia/Shanghai"
  });

  // Zero/negative minIdleSeconds omitted; blank strings omitted; respect emitted only when defined.
  const sparse = spreadArgsFromForm({
    kind: "spread", note: "   ", prompt: "", minIdleSeconds: 0, targetSessionId: "   ", timeZone: "   "
  });
  assert.deepEqual(sparse, { start_in_seconds: 1800, end_in_seconds: 5400, count: 3, min_gap_seconds: 300 });
  assert.equal("respect_quiet_hours" in sparse, false);
  assert.equal("min_idle_seconds" in sparse, false);

  // Non-resume/session destinations never leak target_session_id (spread is resume/session only).
  for (const form of [
    { kind: "spread", targetMode: "fork", targetSessionId: "sess-9" },
    { kind: "spread", targetMode: "new", targetSessionId: "sess-9" },
    { kind: "spread", targetSource: "workspace", targetSessionId: "sess-9", targetWorkspaceId: "ws-1" },
    { kind: "spread", targetSource: "preset", targetSessionId: "sess-9", targetPresetId: "dev" }
  ] as PanelCreateForm[]) {
    const mapped = spreadArgsFromForm(form) as unknown as Record<string, unknown>;
    assert.equal("target_session_id" in mapped, false, "non-resume/session target must not emit target_session_id: " + JSON.stringify(form));
    for (const banned of ["target_mode", "target_source", "target_workspace_id", "target_preset_id", "compaction", "jitter_seconds"]) {
      assert.equal(banned in mapped, false, banned + " must never be emitted by spreadArgsFromForm");
    }
  }
});

test("panel contract: createArgsFromForm keeps prompt optional, trims note, and routes spread defensively", () => {
  // Blank/absent prompt is omitted; note trimmed when non-empty.
  assert.deepEqual(createArgsFromForm({ kind: "once", afterSeconds: 60 }), { after_seconds: 60 });
  assert.deepEqual(createArgsFromForm({ kind: "once", afterSeconds: 60, prompt: "   ", note: "   " }), { after_seconds: 60 });
  assert.deepEqual(createArgsFromForm({ kind: "once", afterSeconds: 60, prompt: "  raw pad  ", note: "  memo  " }), {
    prompt: "  raw pad  ", note: "memo", after_seconds: 60
  });
  // Spread forms fall back to spreadArgsFromForm when routed through create.
  const form: PanelCreateForm = {
    kind: "spread", spreadStartSeconds: 10, spreadEndSeconds: 100, spreadCount: 2, spreadMinGapSeconds: 5, note: "n"
  };
  assert.deepEqual(createArgsFromForm(form), spreadArgsFromForm(form));
  // Existing shapes remain untouched (prompt kept verbatim, no note key added).
  assert.deepEqual(createArgsFromForm({ kind: "every", prompt: "p", everySeconds: 3600 }), { prompt: "p", every_seconds: 3600 });
  assert.deepEqual(createArgsFromForm({ kind: "file", prompt: "p", scheduleFile: " /ws/.life/w.json " }), {
    prompt: "p", schedule_file: "/ws/.life/w.json"
  });
});

/* ------------------------------------------ M4 final-review regressions ---- */

test("create_spread: a blank or malformed owner sessionId is rejected even with a valid target_session_id", async () => {
  const h = await harness();
  try {
    const baseArgs = { start_in_seconds: 60, end_in_seconds: 700, count: 2, min_gap_seconds: 60, target_session_id: "sess-b" };
    for (const badOwner of ["   ", " sess-a", "sess-a ", "sess a", "a/b", "../evil", ".", "..", "x".repeat(201)]) {
      const res = await h.action({ kind: "create_spread", sessionId: badOwner, args: baseArgs });
      const err = errOf(res);
      assert.equal(err.code, "invalid_trigger", "owner " + JSON.stringify(badOwner) + " must be invalid_trigger");
      assert.equal(err.message, "sessionId must be a valid dsh session id.", "owner " + JSON.stringify(badOwner));
    }
    // Validity is checked before the scope comparison (whitespace owner under a session scope is still invalid_trigger).
    const scoped = errOf(await h.action({ kind: "create_spread", sessionId: "   ", args: baseArgs }, "sess-a"));
    assert.equal(scoped.code, "invalid_trigger");
    assert.equal(scoped.message, "sessionId must be a valid dsh session id.");
    // The empty string keeps its distinct required message.
    const empty = errOf(await h.action({ kind: "create_spread", sessionId: "", args: baseArgs }));
    assert.equal(empty.code, "invalid_trigger");
    assert.equal(empty.message, "sessionId is required.");
    assert.equal(h.store.listAlarms().length, 0, "invalid owners never write");
    assert.equal(h.drives(), 0, "invalid owners never drive");

    // Valid edge owner (dots/underscores/dashes) still creates normally.
    const ok = okSnapshot(await h.action({ kind: "create_spread", sessionId: "sess_a-1.2", args: baseArgs }));
    assert.equal(ok.alarms.length, 2);
    assert.ok(h.store.listAlarms().every((a) => a.ownerSessionId === "sess_a-1.2"));
    assert.ok(h.store.listAlarms().every((a) => a.target.mode === "resume" && "sessionId" in a.target && a.target.sessionId === "sess-b"));
    assert.equal(h.drives(), 1);
  } finally {
    h.cleanup();
  }
});

test("cancel_batch: never removes in-flight rows; a batch holding only in-flight/terminal rows is not_found with zero writes", async () => {
  const h = await harness();
  try {
    h.store.addAlarms([
      fixtureAlarm("c-sched", { batchId: "batch_run", status: "scheduled" }),
      fixtureAlarm("c-paused", { batchId: "batch_run", status: "paused" }),
      fixtureAlarm("c-failed", { batchId: "batch_run", status: "failed", lastError: "e", lastErrorAt: "2026-10-01T11:30:00.000Z" }),
      fixtureAlarm("c-inflight", { batchId: "batch_run", status: "in-flight" }),
      fixtureAlarm("c-done", { batchId: "batch_run", status: "completed" }),
      fixtureAlarm("c-cancelled", { batchId: "batch_run", status: "cancelled" }),
      fixtureAlarm("c-file", { batchId: "batch_run", type: "file", trigger: { file: "/ws/.life/w.json" }, status: "scheduled" }),
      fixtureAlarm("c-declared", { batchId: "batch_run", status: "scheduled", declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h", sourceId: "c-file" } })
    ]);
    await h.store.flush();
    const snap = okSnapshot(await h.action({ kind: "cancel_batch", batchId: "batch_run" }));
    assert.deepEqual(snap.server.lastAction, { kind: "cancel_batch", removed: 3, batchId: "batch_run", at: new Date(NOW).toISOString() });
    // The in-flight row is a wake currently executing: it must survive untouched.
    const inflight = h.store.getAlarm("c-inflight");
    assert.ok(inflight !== undefined, "the in-flight alarm must not be deleted by cancel_batch");
    assert.equal(inflight.status, "in-flight");
    assert.deepEqual(h.store.listAlarms().map((a) => a.id).sort(), [
      "c-cancelled", "c-declared", "c-done", "c-file", "c-inflight"
    ]);
    assert.equal(h.drives(), 1);

    // A batch with only in-flight / terminal members: nothing cancelable ->
    // not_found, zero writes, zero drives, in-flight row intact.
    h.store.addAlarms([
      fixtureAlarm("only-run", { batchId: "batch_only_run", status: "in-flight" }),
      fixtureAlarm("only-done", { batchId: "batch_only_run", status: "completed" }),
      fixtureAlarm("only-canc", { batchId: "batch_only_run", status: "cancelled" })
    ]);
    await h.store.flush();
    const realPersist = h.store.persist.bind(h.store);
    let persistCalls = 0;
    h.store.persist = () => { persistCalls += 1; return realPersist(); };
    const none = errOf(await h.action({ kind: "cancel_batch", batchId: "batch_only_run" }));
    assert.equal(none.code, "not_found");
    assert.equal(none.message, "no uncleared alarm in batch batch_only_run.");
    assert.equal(persistCalls, 0, "a not_found cancel_batch must not write to disk");
    assert.equal(h.drives(), 1, "a not_found cancel_batch must not request a drive");
    assert.equal(h.store.getAlarm("only-run")?.status, "in-flight");
    assert.equal(h.store.listAlarms().length, 8, "no row was deleted");
    // lastAction keeps the previous successful cancel_batch note.
    const after = await h.snapshot();
    assert.deepEqual(after.server.lastAction, { kind: "cancel_batch", removed: 3, batchId: "batch_run", at: new Date(NOW).toISOString() });
  } finally {
    h.cleanup();
  }
});

test("duplicate alarm ids: purge_history refuses the whole batch (corrupt_store) so a protected row is never deleted", async () => {
  // Final-review counterexample: two stored rows share id "dup"; the first is
  // another session's protected scheduled row, the second is this session's
  // completed history. Deleting by id would hit the first row and lose the
  // protected alarm — so the whole operation must be refused with zero writes.
  const seeded = await loadStoreFromRecords([
    fixtureAlarm("dup", { ownerSessionId: "sess-b", status: "scheduled", target: { mode: "resume", sourceType: "session", sessionId: "sess-b" } }),
    fixtureAlarm("dup", { ownerSessionId: "sess-a", status: "completed" })
  ]);
  const h = await harness({}, seeded);
  try {
    for (const scope of ["sess-a", undefined] as const) {
      const res = await h.action({ kind: "purge_history" }, scope);
      const err = errOf(res);
      assert.equal(err.code, "corrupt_store", "scope " + String(scope));
      assert.equal(err.message, "duplicate alarm id detected; refusing batch delete");
    }
    assert.equal(h.store.listAlarms().length, 2, "both duplicate-id rows survive");
    const rows = h.store.listAlarms();
    assert.equal(rows[0]!.ownerSessionId, "sess-b");
    assert.equal(rows[0]!.status, "scheduled", "the protected scheduled row must not be deleted");
    assert.equal(rows[1]!.ownerSessionId, "sess-a");
    assert.equal(rows[1]!.status, "completed");
    assert.equal(h.drives(), 0);
    const snap = await h.snapshot();
    assert.equal(snap.server.lastAction, undefined, "a refused purge records no lastAction");
    const reloaded = await ProactiveStore.load(h.dir);
    assert.equal(reloaded.store.listAlarms().length, 2, "disk unchanged");
  } finally {
    h.cleanup();
  }
});

test("duplicate alarm ids: a duplicate-id file handle is never deleted by purge_history", async () => {
  const seeded = await loadStoreFromRecords([
    fixtureAlarm("dup", { ownerSessionId: "sess-b", type: "file", trigger: { file: "/ws/.life/w.json" }, status: "scheduled" }),
    fixtureAlarm("dup", { ownerSessionId: "sess-a", status: "completed" })
  ]);
  const h = await harness({}, seeded);
  try {
    const res = await h.action({ kind: "purge_history" });
    const err = errOf(res);
    assert.equal(err.code, "corrupt_store");
    assert.equal(err.message, "duplicate alarm id detected; refusing batch delete");
    assert.equal(h.store.listAlarms().length, 2);
    assert.equal(h.store.listAlarms()[0]!.type, "file");
    assert.equal(h.store.listAlarms()[0]!.status, "scheduled");
    assert.equal(h.drives(), 0);
  } finally {
    h.cleanup();
  }
});

test("duplicate alarm ids: cancel_batch refuses the whole batch (corrupt_store) with zero deletions", async () => {
  // Same duplicate-id hazard for batch cancellation: the target row shares its
  // id with another session's completed row (protected, first in the table).
  const seeded = await loadStoreFromRecords([
    fixtureAlarm("dup", { ownerSessionId: "sess-b", batchId: "batch_other", status: "completed", target: { mode: "resume", sourceType: "session", sessionId: "sess-b" } }),
    fixtureAlarm("dup", { ownerSessionId: "sess-a", batchId: "batch_dup", status: "scheduled" })
  ]);
  const h = await harness({}, seeded);
  try {
    for (const scope of ["sess-a", undefined] as const) {
      const res = await h.action({ kind: "cancel_batch", batchId: "batch_dup" }, scope);
      const err = errOf(res);
      assert.equal(err.code, "corrupt_store", "scope " + String(scope));
      assert.equal(err.message, "duplicate alarm id detected; refusing batch delete");
    }
    assert.equal(h.store.listAlarms().length, 2, "both duplicate-id rows survive");
    assert.equal(h.store.listAlarms()[0]!.status, "completed", "the first (protected) row must not be deleted");
    assert.equal(h.store.listAlarms()[1]!.status, "scheduled");
    assert.equal(h.drives(), 0);
    const snap = await h.snapshot();
    assert.equal(snap.server.lastAction, undefined, "a refused batch cancel records no lastAction");
    const reloaded = await ProactiveStore.load(h.dir);
    assert.equal(reloaded.store.listAlarms().length, 2);
  } finally {
    h.cleanup();
  }
});
