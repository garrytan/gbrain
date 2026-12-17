/**
 * Zero-dependency WeakMap registry for fail-closed read-only BrainEngine handles.
 *
 * Kept separate from read-only-engine.ts so hot/always-loaded modules
 * (engine-scope, statement-deadline, degraded-engine, status, cycle, persistence)
 * never pull in shadow/write-map.ts or shadow/sql-writes.ts at startup, and so
 * read-only membership checks never read properties or symbols on arbitrary
 * test doubles or wildcard Proxies.
 */
import type { BrainEngine } from './engine.ts';

export interface ReadOnlyEngineOptions {
  /** Optional observer invoked immediately before throwing ReadOnlyEngineViolationError. */
  onViolation?: (err: ReadOnlyEngineViolationError) => void;
  /**
   * Narrow ENG-O1 boundary for bare `gbrain repair` previews (without --dry-run/--preview):
   * keeps the engine fully read-only for all callers while allowing `saveApprovedSet` alone
   * to persist its `repair-approval` checkpoint so `--apply --expect <hash>` succeeds.
   */
  allowPreviewApprovalWrite?: boolean;
  /** Keep `disconnect()` as a no-op when borrowing a shared handle (e.g. BrainRegistry). */
  noDisconnect?: boolean;
  /** Allow security access_read_log auditing via the unwrapped engine on live `serve --access read-only`. */
  allowAuditLog?: boolean;
}

export class ReadOnlyEngineViolationError extends Error {
  readonly code = 'read_only_violation' as const;
  readonly member: string;
  readonly reason: string;
  readonly detail?: string;

  constructor(member: string, reason: string, detail?: string) {
    super('Read-only engine refused mutation via ' + member + ' (' + reason + ')' + (detail ? ': ' + detail : ''));
    this.name = 'ReadOnlyEngineViolationError';
    this.member = member;
    this.reason = reason;
    this.detail = detail;
  }
}

export interface ReadOnlyEngineRecord {
  readonly raw: BrainEngine;
  readonly reason: string;
  readonly opts?: ReadOnlyEngineOptions;
  readonly rewrap: (inner: BrainEngine) => BrainEngine;
  readonly aux: Map<symbol, unknown>;
  previewApprovalSuppressed: boolean;
}

type ReadOnlySlot =
  | { kind: 'record'; record: ReadOnlyEngineRecord }
  | { kind: 'alias'; target: object }
  | { kind: 'degraded'; getLive: () => BrainEngine | null };

const READ_ONLY_STATE = new WeakMap<object, ReadOnlySlot>();

export function registerReadOnlyEngine<E extends object>(
  proxy: E,
  init: {
    raw: BrainEngine;
    reason: string;
    opts?: ReadOnlyEngineOptions;
    rewrap: (inner: BrainEngine) => BrainEngine;
  },
): E {
  READ_ONLY_STATE.set(proxy, {
    kind: 'record',
    record: {
      raw: init.raw,
      reason: init.reason,
      opts: init.opts,
      rewrap: init.rewrap,
      aux: new Map(),
      previewApprovalSuppressed: false,
    },
  });
  return proxy;
}

/** Records a transparent wrapper (e.g. deadlineBoundEngine, census scope) over an engine without touching its properties. */
export function registerReadOnlyAlias<E extends object>(wrapper: E, inner: object): E {
  if (wrapper !== inner) READ_ONLY_STATE.set(wrapper, { kind: 'alias', target: inner });
  return wrapper;
}

/** Links a lazy-reconnecting wrapper (e.g. createDegradedEngine) to its live engine without defining own properties or symbols. */
export function forwardReadOnlySymbols(target: object, getLive: () => BrainEngine | null): void {
  READ_ONLY_STATE.set(target, { kind: 'degraded', getLive });
}

/** Direct read-only proxy record (does not follow degraded resolvers; used by statement-deadline to avoid recursion). */
export function getDirectReadOnlyRecord(engine: unknown): ReadOnlyEngineRecord | undefined {
  if (typeof engine !== 'object' || engine === null) return undefined;
  const slot = READ_ONLY_STATE.get(engine);
  return slot?.kind === 'record' ? slot.record : undefined;
}

/** Resolves the ReadOnlyEngineRecord through transparent aliases and recovered degraded wrappers without property access. */
export function resolveReadOnlyRecord(engine: unknown): ReadOnlyEngineRecord | undefined {
  let cur: unknown = engine;
  for (let i = 0; i < 12; i++) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    const slot = READ_ONLY_STATE.get(cur);
    if (!slot) return undefined;
    if (slot.kind === 'record') return slot.record;
    if (slot.kind === 'alias') {
      if (slot.target === cur) return undefined;
      cur = slot.target;
      continue;
    }
    const live = slot.getLive();
    if (!live || live === cur) return undefined;
    cur = live;
  }
  return undefined;
}

export function isReadOnlyEngine(engine: unknown): boolean {
  return resolveReadOnlyRecord(engine) !== undefined;
}

export function allowsPreviewApprovalWrite(engine: unknown): boolean {
  return resolveReadOnlyRecord(engine)?.opts?.allowPreviewApprovalWrite === true;
}

export function allowsAuditLog(engine: unknown): boolean {
  return resolveReadOnlyRecord(engine)?.opts?.allowAuditLog === true;
}

export function notePreviewApprovalSuppressed(engine: unknown): void {
  const rec = resolveReadOnlyRecord(engine);
  if (rec) rec.previewApprovalSuppressed = true;
}

export function wasPreviewApprovalSuppressed(engine: unknown): boolean {
  return resolveReadOnlyRecord(engine)?.previewApprovalSuppressed === true;
}

export function resetPreviewApprovalSuppressed(engine: unknown): void {
  const rec = resolveReadOnlyRecord(engine);
  if (rec) rec.previewApprovalSuppressed = false;
}

export function getReadOnlyAux<T>(engine: unknown, key: symbol): T | undefined {
  return resolveReadOnlyRecord(engine)?.aux.get(key) as T | undefined;
}

export function setReadOnlyAux<T>(engine: unknown, key: symbol, value: T): void {
  resolveReadOnlyRecord(engine)?.aux.set(key, value);
}

export function unwrapReadOnlyEngine(engine: BrainEngine): BrainEngine {
  let cur: BrainEngine = engine;
  for (let i = 0; i < 8; i++) {
    const rec = resolveReadOnlyRecord(cur);
    if (!rec || rec.raw === cur) break;
    cur = rec.raw;
  }
  return cur;
}

/** Re-wrap a replacement inner engine (e.g. deadlineBoundEngine(base)) with the same read-only metadata. */
export function rewrapReadOnlyEngine(source: BrainEngine, inner: BrainEngine): BrainEngine {
  const rec = resolveReadOnlyRecord(source);
  if (rec) return rec.rewrap(inner);
  return inner;
}
