/**
 * Agent-scoped proactive alarm tool. Registered on every root agent's scoped
 * context (re-registration happens for resumed agents via agent/created).
 *
 * ONE tool, `proactive`, with an `op` discriminator:
 *
 *   op=set      create one alarm, or a spread batch of one-shot alarms
 *   op=list     view alarms (this session by default; all=true groups every session;
 *               batch_id filters one spread batch); failed alarms stay listed
 *               with their last_error until cancelled
 *   op=cancel   remove one alarm by id (any owner) or an entire uncleared batch
 *               by batch_id
 *   op=reclaim  nothing to do this wake turn: end it and let the host reclaim
 *               the exchange (only valid inside an active wake)
 *
 * The stores it touches are host-level (the plugin singleton), so it works
 * identically in cold-wake turns and in ordinary user turns. Panel editing of
 * settings and of existing alarms lives only in the web panel; the model tool
 * surface is deliberately kept narrow (high-frequency knobs only) so its
 * serialized schema stays small.
 */

import type { Context } from "@deepseek-ai/cordis";
import { defineTool, type ParameterSchemaSpec, type ToolCallView, type ToolDefinition, type ToolRunContext, type ValueSchemaSpec } from "@deepseek-ai/dsh-tools";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { JsonValue } from "@deepseek-ai/dsh-util-values";
import type { Agent } from "@deepseek-ai/dsh-agent";
import {
  MAX_NOTE_LENGTH,
  MAX_NO_REPLY_REASON_LENGTH,
  formatLocalClock,
  instantEpoch,
  internalError,
  isToolError,
  toToolAlarmView,
  type Alarm,
  type ToolAlarmView,
  type ToolError
} from "./domain.js";
import type { ProactiveConfig } from "./config.js";
import { childrenOfHandle } from "./schedule-file.js";
import { liveEventsOf, type LiveSessionLike } from "./workspace.js";
import type { ProactiveStore } from "./store.js";
import type { ProactiveScheduler } from "./scheduler.js";
import type { WakeDriver } from "./wake.js";
import { buildAlarm, buildSpreadAlarms, validateCreateArgs, validateSpreadCreateArgs } from "./alarm-factory.js";
import { effectiveTimeZone, wireTimeZones } from "./zone.js";

export interface ToolServices {
  store: ProactiveStore;
  config: ProactiveConfig;
  driver: WakeDriver;
  scheduler: ProactiveScheduler;
  now: () => number;
  /**
   * Create-side workspace argument wiring (target_workspace_path / default ->
   * canonical target_workspace_id). Absent on hosts without a workspace
   * registry; workspace-targeted creates then fail closed. Retained on the
   * service surface even though the narrowed model tool no longer exposes
   * workspace-target arguments.
   */
  resolveWorkspace?: (args: Record<string, unknown>, sessionCwd: string | undefined) => Promise<Record<string, unknown> | ToolError>;
  /**
   * The live event log of any session by id (client-zone default chain). Absent
   * on hosts without the sessions service; timezone wiring then falls back to
   * the host zone.
   */
  sessionEvents?: (sessionId: string) => readonly unknown[] | undefined;
  /** Host logger; absent in unit tests. */
  log?: (level: "info" | "warn" | "error", message: string) => void;
  /**
   * Immediate schedule-file sync (late-bound: the sync loop is constructed
   * after the tools so the registration order never matters).
   */
  syncNow?: () => Promise<unknown>;
  /** Uniform(0,1) random source for spread sampling; default Math.random. */
  random?: () => number;
}

const ERROR_SCHEMA: ValueSchemaSpec = {
  type: "object",
  additionalProperties: false,
  properties: {
    code: { type: "string", required: true },
    message: { type: "string", required: true }
  }
};

