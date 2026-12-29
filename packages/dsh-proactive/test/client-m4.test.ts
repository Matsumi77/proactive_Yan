/**
 * M4 client-side pure-function + locale parity regressions. These imports run
 * under node:test (React is a devDependency and the module only pulls the
 * contract/domain constants at import time).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  alarmHeadline,
  cancellableBatchCount,
  countdownLabel,
  groupVisibleRows,
  promptPreview,
  purgeableCount,
  typeLabel,
  validateSpreadForm,
  type AlarmRow
} from "../src/client/sections.js";
import { en, zh, type ProactivePanelCopy } from "../src/client/locales.js";
import {
  SPREAD_FORM_DEFAULTS,
  firstDuplicateAlarmId,
  hasDuplicateAlarmIds,
  isBatchCancelable,
  isHistoryPurgeable,
  type PanelCreateForm
} from "../src/panel/contract.js";
import { MAX_SPREAD_COUNT, MAX_SPREAD_GAP_SECONDS, MAX_SPREAD_WINDOW_SECONDS } from "../src/domain.js";

const NEW_LOCALE_KEYS = [
  "typeSpread", "noteLabel", "notePlaceholder", "promptOptionalHint", "batchLabel", "batchCount",
  "batchCollapse", "batchExpand", "cancelBatch", "confirmCancelBatch", "clearFailed", "lastErrorLabel",
  "lastErrorAtLabel", "filterFailed", "filterHistory", "purgeHistory", "confirmPurge", "countdownDue",
  "spreadStart", "spreadEnd", "spreadCount", "spreadMinGap", "spreadWindowHint", "spreadErrWindow",
  "spreadErrCount", "spreadErrGap", "spreadTargetHint"
] as const;

function row(overrides: Partial<AlarmRow> & { id: string }): AlarmRow {
  return {
    sessionId: "s1",
    type: "once",
    targetMode: "resume",
    respectQuietHours: false,
    prompt: "p",
    nextDueAt: "2026-10-01T12:00:00.000Z",
    createdAt: "2026-10-01T11:00:00.000Z",
    state: "scheduled",
    compaction: "minimal",
    ...overrides
  };
}

test("promptPreview: collapses whitespace, trims, and truncates by code points with an ellipsis", () => {
  assert.equal(promptPreview(""), "");
  assert.equal(promptPreview("   \n\t  "), "");
  assert.equal(promptPreview("  hello   world\n\nagain  "), "hello world again");
  // Exactly at the default max (120 code points): no ellipsis.
  const exact = "a".repeat(120);
  assert.equal(promptPreview(exact), exact);
  // One over: first 120 + ellipsis.
  const over = "a".repeat(121);
  assert.equal(promptPreview(over), "a".repeat(120) + "…");
  // Custom max.
  assert.equal(promptPreview("abcdef", 5), "abcde…");
  assert.equal(promptPreview("abcde", 5), "abcde");
  // Emoji are code points: never split a surrogate pair.
  const emoji = "🚀".repeat(3);
  const truncated = promptPreview(emoji, 2);
  assert.equal(truncated, "🚀🚀…");
  assert.equal(Array.from(truncated).length, 3);
  assert.ok(!truncated.includes("\uFFFD"));
  // Whitespace-only prompt previews to empty even with a custom max.
  assert.equal(promptPreview("  \n ", 10), "");
});

test("alarmHeadline: non-empty note wins (verbatim), otherwise falls back to the prompt preview", () => {
  assert.deepEqual(alarmHeadline({ note: "备注原文", prompt: "回退提示" }), { text: "备注原文", fromNote: true });
  // Presence is length > 0 without trimming (contract).
  assert.deepEqual(alarmHeadline({ note: "  ", prompt: "回退提示" }), { text: "  ", fromNote: true });
  // Empty string note is treated as absent.
  assert.deepEqual(alarmHeadline({ note: "", prompt: "回退提示" }), { text: "回退提示", fromNote: false });
  assert.deepEqual(alarmHeadline({ prompt: "  回退   提示  " }), { text: "回退 提示", fromNote: false });
  // Long prompt falls back through promptPreview (120 code points + ellipsis).
  const long = "x".repeat(130);
  assert.deepEqual(alarmHeadline({ prompt: long }), { text: "x".repeat(120) + "…", fromNote: false });
  // Empty prompt falls back to empty text.
  assert.deepEqual(alarmHeadline({ prompt: "   " }), { text: "", fromNote: false });
});

test("countdownLabel: renders s/m/h/d buckets and the due label, empty for an unparseable instant", () => {
  const copy: Pick<ProactivePanelCopy, "countdownDue"> = { countdownDue: zh.countdownDue };
  const now = Date.parse("2026-10-01T12:00:00.000Z");
  const at = (msFromNow: number) => new Date(now + msFromNow).toISOString();

  assert.equal(countdownLabel("not-a-date", now, copy), "");
  assert.equal(countdownLabel("", now, copy), "");

  // <= 0: due label.
  assert.equal(countdownLabel(at(0), now, copy), copy.countdownDue);
  assert.equal(countdownLabel(at(-5000), now, copy), copy.countdownDue);
  // Sub-second positive delta floors to 0 -> due label.
  assert.equal(countdownLabel(at(999), now, copy), copy.countdownDue);

  assert.equal(countdownLabel(at(1000), now, copy), "1s");
  assert.equal(countdownLabel(at(45_000), now, copy), "45s");
  assert.equal(countdownLabel(at(59_999), now, copy), "59s");
  assert.equal(countdownLabel(at(60_000), now, copy), "1m 0s");
  assert.equal(countdownLabel(at(125_000), now, copy), "2m 5s");
  assert.equal(countdownLabel(at(3_599_000), now, copy), "59m 59s");
  assert.equal(countdownLabel(at(3_600_000), now, copy), "1h 0m");
  assert.equal(countdownLabel(at(5_400_000), now, copy), "1h 30m");
  assert.equal(countdownLabel(at(86_399_000), now, copy), "23h 59m");
  assert.equal(countdownLabel(at(86_400_000), now, copy), "1d 0h");
  // 2d 3h: delta 183600s.
  assert.equal(countdownLabel(at((2 * 86400 + 3 * 3600) * 1000), now, copy), "2d 3h");
  // Floor, not round: 1.9s -> 1s.
  assert.equal(countdownLabel(at(1900), now, copy), "1s");
});

test("groupVisibleRows: batches gather at the batchId's first occurrence, preserving relative order", () => {
  assert.deepEqual(groupVisibleRows([]), []);
  const a = row({ id: "a" });
  const b1 = row({ id: "b1", batchId: "B1" });
  const c = row({ id: "c" });
  const b2 = row({ id: "b2", batchId: "B1" });
  const d = row({ id: "d", batchId: "" });
  const e = row({ id: "e", batchId: "B2" });
  const f = row({ id: "f", batchId: "B1" });
  const grouped = groupVisibleRows([a, b1, c, b2, d, e, f]);
  assert.deepEqual(
    grouped.map((g) => (g.kind === "single" ? g.alarm.id : ["batch", g.batchId, g.rows.map((r) => r.id)])),
    [
      "a",
      ["batch", "B1", ["b1", "b2", "f"]],
      "c",
      "d",
      ["batch", "B2", ["e"]]
    ]
  );
  // Empty-string batchId is treated as a plain single row (never a batch group).
  assert.ok(grouped.every((g) => g.kind !== "batch" || g.batchId !== ""));
  // All singles keeps order.
  const singles = groupVisibleRows([row({ id: "x" }), row({ id: "y" }), row({ id: "z" })]);
  assert.ok(singles.every((g) => g.kind === "single"));
  assert.deepEqual(singles.map((g) => (g.kind === "single" ? g.alarm.id : "")), ["x", "y", "z"]);
});

test("cancellableBatchCount / purgeableCount: count only the states each action may touch", () => {
  const alarms: AlarmRow[] = [
    row({ id: "s", batchId: "B", state: "scheduled" }),
    row({ id: "o", batchId: "B", state: "overdue" }),
    row({ id: "i", batchId: "B", state: "in-flight" }),
    row({ id: "p", batchId: "B", state: "paused" }),
    row({ id: "f", batchId: "B", state: "failed" }),
    row({ id: "done", batchId: "B", state: "completed" }),
    row({ id: "canc", batchId: "B", state: "cancelled" }),
    row({ id: "file", batchId: "B", state: "scheduled", type: "file" }),
    row({ id: "other", batchId: "B2", state: "scheduled" }),
    row({ id: "plain", state: "scheduled" })
  ];
  // Only never-fired or failed rows are cancelable: an in-flight row is a wake
  // currently executing and must never be removed by a batch cancel.
  assert.equal(cancellableBatchCount(alarms, "B"), 4, "counts scheduled/overdue/paused/failed non-file members; excludes in-flight");
  assert.equal(cancellableBatchCount(alarms, "B2"), 1);
  assert.equal(cancellableBatchCount(alarms, "missing"), 0);
  assert.equal(cancellableBatchCount([], "B"), 0);
  // A batch holding only in-flight + terminal members reports 0 (the batch
  // cancel button disables itself and the host returns not_found).
  assert.equal(cancellableBatchCount([
    row({ id: "run", batchId: "B3", state: "in-flight" }),
    row({ id: "done", batchId: "B3", state: "completed" }),
    row({ id: "canc", batchId: "B3", state: "cancelled" })
  ], "B3"), 0);

  assert.equal(purgeableCount(alarms), 2, "completed + cancelled non-file only");
  assert.equal(purgeableCount([row({ id: "file-done", type: "file", state: "completed" })]), 0, "file handles are never purgeable");
  assert.equal(purgeableCount([row({ id: "file-canc", type: "file", state: "cancelled" })]), 0);
  assert.equal(purgeableCount([row({ id: "failed", state: "failed" })]), 0, "failed is active, never purged");
  assert.equal(purgeableCount([]), 0);
});

test("contract predicates back the client counts: isBatchCancelable / isHistoryPurgeable parity", () => {
  const base = {
    batchId: "B", type: "once", status: "scheduled", ownerSessionId: "sess-a"
  };
  // isBatchCancelable: scheduled/paused/failed non-file non-declared members of THIS batch only.
  for (const status of ["scheduled", "paused", "failed"]) {
    assert.equal(isBatchCancelable({ ...base, status }, "B"), true, "status " + status + " must be batch-cancelable");
  }
  for (const status of ["in-flight", "completed", "cancelled"]) {
    assert.equal(isBatchCancelable({ ...base, status }, "B"), false, "status " + status + " must never be batch-canceled");
  }
  assert.equal(isBatchCancelable({ ...base, batchId: "other" }, "B"), false, "other batch excluded");
  assert.equal(isBatchCancelable({ ...base, type: "file" }, "B"), false, "file handles excluded");
  assert.equal(isBatchCancelable({ ...base, declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h" } }, "B"), false, "declared children excluded");

  // Parity with the client count: stored statuses map 1:1 onto AlarmRow states
  // (the UI's extra "overdue" state is a stored "scheduled" row).
  const storedRows = [
    { ...base, id: "a", status: "scheduled" },
    { ...base, id: "b", status: "paused" },
    { ...base, id: "c", status: "failed" },
    { ...base, id: "d", status: "in-flight" },
    { ...base, id: "e", status: "completed" },
    { ...base, id: "f", status: "cancelled" }
  ];
  const backendCount = storedRows.filter((a) => isBatchCancelable(a, "B")).length;
  const clientCount = cancellableBatchCount(storedRows.map((a) => row({ id: a.id, batchId: "B", state: a.status })), "B");
  assert.equal(backendCount, 3);
  assert.equal(clientCount, backendCount, "client batch-cancel count must equal the backend predicate count");

  // isHistoryPurgeable: completed/cancelled non-file non-declared rows, scoped when asked.
  const hist = { type: "once", status: "completed", ownerSessionId: "sess-a" };
  assert.equal(isHistoryPurgeable(hist, undefined), true);
  assert.equal(isHistoryPurgeable(hist, "sess-a"), true);
  assert.equal(isHistoryPurgeable(hist, "sess-b"), false, "foreign history excluded under a session scope");
  assert.equal(isHistoryPurgeable({ ...hist, status: "cancelled" }, undefined), true);
  for (const status of ["scheduled", "in-flight", "paused", "failed"]) {
    assert.equal(isHistoryPurgeable({ ...hist, status }, undefined), false, status + " is never history");
  }
  assert.equal(isHistoryPurgeable({ ...hist, type: "file" }, undefined), false, "file handles never purged");
  assert.equal(isHistoryPurgeable({ ...hist, declared: { file: "/ws/.life/w.json", entry: "e1", hash: "h" } }, undefined), false, "declared children never purged");
});

test("duplicate-id helpers detect a repeated id across the whole table (not just the target ids)", () => {
  const table = [{ id: "a" }, { id: "dup" }, { id: "b" }, { id: "dup" }];
  assert.equal(firstDuplicateAlarmId(table, ["a", "b"]), undefined, "no duplicate among the target ids");
  assert.equal(firstDuplicateAlarmId(table, ["a", "dup", "b"]), "dup");
  assert.equal(firstDuplicateAlarmId(table, ["dup", "a"]), "dup");
  assert.equal(hasDuplicateAlarmIds(table, ["a"]), false);
  assert.equal(hasDuplicateAlarmIds(table, ["dup"]), true);
  assert.equal(hasDuplicateAlarmIds([{ id: "x" }, { id: "y" }], ["x", "y"]), false);
  assert.equal(firstDuplicateAlarmId([], ["x"]), undefined);
});

test("edit-mode spread guards + snapshot sequence guards are present in the client sources", () => {
  const sections = readFileSync(fileURLToPath(new URL("../../src/client/sections.tsx", import.meta.url)), "utf8");
  const panel = readFileSync(fileURLToPath(new URL("../../src/client/panel.tsx", import.meta.url)), "utf8");
  const sessionPanel = readFileSync(fileURLToPath(new URL("../../src/client/session-panel.tsx", import.meta.url)), "utf8");
  // Backend-side contract: edit forms are once/every/cron/file only; the spread
  // kind button is conditionally hidden while editing, pickKind ignores it,
  // canSubmit refuses it, and both panels refuse to submit an edit as spread.
  assert.ok(sections.includes("if (editing === true) return;"), "pickKind must ignore spread while editing");
  assert.ok(sections.includes("{editing === true ? null : ("), "the spread type button must be hidden while editing");
  assert.ok(sections.includes("!(editing === true && kind === \"spread\")"), "canSubmit must refuse spread while editing");
  for (const [name, source] of [["panel.tsx", panel], ["session-panel.tsx", sessionPanel]] as const) {
    assert.ok(source.includes('editingId === null || form.kind === "spread"'), name + " submitEdit must guard against spread");
    assert.ok(source.includes("snapshotSeq"), name + " must guard snapshot refreshes with a monotonic sequence");
    assert.ok(source.includes("++snapshotSeq.current"), name + " must allocate a new sequence per refresh");
    assert.ok(source.includes("seq !== snapshotSeq.current"), name + " must drop stale responses");
    assert.ok(source.includes("snapshotSeq.current += 1"), name + " must invalidate in-flight refreshes around an action");
  }
});

test("validateSpreadForm mirrors the host spread rules with window -> count -> gap precedence", () => {
  assert.equal(SPREAD_FORM_DEFAULTS.spreadStartSeconds, 1800);
  assert.equal(SPREAD_FORM_DEFAULTS.spreadEndSeconds, 5400);
  assert.equal(SPREAD_FORM_DEFAULTS.spreadCount, 3);
  assert.equal(SPREAD_FORM_DEFAULTS.spreadMinGapSeconds, 300);

  // Defaults are valid; an explicit feasible boundary ((count-1)*gap == window) is valid.
  assert.deepEqual(validateSpreadForm({ kind: "spread" }), { ok: true });
  assert.deepEqual(validateSpreadForm({ kind: "spread", spreadStartSeconds: 10, spreadEndSeconds: 30, spreadCount: 3, spreadMinGapSeconds: 10 }), { ok: true });
  // Max count 8 on an exact-fit window.
  assert.deepEqual(validateSpreadForm({ kind: "spread", spreadStartSeconds: 1, spreadEndSeconds: 1 + 7 * 300, spreadCount: MAX_SPREAD_COUNT, spreadMinGapSeconds: 300 }), { ok: true });

  // window arm: start bounds / non-integers, end bounds / non-integers.
  for (const patch of [
    { spreadStartSeconds: 0 }, { spreadStartSeconds: -5 }, { spreadStartSeconds: 0.5 },
    { spreadStartSeconds: Number.NaN }, { spreadStartSeconds: MAX_SPREAD_WINDOW_SECONDS + 1 },
    { spreadEndSeconds: 1800 }, { spreadEndSeconds: 100 },
    { spreadEndSeconds: MAX_SPREAD_WINDOW_SECONDS + 1 }, { spreadEndSeconds: 1900.5 }
  ] as Partial<PanelCreateForm>[]) {
    assert.deepEqual(validateSpreadForm({ kind: "spread", ...patch }), { ok: false, reason: "window" }, JSON.stringify(patch));
  }

  // count arm.
  for (const count of [0, -1, MAX_SPREAD_COUNT + 1, 1.5, Number.NaN]) {
    assert.deepEqual(validateSpreadForm({ kind: "spread", spreadCount: count }), { ok: false, reason: "count" }, "count=" + String(count));
  }

  // gap arm: range / integer / infeasible window.
  for (const gap of [0, -1, MAX_SPREAD_GAP_SECONDS + 1, 2.5, Number.NaN]) {
    assert.deepEqual(validateSpreadForm({ kind: "spread", spreadMinGapSeconds: gap }), { ok: false, reason: "gap" }, "gap=" + String(gap));
  }
  // (count-1)*gap = 20 > window 19 -> infeasible gap.
  assert.deepEqual(validateSpreadForm({ kind: "spread", spreadStartSeconds: 10, spreadEndSeconds: 29, spreadCount: 3, spreadMinGapSeconds: 10 }), { ok: false, reason: "gap" });

  // Precedence: window beats count beats gap.
  assert.deepEqual(validateSpreadForm({ kind: "spread", spreadStartSeconds: 0, spreadCount: 0, spreadMinGapSeconds: 0 }), { ok: false, reason: "window" });
  assert.deepEqual(validateSpreadForm({ kind: "spread", spreadStartSeconds: 10, spreadEndSeconds: 100, spreadCount: 0, spreadMinGapSeconds: 0 }), { ok: false, reason: "count" });
  assert.deepEqual(validateSpreadForm({ kind: "spread", spreadStartSeconds: 10, spreadEndSeconds: 100, spreadCount: 2, spreadMinGapSeconds: 0 }), { ok: false, reason: "gap" });
});

test("typeLabel: the new spread type maps to copy.typeSpread in both locales", () => {
  assert.equal(typeLabel(zh, "spread"), zh.typeSpread);
  assert.equal(typeLabel(en, "spread"), en.typeSpread);
  assert.ok(zh.typeSpread.length > 0 && en.typeSpread.length > 0);
  // Unknown types fall back to the raw string.
  assert.equal(typeLabel(zh, "mystery"), "mystery");
});

test("locales: zh/en key sets are identical (156 keys), all 27 new keys exist, placeholders intact, union in sync", () => {
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(enKeys, zhKeys, "zh and en must carry the exact same key set");
  assert.equal(zhKeys.length, 156, "documented locale key count");
  for (const key of zhKeys) {
    assert.equal(typeof (zh as unknown as Record<string, unknown>)[key], "string", "zh." + key);
    assert.equal(typeof (en as unknown as Record<string, unknown>)[key], "string", "en." + key);
  }
  for (const key of NEW_LOCALE_KEYS) {
    assert.ok(key in zh, "zh missing M4 key " + key);
    assert.ok(key in en, "en missing M4 key " + key);
    assert.ok(((zh as unknown as Record<string, string>)[key] ?? "").trim().length > 0, "zh." + key + " must be non-empty");
    assert.ok(((en as unknown as Record<string, string>)[key] ?? "").trim().length > 0, "en." + key + " must be non-empty");
  }
  // Placeholder contracts used by replace() at render time.
  for (const copy of [zh, en]) {
    assert.ok(copy.batchCount.includes("{n}"), "batchCount needs {n}");
    assert.ok(copy.confirmCancelBatch.includes("{n}"), "confirmCancelBatch needs {n}");
    assert.ok(copy.confirmPurge.includes("{n}"), "confirmPurge needs {n}");
    for (const placeholder of ["{start}", "{end}", "{count}", "{gap}"]) {
      assert.ok(copy.spreadWindowHint.includes(placeholder), "spreadWindowHint needs " + placeholder);
    }
  }
  // The LocaleNamespaceMap union in src/client/index.ts stays in sync with the new keys.
  const indexSource = readFileSync(fileURLToPath(new URL("../../src/client/index.ts", import.meta.url)), "utf8");
  for (const key of NEW_LOCALE_KEYS) {
    assert.ok(indexSource.includes('"' + key + '"'), "LocaleNamespaceMap must include " + key);
  }
  assert.ok(indexSource.includes("interface LocaleNamespaceMap"));
});
