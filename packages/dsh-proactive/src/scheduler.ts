/**
 * Host-level alarm scheduler for dsh-proactive.
 *
 * One serialized drive loop owns all firing decisions:
 *   - due detection (nextDueAt <= now), boot overdue policy, quiet-hours
 *     gating (respect=true occurrences inside the window are DROPPED: once
 *     alarms complete, repeating alarms fast-forward to the first anchor
 *     outside the window), hourly wake cap, and daily budget gating for
 *     alarms that respect quiet hours;
 *   - one alarm at a time through the WakeDriver, then advances its state
 *     from the analyzed outcome: once -> completed, every/cron -> next due;
 *   - bounded retries for busy/failed fires, coalesced re-arming.
 *
 * The loop never busy-waits: every pass ends by arming a single timer at the
 * nearest due alarm (split across the 24.8-day setTimeout ceiling) or by
 * scheduling an explicit deferral for busy/deferred outcomes.
 *
 * v2 (260907-proactive-alarm-v2): the alarm/heartbeat wake_reason split is
 * gone; `respectQuietHours` is a per-alarm switch. true = occurrences inside
 * quiet hours are skipped (no late re-delivery) and gated by the daily
 * budget; false = user-requested, quiet hours and budget exempt. Formal
 * gating order: quiet(+respect) -> hourly cap -> budget (+respect) -> fire.
 * every/cron jitter is pre-drawn into nextDueAt so this loop never waits.
 */

import type { Alarm, RunDecision } from "./domain.js";
import type { ProactiveConfig } from "./config.js";
import { firesAlarm, instantEpoch, isRecord, nextDriftingOccurrence, sliceCodePoints, MAX_LAST_ERROR_LENGTH } from "./domain.js";
import { nextCronOccurrence } from "./cron.js";
import { isInQuietHours } from "./config.js";
import type { ProactiveStore } from "./store.js";

const MAX_TIMEOUT_MS = 2_147_483_647;
const BUSY_RETRY_MS = 30_000;
const QUIET_DEFER_MS = 5 * 60_000;
/** Bound for the quiet-window fast-forward walk (pure math per iteration). */
const QUIET_SKIP_MAX_ITERATIONS = 4096;

/** Wake-driver outcomes the scheduler translates into alarm transitions. */
export type WakeOutcome = "ok" | "busy" | "failed" | "skipped" | "defer";
export type FireResult = "completed" | "advanced" | "skipped" | "deferred" | "retry" | "failed";
/** Outcome of one atomic in-flight claim attempt (claimInflight). */
export type ClaimResult =
  | { kind: "claimed"; alarm: Alarm }
  | { kind: "stale" }
  | { kind: "io_error"; error: string };

export interface SchedulerDeps {
  store: ProactiveStore;
  config: ProactiveConfig;
  /**
   * Runs one alarm through the agent world; returns ok + analysis + the session the wake actually ran in (fork/new children differ from the owner).
   * "skipped" = no eligible destination (nothing was woken): the reason rides along for the run record.
   * "failed" carries the driver's error text so the run record states WHY the wake failed (observability: the cordis warn log is not persisted anywhere).
   */
  runWake: (alarm: Alarm) => Promise<{ outcome: WakeOutcome; sessionId?: string; skipReason?: string; deferUntilMs?: number; error?: string; permanent?: boolean; analysis?: { decision: RunDecision; budgetDelta: number; note?: string; reasoningSummary?: string; replySummary?: string; noReplyReason?: string } }>;
  now?: () => number;
  /** Uniform(0,1) source for jittered repeats; defaults to Math.random. */
  random?: () => number;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

export class ProactiveScheduler {
  private readonly deps: SchedulerDeps;
  private readonly config: ProactiveConfig;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private driveChain: Promise<void> = Promise.resolve();
  /** True while a drive pass is executing on the chain. */
  private driveRunning = false;
  /** A requestDrive() arrived while a pass was running: run one more pass after it settles. */
  private drivePending = false;
  private stopped = false;
  /** Boot recovery of in-flight residues happens once, inside the first drive pass. */
  private bootRecovered = false;
  /**
   * Per-alarm in-memory backoff after a claim write hit an IO error (disk
   * full, read-only FS, ...): the alarm keeps its committed record but is not
   * re-claimed before this epoch. Never persisted (the disk IS what failed)
   * and keyed by alarm id so other alarms keep firing normally.
   */
  private claimBackoffUntil = new Map<string, number>();
  private retries = new Map<string, number>();
  private recentFires: number[] = [];

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
    this.config = deps.config;
  }