/** Compact model-facing alarm row (embedded in the alarm / list output branches). */
const TOOL_ALARM_VIEW_SCHEMA: ValueSchemaSpec = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string", required: true },
    session_id: { type: "string", required: true },
    state: { type: "string", required: true, enum: ["scheduled", "overdue", "in-flight", "failed", "paused", "completed", "cancelled"] },
    type: { type: "string", required: true, enum: ["once", "every", "cron", "file"] },
    next_due_local: { type: "string", required: true },
    countdown_seconds: { type: "integer", required: true },
    prompt: { type: "string", required: true },
    note: { type: "string" },
    batch_id: { type: "string" },
    every_seconds: { type: "integer" },
    cron: { type: "string" },
    schedule_file: { type: "string" },
    last_error: { type: "string" },
    last_error_at: { type: "string" }
  }
};

const ALARM_RESULT_SCHEMA: ValueSchemaSpec = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string", required: true, const: "alarm" },
    alarm: { ...TOOL_ALARM_VIEW_SCHEMA, required: true }
  }
};

const SPREAD_RESULT_SCHEMA: ValueSchemaSpec = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string", required: true, const: "spread" },
    batch_id: { type: "string", required: true },
    count: { type: "integer", required: true },
    window_start_local: { type: "string", required: true },
    window_end_local: { type: "string", required: true },
    window_seconds: { type: "integer", required: true },
    reveal_times: { type: "boolean", required: true },
    times: { type: "array", items: { type: "string" } }
  }
};

const LIST_RESULT_SCHEMA: ValueSchemaSpec = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string", required: true, const: "list" },
    scope: { type: "string", required: true, enum: ["session", "all", "batch"] },
    session_id: { type: "string", required: true },
    now_local: { type: "string", required: true },
    alarms: { type: "array", required: true, items: TOOL_ALARM_VIEW_SCHEMA },
    other_sessions_count: { type: "integer", required: true },
    other_sessions: { type: "array", items: TOOL_ALARM_VIEW_SCHEMA },
    batch_id: { type: "string" }
  }
};

const CANCEL_RESULT_SCHEMA: ValueSchemaSpec = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string", required: true, const: "cancel" },
    cancelled_ids: { type: "array", required: true, items: { type: "string" } },
    cancelled_count: { type: "integer", required: true },
    batch_id: { type: "string" },
    removed_children: { type: "integer" }
  }
};

const RECLAIM_RESULT_SCHEMA: ValueSchemaSpec = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: { type: "string", required: true, const: "reclaim" },
    accepted: { type: "boolean", required: true, const: true },
    silent: { type: "boolean", required: true, const: true }
  }
};

function renderValue(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: "text" as const, text: JSON.stringify(value) }] as ContentBlock[];
}

function presentCard(title: string, rawInput: string): ToolCallView {
  return { card: "generic" as const, title, kind: "other", rawInput };
}

/** The tool's output schema is validated at runtime; this helper types the raw shape for TS. */
function asJson(value: unknown): JsonValue {
  return value as JsonValue;
}

/**
 * The executor's session events (live in-memory store), or undefined when the
 * host didn't expose one — callers then fall back to the host zone. Reads the
 * log through the cross-version compat (`.events` ≤0.1.1, `snapshotEvents()`
 * ≥0.1.2) so timezone derivation survives host upgrades.
 */
function sessionEventsOf(agent: Agent): readonly unknown[] | undefined {
  const sessions = agent.ctx.get("sessions", false) as { get?: (id: string) => LiveSessionLike | undefined } | undefined;
  const session = sessions?.get?.(agent.session.id);
  return session === undefined ? undefined : liveEventsOf(session);
}

/**
 * The single tool's parameter schema: a compact superset of all four ops.
 * Low-frequency knobs (target_mode/source/workspace/preset/provider/model,
 * schedule_file, compaction, time_zone) are deliberately absent — those remain
 * panel-only. This block is the schema character-budget critical path.
 */
