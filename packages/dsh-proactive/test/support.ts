/**
 * Shared test fixtures.
 *
 * dsh-session 0.4 exports `Session` as a TYPE ONLY (the concrete class lives
 * in the session-store plugin, which is not a devDependency here), so the old
 * `Session.create(id)` fixture is gone. This module provides a small in-memory
 * session that mirrors the parts of the real contract the plugin touches:
 *   - `append(type, data, opts)` assigning contiguous seqs from 0, with the
 *     platform's surface rules (message-producing events require a surfaceOp;
 *     a replace op must reference nodes currently on the surface and
 *     `sourceEventSeqs` must cite every shadowed node — otherwise it throws,
 *     which is exactly what compaction's skip-on-concurrent-shadow path keys on);
 *   - `snapshotEvents()`, `surface.nodes`, `seq`, `header`, `requestHeader()`.
 */

import { isSurfaceEligibleType } from "@deepseek-ai/dsh-session";

export interface FakeSessionEvent {
  seq: number;
  type: string;
  time: number;
  data: Record<string, unknown>;
  surfaceOp?: "append" | { op: "replace"; startSeq: number; endSeq: number };
  sourceEventSeqs?: number[];
}

export interface AppendOptions {
  surfaceOp?: "append" | { op: "replace"; startSeq: number; endSeq: number };
  sourceEventSeqs?: number[];
}

export interface FakeSessionHeader {
  version: number;
  id: string;
  createdAt: number;
  cwd?: string;
  origin?: string;
  agentPreset?: string;
  isSeeded?: boolean;
}

export interface FakeSession {
  readonly id: string;
  readonly header: FakeSessionHeader;
  readonly events: FakeSessionEvent[];
  readonly surface: { nodes: number[] };
  readonly seq: number;
  append(type: string, data: unknown, opts?: AppendOptions): FakeSessionEvent;
  snapshotEvents(): readonly FakeSessionEvent[];
  requestHeader(): unknown;
}

export function createFakeSession(
  id: string,
  opts: { header?: Partial<FakeSessionHeader>; events?: FakeSessionEvent[]; requestHeader?: unknown } = {}
): FakeSession {
  const events: FakeSessionEvent[] = [];
  const nodes: number[] = [];
  const header: FakeSessionHeader = { version: 4, id, createdAt: 0, ...opts.header };
  const session: FakeSession = {
    id,
    header,
    events,
    surface: { nodes },
    get seq(): number {
      return events.length;
    },
    append(type: string, data: unknown, appendOpts: AppendOptions = {}): FakeSessionEvent {
      const seq = events.length;
      const eligible = isSurfaceEligibleType(type);
      const surfaceOp = appendOpts.surfaceOp;
      if (eligible && surfaceOp === undefined) {
        throw new Error(`session event "${type}" is surface-eligible and requires a surfaceOp marker`);
      }
      if (!eligible && surfaceOp !== undefined) {
        throw new Error(`session event "${type}" is not surface-eligible and cannot carry surfaceOp`);
      }
      if (surfaceOp === "append") {
        nodes.push(seq);
      } else if (surfaceOp !== undefined) {
        if (surfaceOp.op !== "replace") throw new Error(`invalid surfaceOp for "${type}"`);
        const { startSeq, endSeq } = surfaceOp;
        if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)) {
          throw new Error(`invalid replace range on seq ${seq}`);
        }
        if (startSeq > endSeq) throw new Error(`replace range startSeq ${startSeq} > endSeq ${endSeq}`);
        if (startSeq >= seq || endSeq >= seq) {
          throw new Error(`surface replace at seq ${seq}: startSeq and endSeq must reference earlier events`);
        }
        const shadowed = nodes.filter((node) => node >= startSeq && node <= endSeq);
        if (shadowed.length === 0) {
          throw new Error(`surface replace at seq ${seq}: range ${startSeq}..${endSeq} is no longer on the surface`);
        }
        const sources = appendOpts.sourceEventSeqs;
        if (sources === undefined || sources.length === 0) {
          throw new Error(`surface replace at seq ${seq}: sourceEventSeqs must cite every shadowed surface node`);
        }
        const missing = shadowed.filter((node) => !sources.includes(node));
        if (missing.length > 0) {
          throw new Error(`surface replace: sourceEventSeqs must include every shadowed surface node; missing ${missing.join(", ")}`);
        }
        // Positional replacement: the new node takes the place of the first
        // shadowed surface entry, so a tombstone replacing the framing stays
        // where the framing was (in front of interleaved snapshots).
        const insertAt = nodes.findIndex((node) => node >= startSeq && node <= endSeq);
        const nextNodes = nodes.filter((node) => node < startSeq || node > endSeq);
        nextNodes.splice(insertAt < 0 ? nextNodes.length : insertAt, 0, seq);
        nodes.length = 0;
        nodes.push(...nextNodes);
      }
      const event: FakeSessionEvent = {
        seq,
        type,
        time: typeof header.createdAt === "number" ? header.createdAt : 0,
        data: (data ?? {}) as Record<string, unknown>,
        ...(surfaceOp !== undefined ? { surfaceOp } : {}),
        ...(appendOpts.sourceEventSeqs !== undefined ? { sourceEventSeqs: appendOpts.sourceEventSeqs } : {})
      };
      events.push(event);
      return event;
    },
    snapshotEvents(): readonly FakeSessionEvent[] {
      return events;
    },
    requestHeader(): unknown {
      return opts.requestHeader;
    }
  };
  if (opts.events !== undefined) {
    for (const event of opts.events) {
      events.push(event);
      if (event.surfaceOp === "append") nodes.push(event.seq);
    }
  }
  return session;
}