  start(): void {
    this.stopped = false;
    this.requestDrive();
  }

  stop(): void {
    this.stopped = true;
    this.drivePending = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Coalesced tick. A pass is single-flight, but a request that arrives WHILE
   * a pass is running (a wake callback adding an alarm, a timer firing, a
   * tool writing one) is never dropped: it is remembered and the loop runs
   * one more pass as soon as the current one settles. Dropping it stranded
   * alarms whose due instant passed while the previous wake was running.
   */
  requestDrive(): void {
    if (this.stopped) return;
    if (this.driveRunning) {
      this.drivePending = true;
      return;
    }
    this.driveRunning = true;
    this.driveChain = this.driveChain
      .then(async () => {
        try {
          do {
            this.drivePending = false;
            try {
              await this.drive();
            } catch (error) {
              // A drive pass must never take the chain down (unhandled
              // rejection): a transient store failure is logged and the
              // next pass re-runs.
              const message = error instanceof Error ? error.message : String(error);
              this.deps.log("error", "drive pass failed: " + message);
            }
          } while (this.drivePending && !this.stopped);
        } finally {
          this.driveRunning = false;
        }
        // A request arriving in the final window (after the loop check, before
        // driveRunning flipped) would still be pending: honor it now.
        if (this.drivePending && !this.stopped) {
          this.drivePending = false;
          this.requestDrive();
        }
      });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * Boot recovery: anything left in-flight resumes as overdue. Runs inside
   * the first drive pass under the store's exclusive commit lock; a failed
   * write is logged and retried by the next drive pass (nothing was committed).
   * Returns whether the pass succeeded (true also when nothing needed recovery).
   */
  private async recoverInFlight(): Promise<boolean> {
    const nowIso = new Date(this.now()).toISOString();
    const recovered: Alarm[] = [];
    for (const alarm of this.deps.store.listAlarms()) {
      if (alarm.status !== "in-flight") continue;
      recovered.push({ ...alarm, status: "scheduled", nextDueAt: nowIso, updatedAt: nowIso });
    }
    if (recovered.length === 0) return true;
    try {
      await this.deps.store.transactAlarms(() => {
        for (const alarm of recovered) this.deps.store.replaceAlarm(alarm);
      });
      for (const alarm of recovered) this.deps.log("info", "recovered in-flight alarm " + alarm.id);
      return true;
    } catch (error) {
      this.deps.log("error", "recovering in-flight alarms failed to persist: " + (error instanceof Error ? error.message : String(error)));
      return false;
    }
  }

  /**
   * Effective due instant of one alarm: its stored nextDueAt, pushed to the
   * claim-backoff floor while an IO-error backoff is armed for it. Both the
   * due scan and arm() read this one number, so a backed-off alarm is simply
   * "not due yet" until the retry instant.
   */
  private effectiveDue(alarm: Alarm): number {
    const due = instantEpoch(alarm.nextDueAt);
    const backoff = this.claimBackoffUntil.get(alarm.id);
    if (backoff === undefined) return due;
    return Math.max(due, backoff);
  }

  private dueAlarms(now: number): Alarm[] {
    return this.deps.store
      .listAlarms()
      // "file" alarms are subscription handles: they never fire, and their
      // nextDueAt is a derived display value (the earliest child wake).
      .filter((alarm) => alarm.status === "scheduled" && firesAlarm(alarm.type) && this.effectiveDue(alarm) <= now)
      .sort((left, right) => this.effectiveDue(left) - this.effectiveDue(right));
  }

  private hourlyCapHit(now: number): boolean {
    const windowStart = now - 3600_000;
    this.recentFires = this.recentFires.filter((t) => t > windowStart);
    return this.recentFires.length >= this.config.maxWakeupsPerHour;
  }

  private async drive(): Promise<void> {
    if (this.stopped) return;
    if (!this.bootRecovered) {
      // Only mark the one-shot boot recovery done once it committed; a
      // transient write failure is retried by the next pass.
      if (await this.recoverInFlight()) this.bootRecovered = true;
    }
    const now = this.now();
    let due = this.dueAlarms(now);

    // Boot overdue policy applies only to alarms that were already past due
    // when the first pass ran; distinguish by a scheduler-lifetime flag.
    if (!this.bootHandled) {
      this.bootHandled = true;
      if (this.config.bootOverduePolicy !== "fire") {
        for (const alarm of due) {
          if (this.stopped) break;
          await this.applyBootOverdue(alarm, now);
        }
        // The policy pass may have advanced or cancelled alarms: re-derive.
        due = this.dueAlarms(this.now());
      }
    }

    for (const alarm of due) {
      if (this.stopped) break;
      // Freshness check: skip entries a previous pass already moved.
      const current = this.deps.store.getAlarm(alarm.id);
      if (current === undefined || current.status !== "scheduled") {
        // The record vanished or left the scheduled set: drop any stale
        // claim backoff for it.
        this.claimBackoffUntil.delete(alarm.id);
        continue;
      }
      try {
        const result = await this.fireOne(current, this.now());
        // Re-read the store first: fireOne persists the failure echo on the
        // record, and deferring a stale copy would overwrite it.
        if (result === "retry") await this.deferRetry(this.deps.store.getAlarm(current.id) ?? current, BUSY_RETRY_MS);
      } catch (error) {
        // One bad alarm (corrupt trigger, storage failure, ...) must never
        // take down the whole drive loop: record it failed and move on.
        const message = error instanceof Error ? error.message : String(error);
        this.deps.log("error", "alarm " + current.id + " failed in drive: " + message);
        await this.recordRun(current, "failed", 0, "exception in drive: " + message).catch(() => undefined);
        this.retries.delete(current.id);
        await this.terminate(this.stampFailure(current, message), "failed", "exception in drive");
      }
    }

    if (this.stopped) return;
    this.arm();
  }

  private bootHandled = false;

  private async applyBootOverdue(alarm: Alarm, now: number): Promise<FireResult> {
    const policy = this.config.bootOverduePolicy;
    // Called only for non-"fire" policies: "notify-only" records a skip;
    // "drop" cancels/clears without a run.
    if (policy === "notify-only") {
      await this.recordSkip(alarm, "boot overdue: notify-only policy");
      await this.advancePast(alarm, now, "skipped");
      return "skipped";
    }
    await this.recordSkip(alarm, "boot overdue: drop policy");
    if (alarm.type !== "once") await this.advancePast(alarm, now, "skipped");
    else await this.terminate(alarm, "cancelled", "boot overdue: drop policy");
    return "skipped";
  }

  /** Gate + run one due alarm; returns the transition the loop should apply. */
  private async fireOne(alarm: Alarm, now: number): Promise<FireResult> {
    const quiet = isInQuietHours(now, this.config);
    if (quiet && alarm.respectQuietHours) {
      return await this.skipPastQuiet(alarm, now);
    }
    if (this.hourlyCapHit(now)) {
      await this.deflect(alarm, QUIET_DEFER_MS);
      return "skipped";
    }
    if (alarm.respectQuietHours) {
      const used = this.deps.store.budgetFor(new Date(now).toISOString().slice(0, 10));
      if (used >= this.config.maxDeliveriesPerDay) {
        await this.recordSkip(alarm, "daily budget exhausted (" + used + "/" + this.config.maxDeliveriesPerDay + ")");
        await this.advancePast(alarm, now, "skipped");
        return "skipped";
      }
    }
    // Crash-window semantics (plan 4.7): persist in-flight BEFORE the wake
    // runs. A restart then finds the alarm in-flight and recovers it as due
    // instead of leaving it scheduled-and-due (which would fire it again).
    // The claim is ONE atomic transaction against the latest committed
    // record: an alarm that vanished, was cancelled/edited or is no longer
    // due by commit time is never woken (a rolled-back batch can never be
    // delivered as a ghost wake).
    const claim = await this.claimInflight(alarm, now);
    if (claim.kind === "io_error") {
      // The write failed (disk full, read-only FS, ...): nothing was committed
      // and the wake must NOT run. Back THIS alarm off in memory only (no
      // store write — the disk is what is failing) so neither arm() nor the
      // due scan re-attempts it every tick; other alarms are unaffected.
      this.claimBackoffUntil.set(alarm.id, this.now() + BUSY_RETRY_MS);
      return "skipped";
    }
    // Claimed or stale: the backoff entry (if any) has served its purpose.
    this.claimBackoffUntil.delete(alarm.id);
    if (claim.kind === "stale") {
      // The committed record vanished, was cancelled/edited or is no longer
      // due at commit time: nothing was written and no wake may run.
      this.retries.delete(alarm.id);
      return "skipped";
    }
    alarm = claim.alarm;
    const start = this.now();
    const result = await this.deps.runWake(alarm);
    const elapsed = this.now() - start;
    if (elapsed >= 1000) this.deps.log("info", "wake " + alarm.id + " took " + elapsed + "ms");

    if (result.outcome === "busy") {
      this.bumpRetry(alarm);
      if (this.retries.get(alarm.id)! >= this.config.maxRetriesPerFire) {
        await this.recordSkip(alarm, "busy after " + this.config.maxRetriesPerFire + " retries");
        await this.advancePast(alarm, now, "skipped");
        this.retries.delete(alarm.id);
        return "skipped";
      }
      return "retry";
    }
    if (result.outcome === "defer") {
      await this.deferWakeTo(alarm, result.deferUntilMs ?? this.now() + 1000);
      return "deferred";
    }
    if (result.outcome === "failed") {
      this.bumpRetry(alarm);
      const attempt = this.retries.get(alarm.id)!;
      const stamped = this.stampFailure(alarm, result.error ?? "wake failed");
      // The driver's error text rides in the note: cordis info/warn never
      // reaches a persisted log, so runs.jsonl is the only durable trace of
      // WHY a wake failed. sessionId goes to its own (last) slot — passing it
      // positionally as the 5th arg once misfiled it into reasoningSummary.
      const reason = result.error !== undefined && result.error !== "" ? ": " + result.error : "";
      await this.recordRun(alarm, "failed", 0, "wake failed (attempt " + attempt + ")" + reason, undefined, undefined, undefined, result.sessionId);
      // Permanent failures (missing target session, unreadable/corrupt parent...)
      // never heal on their own: fail closed immediately instead of spinning.
      if (result.permanent === true) {
        this.retries.delete(alarm.id);
        await this.terminate(stamped, "failed", "permanent wake failure");
        return "failed";
      }
      if (attempt >= this.config.maxRetriesPerFire) {
        this.retries.delete(alarm.id);
        if (alarm.type === "once") {
          await this.terminate(stamped, "failed", "persistent wake failure");
        } else {
          this.deps.log("warn", "alarm " + alarm.id + " hit max retries; advancing to next occurrence");
          await this.advancePast(stamped, now, "failed");
        }
        return "failed";
      }
      // Keep retrying, but persist the failure echo so it survives a restart
      // and stays visible to list/panel while the alarm is still in flight.
      await this.commitReplace({ ...stamped, status: "in-flight" });
      return "retry";
    }
    if (result.outcome === "skipped") {
      // Nothing was woken (no eligible destination): a legitimate no-op, not
      // a failure — record it, advance past this occurrence, never retry
      // (the condition does not change on its own) and never burn the
      // hourly cap or the budget.
      this.retries.delete(alarm.id);
      await this.recordSkip(alarm, result.skipReason ?? "no eligible target session");
      await this.advancePast(alarm, now, "skipped");
      return "skipped";
    }
    // ok — count successful wakes only, so busy/failed retries do not burn
    // the hourly cap window for unrelated alarms.
    this.recentFires.push(this.now());
    this.retries.delete(alarm.id);
    // A successful wake clears any earlier failure echo.
    const cleared = this.stripFailure(alarm);
    const analysis = result.analysis!;
    const actualSessionId = result.sessionId;
    const utcDate = new Date(this.now()).toISOString().slice(0, 10);
    if (analysis.budgetDelta > 0) {
      await this.deps.store.spendBudget(utcDate, analysis.budgetDelta);
    }
    const note = analysis.note;
    await this.recordRun(cleared, analysis.decision, analysis.budgetDelta, note, analysis.reasoningSummary, analysis.replySummary, analysis.noReplyReason, actualSessionId);
    await this.advancePast(cleared, now, analysis.decision);
    return "advanced";
  }

  /**
   * Atomically claim one alarm for this wake: inside a single commit
   * transaction the latest COMMITTED record is re-read by id and must still
   * exist, be `scheduled`, still fire alarms, be unchanged since this pass
   * evaluated it (same nextDueAt + updatedAt) and still be due. Only then is
   * it swapped to `in-flight` and persisted; the wake runs only after that
   * commit resolved. If any check fails the transaction writes nothing
   * (`persistWhen` false) and the result is `stale`; a write failure is
   * reported separately as `io_error` so the caller can back off instead of
   * mistaking a broken disk for a stale record (which would spin the due scan).
   */
  private async claimInflight(alarm: Alarm, now: number): Promise<ClaimResult> {
    let claimed: Alarm | undefined;
    try {
      await this.deps.store.transactAlarms(() => {
        claimed = undefined;
        const current = this.deps.store.getAlarm(alarm.id);
        if (current === undefined) return false;
        if (current.status !== "scheduled" || !firesAlarm(current.type)) return false;
        // The record must be the exact committed version this pass evaluated:
        // a concurrent edit (new nextDueAt/updatedAt) or state change means
        // the stale due scan no longer speaks for it.
        if (current.nextDueAt !== alarm.nextDueAt || current.updatedAt !== alarm.updatedAt) return false;
        if (!(instantEpoch(current.nextDueAt) <= now)) return false;
        const next: Alarm = { ...current, status: "in-flight", updatedAt: new Date(this.now()).toISOString() };
        if (!this.deps.store.replaceAlarm(next)) return false;
        claimed = next;
        return true;
      }, { persistWhen: (written) => written });
    } catch (error) {
      // The write failed: nothing was committed (the record stays scheduled)
      // and the wake must NOT run.
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log("error", "alarm " + alarm.id + " could not be claimed for wake: " + message);
      return { kind: "io_error", error: message };
    }
    return claimed === undefined ? { kind: "stale" } : { kind: "claimed", alarm: claimed };
  }

  /**
   * Persist one alarm transition through the store's exclusive commit lock.
   * On a write failure the store restores its table; the scheduler then logs
   * the failure and still applies the transition in memory — the occurrence
   * already ran and re-firing it on a broken disk would be a wake storm. The
   * next successful commit writes the table again.
   */
  private async commitReplace(updated: Alarm): Promise<void> {
    try {
      await this.deps.store.commitReplaceAlarm(updated);
    } catch (error) {
      this.deps.log("error", "alarm " + updated.id + " state change was not persisted: " + (error instanceof Error ? error.message : String(error)));
      try {
        this.deps.store.replaceAlarm(updated);
      } catch {
        /* another writer currently holds the commit lock; the transition is retried on the next pass */
      }
    }
  }

  private bumpRetry(alarm: Alarm): void {
    this.retries.set(alarm.id, (this.retries.get(alarm.id) ?? 0) + 1);
  }

  /** Stamp a wake failure echo onto the alarm (bounded text + ISO instant). */
  private stampFailure(alarm: Alarm, error: string): Alarm {
    const stamp = new Date(this.now()).toISOString();
    const text = typeof error === "string" && error.length > 0 ? error : "wake failed";
    return { ...alarm, lastError: sliceCodePoints(text, MAX_LAST_ERROR_LENGTH), lastErrorAt: stamp, updatedAt: stamp };
  }

  /** Drop the failure echo (a successful wake supersedes it). */
  private stripFailure(alarm: Alarm): Alarm {
    const copy: Alarm = { ...alarm };
    delete copy.lastError;
    delete copy.lastErrorAt;
    return copy;
  }

  private async recordRun(alarm: Alarm, decision: RunDecision, budgetDelta: number, note?: string, reasoningSummary?: string, replySummary?: string, noReplyReason?: string, sessionIdOverride?: string): Promise<void> {
    const rec = {
      id: "run_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      alarmId: alarm.id,
      // The session the wake actually ran in (a fork/new child for those
      // target modes); for skips/failures without a real wake it is the owner.
      sessionId: sessionIdOverride ?? alarm.ownerSessionId,
      firedAt: new Date().toISOString(),
      decision,
      budgetDelta,
      ...(note !== undefined ? { note } : {}),
      ...(reasoningSummary !== undefined ? { reasoningSummary } : {}),
      ...(replySummary !== undefined ? { replySummary } : {}),
      ...(noReplyReason !== undefined ? { noReplyReason } : {})
    };
    await this.deps.store.appendRun(rec).catch(() => undefined);
  }

  private async recordSkip(alarm: Alarm, reason: string): Promise<void> {
    await this.recordRun(alarm, "skipped", 0, reason);
  }

  /** Once: terminate. every/cron: move to the next occurrence strictly after now. */
  private async advancePast(alarm: Alarm, now: number, _decision: RunDecision): Promise<void> {
    const updated = this.advance(alarm, now);
    await this.commitReplace(updated);
  }

  private advance(alarm: Alarm, now: number): Alarm {
    const stamp = new Date(now).toISOString();
    if (alarm.type === "once") {
      return { ...alarm, status: "completed", lastRunAt: stamp, runCount: alarm.runCount + 1, updatedAt: stamp };
    }
    const trigger = alarm.trigger;
    let nextDueEpoch: number;
    let nextTrigger = trigger;
    if (alarm.type === "every") {
      // Corrupt every data (missing/invalid trigger) must fail closed instead
      // of throwing into the drive loop: mark failed so it leaves the due set.
      if (!isRecord(trigger) || !("everySeconds" in trigger) || typeof trigger["everySeconds"] !== "number" || !Number.isSafeInteger(trigger["everySeconds"])) {
        return { ...alarm, status: "failed", lastError: "corrupt every trigger: everySeconds is missing or invalid", lastErrorAt: stamp, lastRunAt: stamp, runCount: alarm.runCount + 1, updatedAt: stamp };
      }
      // jitterSeconds is an enhancement field: a corrupt/malformed value
      // degrades softly to the deterministic interval instead of killing the
      // alarm — everySeconds is the load-bearing part.
      const jitterSeconds = typeof trigger["jitterSeconds"] === "number" && Number.isFinite(trigger["jitterSeconds"]) && trigger["jitterSeconds"] > 0 ? trigger["jitterSeconds"] : undefined;
      nextDueEpoch = nextDriftingOccurrence(now, trigger["everySeconds"], this.now(), jitterSeconds, this.deps.random ?? Math.random);
      nextTrigger = { ...trigger, anchor: stamp };
    } else {
      // cron — the expression and zone are the load-bearing parts; a corrupt
      // pair fails closed to "failed" and leaves the due set.
      if (!isRecord(trigger) || !("expr" in trigger) || typeof trigger["expr"] !== "string") {
        return { ...alarm, status: "failed", lastError: "corrupt cron trigger: expr is missing or invalid", lastErrorAt: stamp, lastRunAt: stamp, runCount: alarm.runCount + 1, updatedAt: stamp };
      }
      try {
        const base = nextCronOccurrence(trigger["expr"], alarm.timeZone, now);
        const jitterSeconds = typeof trigger["jitterSeconds"] === "number" && Number.isFinite(trigger["jitterSeconds"]) && trigger["jitterSeconds"] > 0 ? trigger["jitterSeconds"] : undefined;
        nextDueEpoch = base + (jitterSeconds === undefined ? 0 : Math.floor((this.deps.random ?? Math.random)() * jitterSeconds * 1000));
      } catch (error) {
        return { ...alarm, status: "failed", lastError: "corrupt cron trigger: " + (error instanceof Error ? error.message : String(error)), lastErrorAt: stamp, lastRunAt: stamp, runCount: alarm.runCount + 1, updatedAt: stamp };
      }
    }
    return {
      ...alarm,
      trigger: nextTrigger,
      status: "scheduled",
      nextDueAt: new Date(nextDueEpoch).toISOString(),
      lastRunAt: stamp,
      runCount: alarm.runCount + 1,
      updatedAt: stamp
    };
  }

  private async terminate(alarm: Alarm, status: "completed" | "cancelled" | "failed", note: string): Promise<void> {
    const updated: Alarm = { ...alarm, status, updatedAt: new Date().toISOString() };
    await this.commitReplace(updated);
    this.deps.log("info", "alarm " + alarm.id + " -> " + status + " (" + note + ")");
  }

  /** Rewind one alarm to now + delay without recording; only used by quiet/cap defers. */
  private async deflect(alarm: Alarm, delayMs: number): Promise<void> {
    const updated: Alarm = {
      ...alarm,
      nextDueAt: new Date(this.now() + delayMs).toISOString(),
      updatedAt: new Date().toISOString()
    };
    await this.commitReplace(updated);
  }

  /**
   * Quiet-hours gate for alarms that respect it: the occurrence is dropped,
   * not postponed — respect=true alarms are model-initiated, so a late
   * re-delivery at window end would only pile up there. once -> completed
   * with one skipped run; every/cron -> fast-forward to the first anchor
   * outside the window (one skipped run per window entry), so a frequent
   * alarm never spins the drive loop all night.
   */
  private async skipPastQuiet(alarm: Alarm, now: number): Promise<FireResult> {
    if (alarm.type === "once") {
      await this.recordSkip(alarm, "quiet hours: once alarm due inside the quiet window is dropped");
      await this.advancePast(alarm, now, "skipped");
      return "skipped";
    }
    const next = this.nextAwakeOccurrence(alarm, now);
    if (next === undefined) {
      // Corrupt trigger: fail closed like advance() does instead of looping.
      this.deps.log("warn", "alarm " + alarm.id + " has a corrupt " + alarm.type + " trigger; marking failed at the quiet-hours gate");
      await this.terminate(alarm, "failed", "corrupt trigger at the quiet-hours gate");
      return "failed";
    }
    await this.recordSkip(alarm, "quiet hours: skipped " + next.skipped + " occurrence" + (next.skipped === 1 ? "" : "s") + " inside the quiet window");
    const stamp = new Date(next.due).toISOString();
    const trigger = isRecord(alarm.trigger) && "anchor" in alarm.trigger ? { ...alarm.trigger, anchor: stamp } : alarm.trigger;
    // Consume the dropped occurrence like every other skip path does
    // (advancePast): runCount +1, lastRunAt = the dropped instant.
    await this.commitReplace({
      ...alarm,
      trigger,
      status: "scheduled",
      nextDueAt: stamp,
      runCount: alarm.runCount + 1,
      lastRunAt: new Date(now).toISOString(),
      updatedAt: new Date(this.now()).toISOString()
    });
    return "skipped";
  }

  /**
   * First occurrence of a repeating alarm strictly after `from` that lies
   * outside the quiet window, with the number of in-window occurrences
   * consumed; undefined when the trigger is corrupt. Pure schedule math (no
   * store writes), bounded so a pathological interval can never spin —
   * hitting the bound returns the last in-window instant and the next drive
   * pass continues skipping from there. Jitter keeps the same drift
   * semantics as advance() (each candidate redraws; cron candidates drift
   * off the minute grid the same way).
   */
  private nextAwakeOccurrence(alarm: Alarm, from: number): { due: number; skipped: number } | undefined {
    const random = this.deps.random ?? Math.random;
    const trigger = alarm.trigger;
    if (!isRecord(trigger)) return undefined;
    const jitterSeconds = typeof trigger["jitterSeconds"] === "number" && Number.isFinite(trigger["jitterSeconds"]) && trigger["jitterSeconds"] > 0 ? trigger["jitterSeconds"] : undefined;
    let cursor = from;
    let skipped = 0;
    if (alarm.type === "every") {
      const everySeconds = trigger["everySeconds"];
      if (typeof everySeconds !== "number" || !Number.isSafeInteger(everySeconds)) return undefined;
      while (skipped < QUIET_SKIP_MAX_ITERATIONS) {
        cursor = nextDriftingOccurrence(cursor, everySeconds, this.now(), jitterSeconds, random);
        if (!isInQuietHours(cursor, this.config)) return { due: cursor, skipped };
        skipped += 1;
      }
      return { due: cursor, skipped };
    }
    const expr = trigger["expr"];
    if (typeof expr !== "string") return undefined;
    while (skipped < QUIET_SKIP_MAX_ITERATIONS) {
      let base: number;
      try {
        base = nextCronOccurrence(expr, alarm.timeZone, cursor);
      } catch {
        return undefined;
      }
      cursor = base + (jitterSeconds === undefined ? 0 : Math.floor(random() * jitterSeconds * 1000));
      if (!isInQuietHours(cursor, this.config)) return { due: cursor, skipped };
      skipped += 1;
    }
    return { due: cursor, skipped };
  }

  /** Defer one due alarm to an absolute time without recording (min-idle gate). */
  private async deferWakeTo(alarm: Alarm, atMs: number): Promise<void> {
    const at = Math.max(atMs, this.now() + 1000);
    const iso = new Date(at).toISOString();
    await this.commitReplace({ ...alarm, status: "scheduled", nextDueAt: iso, updatedAt: new Date(this.now()).toISOString() });
    this.deps.log("info", "wake " + alarm.id + " deferred to " + iso + " (destination not idle long enough)");
  }

  private async deferRetry(alarm: Alarm, delayMs: number): Promise<void> {
    const updated: Alarm = { ...alarm, status: "scheduled", nextDueAt: new Date(this.now() + delayMs).toISOString(), updatedAt: new Date().toISOString() };
    await this.commitReplace(updated);
  }

  /** Arm a single timer at the nearest due alarm (or explicit deferral). */
  private arm(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped) return;
    const now = this.now();
    let next = Infinity;
    let dueNow = false;
    const alive = new Set<string>();
    for (const alarm of this.deps.store.listAlarms()) {
      if (alarm.status !== "scheduled" || !firesAlarm(alarm.type)) continue;
      alive.add(alarm.id);
      // Effective due: the stored instant or the claim IO backoff floor,
      // whichever is later (a backed-off alarm arms a BUSY_RETRY_MS timer
      // instead of the 0ms re-drive a plain due <= now would produce).
      const due = this.effectiveDue(alarm);
      if (!Number.isFinite(due)) continue;
      if (due <= now) {
        // An alarm whose due instant passed while a previous wake was running
        // (the clock moved past it mid-pass) must never be dropped to the
        // future: re-drive on the next macrotask. defer/retry/deflect already
        // pushed their nextDueAt into the future, so this cannot spin.
        dueNow = true;
        continue;
      }
      if (due < next) next = due;
    }
    // Forget claim-backoff entries for alarms that vanished or left the
    // scheduled set (removed / cancelled / paused); their notes are gone.
    for (const id of [...this.claimBackoffUntil.keys()]) {
      if (!alive.has(id)) this.claimBackoffUntil.delete(id);
    }
    if (!dueNow && !Number.isFinite(next)) return;
    const delay = dueNow ? 0 : Math.max(0, Math.min(MAX_TIMEOUT_MS, next - now));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.requestDrive();
    }, delay);
    this.timer.unref?.();
  }
}