const PROACTIVE_PARAMETERS: ParameterSchemaSpec = {
  op: { type: "string", required: true, enum: ["set", "list", "cancel", "reclaim"], description: "Operation: set=create alarm(s), list=view, cancel=remove, reclaim=end the active wake silently." },
  prompt: { type: "string", description: "set: what the wake turn should do. Optional — omitted uses the host default wake prompt." },
  note: { type: "string", description: "set: one-line memo (" + MAX_NOTE_LENGTH + " chars max), shown as its own Note line in the wake framing and preferred by list." },
  at: {
    oneOf: [
      { type: "string", description: "Strict RFC 3339 with explicit zone, e.g. 2026-09-01T09:30:00+08:00." },
      { type: "object", additionalProperties: false, properties: { date: { type: "string", required: true, description: "YYYY-MM-DD" }, time: { type: "string", required: true, description: "HH:mm:ss" }, time_zone: { type: "string", required: true, description: "IANA Area/Location" } } }
    ],
    description: "set: exact absolute time."
  },
  after_seconds: { type: "integer", description: "set: positive delay in seconds from now." },
  every_seconds: { type: "integer", description: "set: fixed repeat interval, at least 300 seconds." },
  cron: { type: "string", description: "set: five-field numeric cron (minute hour day-of-month month day-of-week), e.g. '0 9 * * 1-5'." },
  spread: {
    type: "object",
    additionalProperties: false,
    description: "set: scatter count one-shot wakes randomly inside [start_in_seconds, end_in_seconds], pairwise >= min_gap_seconds apart, sharing one batch_id. Use instead of at/after_seconds/every_seconds/cron.",
    properties: {
      start_in_seconds: { type: "integer", required: true, description: "Window start, seconds from now (>= 1)." },
      end_in_seconds: { type: "integer", required: true, description: "Window end, seconds from now." },
      count: { type: "integer", required: true, description: "How many wakes, 1..8." },
      min_gap_seconds: { type: "integer", description: "Minimum gap between wakes in seconds (default 300, 1..86400)." }
    }
  },
  reveal_times: { type: "boolean", description: "set + spread: true returns each scheduled local time; default false returns only count, window and batch_id." },
  jitter_seconds: { type: "integer", description: "set: per-occurrence random delay 0..86400 seconds (0 = exact). Not allowed with spread." },
  min_idle_seconds: { type: "integer", description: "set: resume targets only — wait until the destination session has been idle this many seconds (0..86400, 0 = off)." },
  respect_quiet_hours: { type: "boolean", description: "set: false (default) = user-requested, exempt from quiet hours and the daily budget; true = model-initiated, in-window occurrences are skipped and the daily budget applies." },
  target_session_id: { type: "string", description: "set: destination/source session id (default: this session)." },
  batch_id: { type: "string", description: "list: filter to one batch; cancel: remove every uncleared alarm in the batch." },
  all: { type: "boolean", description: "list: true lists every session's alarms grouped into this session and other sessions; default false lists this session's plus other_sessions_count." },
  id: { type: "string", description: "cancel: exact alarm id (clearing a failed alarm is allowed)." },
  reason: { type: "string", description: "reclaim: short internal reason, at most " + MAX_NO_REPLY_REASON_LENGTH + " chars." }
};

const PROACTIVE_DESCRIPTION =
  "Manage host-level proactive wake-up alarms. op=set: create alarm(s) for this session — supply exactly one trigger: at, after_seconds, every_seconds (>=300), cron, or spread {start_in_seconds,end_in_seconds,count,min_gap_seconds} (1..8 one-shot wakes scattered in the window under one batch_id; times hidden unless reveal_times=true). prompt is optional (host default when omitted); note is a one-line memo. respect_quiet_hours=false (default) = user-requested, exempt from quiet hours and budget; true = model-initiated. op=list: local time + countdown per alarm, default this session (all=true groups this/other sessions; batch_id filters a batch); failed alarms stay listed with last_error until cancelled. op=cancel: by id or batch_id. op=reclaim: only in an active wake, ends it silently with no chat text.";

/** The create-dialect keys `op=set` forwards (op/list/cancel/reclaim-only keys never enter). */
const SET_ARG_KEYS: readonly string[] = [
  "prompt", "note", "at", "after_seconds", "every_seconds", "cron", "spread",
  "jitter_seconds", "min_idle_seconds", "respect_quiet_hours", "target_session_id"
];

/** Statuses a list row may carry (`completed`/`cancelled` are history, never listed). */
const VISIBLE_STATUSES: ReadonlySet<string> = new Set(["scheduled", "in-flight", "paused", "failed"]);

function isVisibleAlarm(alarm: Alarm): boolean {
  return alarm.declared === undefined && VISIBLE_STATUSES.has(alarm.status);
}

/**
 * list ordering: live alarms first in due-time order, then failed alarms
 * (newest failure first, missing lastErrorAt last); ties broken by id.
 */
function compareAlarms(left: Alarm, right: Alarm): number {
  const leftFailed = left.status === "failed";
  const rightFailed = right.status === "failed";
  if (leftFailed !== rightFailed) return leftFailed ? 1 : -1;
  if (leftFailed) {
    const l = left.lastErrorAt ?? "";
    const r = right.lastErrorAt ?? "";
    if (l !== r) return l < r ? 1 : -1;
  } else {
    const l = instantEpoch(left.nextDueAt);
    const r = instantEpoch(right.nextDueAt);
    if (l !== r) return l - r;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function listViews(alarms: readonly Alarm[], now: number): ToolAlarmView[] {
  return [...alarms].sort(compareAlarms).map((alarm) => toToolAlarmView(alarm, now));
}

const CORRUPT_STORE_MESSAGE = "The alarm store is corrupt; fix or remove alarms.json.";

/** Execute one `proactive` call; returns the canonical value declared by the output schema. */
async function executeProactive(agent: Agent, services: ToolServices, raw: Record<string, unknown>, exec: ToolRunContext): Promise<JsonValue> {
  const op = typeof raw["op"] === "string" ? raw["op"] : "";

  if (op === "set") {
    const picked: Record<string, unknown> = {};
    for (const key of SET_ARG_KEYS) {
      if (raw[key] !== undefined) picked[key] = raw[key];
    }
    // Resolve the caller's zone (explicit wins, else the session's browser
    // zone, else the host zone) before validation sees the slots.
    const wired = wireTimeZones(picked, sessionEventsOf(agent));
    const nowStart = services.now();
    const defaultPrompt = services.config.defaultPrompt;

    if (wired["spread"] !== undefined) {
      const spec = validateSpreadCreateArgs(wired, agent.session.id, { defaultPrompt });
      if (isToolError(spec)) return spec;
      if (services.store.corrupt) return { code: "corrupt_store", message: CORRUPT_STORE_MESSAGE } satisfies ToolError;
      const built = buildSpreadAlarms(agent.session.id, spec, nowStart, services.random ?? Math.random);
      if (isToolError(built)) return built;
      try {
        // Exclusive store transaction: add + persist under the commit lock; the
        // store rolls the whole batch back if the durable write fails, so no
        // manual removeAlarms here (and no uncommitted rows can be persisted
        // by a concurrent writer).
        await services.store.commitAddAlarms(built.alarms);
      } catch {
        return { code: "persistence_uncertain", message: "The alarms were not durably stored; please retry." } satisfies ToolError;
      }
      services.scheduler.requestDrive();
      const zone = typeof wired["time_zone"] === "string" && wired["time_zone"] !== ""
        ? wired["time_zone"]
        : effectiveTimeZone(undefined, sessionEventsOf(agent));
      const revealTimes = raw["reveal_times"] === true;
      const receipt = {
        kind: "spread",
        batch_id: built.batchId,
        count: built.alarms.length,
        window_start_local: formatLocalClock(nowStart + spec.spread.startInSeconds * 1000, zone),
        window_end_local: formatLocalClock(nowStart + spec.spread.endInSeconds * 1000, zone),
        window_seconds: spec.spread.endInSeconds - spec.spread.startInSeconds,
        reveal_times: revealTimes
      };
      // Default (reveal_times=false) must not leak any concrete instant: the
      // `times` key is absent, not empty.
      if (!revealTimes) return asJson(receipt);
      return asJson({
        ...receipt,
        times: built.alarms.map((alarm) => formatLocalClock(instantEpoch(alarm.nextDueAt), zone))
      });
    }

    const shape = validateCreateArgs(wired, agent.session.id, { defaultPrompt });
    if (isToolError(shape)) return shape;
    if (services.store.corrupt) return { code: "corrupt_store", message: CORRUPT_STORE_MESSAGE } satisfies ToolError;
    const built = buildAlarm(agent.session.id, shape, nowStart);
    if (isToolError(built)) return built;
    try {
      // Exclusive store transaction: add + persist under the commit lock;
      // rolled back automatically on write failure.
      await services.store.commitAddAlarms([built.alarm]);
    } catch {
      return { code: "persistence_uncertain", message: "The alarm was not durably stored; please retry." } satisfies ToolError;
    }
    services.scheduler.requestDrive();
    return asJson({ kind: "alarm", alarm: toToolAlarmView(built.alarm, services.now()) });
  }

  if (op === "list") {
    const now = services.now();
    const zone = effectiveTimeZone(raw["time_zone"], sessionEventsOf(agent));
    const all = services.store.listAlarms().filter(isVisibleAlarm);
    if (raw["batch_id"] !== undefined) {
      const batchId = typeof raw["batch_id"] === "string" ? raw["batch_id"] : "";
      return asJson({
        kind: "list",
        scope: "batch",
        session_id: agent.session.id,
        now_local: formatLocalClock(now, zone),
        alarms: listViews(all.filter((alarm) => alarm.batchId === batchId), now),
        other_sessions_count: 0,
        batch_id: batchId
      });
    }
    const own = listViews(all.filter((alarm) => alarm.ownerSessionId === agent.session.id), now);
    const others = all.filter((alarm) => alarm.ownerSessionId !== agent.session.id);
    if (raw["all"] === true) {
      return asJson({
        kind: "list",
        scope: "all",
        session_id: agent.session.id,
        now_local: formatLocalClock(now, zone),
        alarms: own,
        other_sessions_count: others.length,
        other_sessions: listViews(others, now)
      });
    }
    return asJson({
      kind: "list",
      scope: "session",
      session_id: agent.session.id,
      now_local: formatLocalClock(now, zone),
      alarms: own,
      other_sessions_count: others.length
    });
  }

  if (op === "cancel") {
    const hasId = raw["id"] !== undefined;
    const hasBatch = raw["batch_id"] !== undefined;
    if (hasId === hasBatch) {
      return { code: "invalid_trigger", message: "cancel requires exactly one of id or batch_id." } satisfies ToolError;
    }
    if (hasId) {
      const id = typeof raw["id"] === "string" ? raw["id"] : "";
      if (id.length === 0) return { code: "invalid_trigger", message: "id must be a non-empty string." } satisfies ToolError;
      const alarm = services.store.getAlarm(id);
      if (alarm === undefined || alarm.status === "completed" || alarm.status === "cancelled") {
        return { code: "not_found", message: "No active alarm with id " + id + "." } satisfies ToolError;
      }
      if (alarm.declared !== undefined) {
        return { code: "invalid_action", message: "Alarm " + id + " is declared by schedule file " + alarm.declared.file + " (entry \"" + alarm.declared.entry + "\"); edit or remove the entry in that file instead — a cancellation would be undone by the next sync." } satisfies ToolError;
      }
      // Cancelling a file handle cancels the subscription: every child alarm
      // goes with it. One exclusive store transaction removes the whole set
      // and persists it; the store restores the snapshot on write failure.
      const children = alarm.type === "file" ? childrenOfHandle(services.store.listAlarms(), alarm.id) : [];
      const cancelIds = [id, ...children.map((child) => child.id)];
      let removed: readonly Alarm[];
      try {
        removed = await services.store.commitRemoveAlarms(cancelIds);
      } catch {
        return { code: "persistence_uncertain", message: "The cancellation was not durably stored; please retry." } satisfies ToolError;
      }
      services.scheduler.requestDrive();
      return asJson({
        kind: "cancel",
        cancelled_ids: removed.map((record) => record.id),
        cancelled_count: removed.length,
        ...(children.length > 0 ? { removed_children: children.length } : {})
      });
    }
    const batchId = typeof raw["batch_id"] === "string" ? raw["batch_id"] : "";
    if (batchId.length === 0) return { code: "invalid_trigger", message: "batch_id must be a non-empty string." } satisfies ToolError;
    const matches = services.store.listAlarms().filter((alarm) =>
      alarm.batchId === batchId && alarm.declared === undefined && alarm.status !== "completed" && alarm.status !== "cancelled");
    if (matches.length === 0) {
      return { code: "not_found", message: "No uncleared alarm in batch " + batchId + "." } satisfies ToolError;
    }
    const ids = matches.map((alarm) => alarm.id);
    let removed: readonly Alarm[];
    try {
      // Exclusive store transaction: remove every uncleared alarm in the batch
      // and persist as one commit; rolled back automatically on failure.
      removed = await services.store.commitRemoveAlarms(ids);
    } catch {
      return { code: "persistence_uncertain", message: "The cancellation was not durably stored; please retry." } satisfies ToolError;
    }
    services.scheduler.requestDrive();
    return asJson({ kind: "cancel", batch_id: batchId, cancelled_ids: removed.map((record) => record.id), cancelled_count: removed.length });
  }

  if (op === "reclaim") {
    // Only meaningful inside an active wake: the reclaim/compact path is a
    // wake-turn concept. Outside a wake, surface a closed error so the model
    // can end with no text, or use a no-reply tool if one is available — no
    // hard coupling to any other plugin.
    if (!services.driver.isActiveWake(agent.session.id)) {
      return { code: "invalid_action", message: "proactive({ op: \"reclaim\" }) is only available during an active dsh-proactive wake. To stay silent in an ordinary turn, produce no chat text, or use a no-reply tool if one is available." } satisfies ToolError;
    }
    const reason = typeof raw["reason"] === "string" ? raw["reason"] : "";
    if (reason.length > MAX_NO_REPLY_REASON_LENGTH) {
      return { code: "invalid_trigger", message: "reason must be at most " + MAX_NO_REPLY_REASON_LENGTH + " characters." } satisfies ToolError;
    }
    exec.concludeTurn();
    return asJson({ kind: "reclaim", accepted: true, silent: true });
  }

  return { code: "invalid_action", message: "op must be one of set, list, cancel, reclaim." } satisfies ToolError;
}

/** Build the single `proactive` tool definition bound to one agent + its host services. */
export function proactiveToolDefinitions(agent: Agent, services: ToolServices): ToolDefinition[] {
  return [
    defineTool({
      name: "proactive",
      description: PROACTIVE_DESCRIPTION,
      parameters: PROACTIVE_PARAMETERS,
      output: {
        schema: { oneOf: [ERROR_SCHEMA, ALARM_RESULT_SCHEMA, SPREAD_RESULT_SCHEMA, LIST_RESULT_SCHEMA, CANCEL_RESULT_SCHEMA, RECLAIM_RESULT_SCHEMA] },
        render: renderValue
      },
      async execute(args, exec) {
        if (exec.agent !== agent) return internalError();
        return executeProactive(agent, services, args as Record<string, unknown>, exec);
      },
      presentCall: (callArgs) => {
        const typed = callArgs as Record<string, unknown>;
        const op = typeof typed["op"] === "string" ? typed["op"] : "";
        const pick = (key: string): string => (typeof typed[key] === "string" ? typed[key] as string : "");
        const detail = op === "reclaim"
          ? pick("reason")
          : op === "cancel"
            ? (pick("id") || pick("batch_id"))
            : (pick("prompt") || pick("note"));
        return presentCard("Proactive " + op, detail);
      }
    })
  ];
}

/**
 * Register the single `proactive` tool on an agent's scoped context; returns a
 * disposable. The definitions themselves live in {@link proactiveToolDefinitions}
 * so they can be unit-tested without a cordis context.
 */
export function registerProactiveTools(agentCtx: Context, agent: Agent, services: ToolServices): { disposer: () => void } {
  return {
    disposer: agentCtx.effect(() => {
      const definitions = proactiveToolDefinitions(agent, services);
      const disposers = definitions.map((definition) => agentCtx.tools.register(definition));
      return () => {
        for (const disposer of disposers) disposer();
      };
    }, "dsh-proactive:tools")
  };
}

export type { Alarm };
