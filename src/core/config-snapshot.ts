/**
 * One-round-trip config reads.
 *
 * Two startup paths need dozens of config keys before the CLI does any work:
 * `loadConfigWithEngine()` merges the DB plane over file/env, and
 * `reconfigureGatewayWithEngine()` resolves six models through a precedence
 * chain that reads up to four keys each. Read one key at a time and that is
 * one network round trip per key.
 *
 * On PGLite each read costs microseconds, so the pattern stayed invisible for
 * a long time. On a hosted Postgres it is the wall clock: `gbrain stats`
 * against a Supabase brain spent over 3 seconds on config reads that
 * pg_stat_statements showed the server answering in under 3ms total.
 *
 * The settings in the config table are a handful of rows (conversation archive
 * ledger rows under `transcripts.archive.ledger.*` can be megabytes across
 * thousands of rows, so bulk reads exclude that prefix in SQL and single-key
 * reads of it fall through live). Read the settings once and answer every
 * settings key from memory. The snapshot lives for one resolution pass, not for
 * the life of the process, so a `gbrain config set` from another process is
 * picked up by the next command exactly as before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Conversation archive ledger rows (`transcripts.archive.ledger.<source>.<harness>.<hash>.<day>`)
 * hold per-day message id lists (35–47 KB/row across thousands of rows) and are read directly by
 * `readArchiveLedger`, `getConfig`, `listConfigKeys`, and `getConfigValues`. Bulk config reads
 * (`getAllConfig`, `preparationConfigView`) exclude this prefix server-side in SQL so those blobs
 * never cross the wire from hosted Postgres (#10881).
 */
export const BULK_CONFIG_EXCLUDED_PREFIX = 'transcripts.archive.ledger.';
export const BULK_CONFIG_EXCLUDED_WHERE = `key NOT LIKE '${BULK_CONFIG_EXCLUDED_PREFIX}%'`;

export function isBulkConfigExcludedKey(key: string): boolean {
  return key.startsWith(BULK_CONFIG_EXCLUDED_PREFIX);
}

/** The only thing config resolution needs from an engine. */
export interface ConfigReader {
  getConfig(key: string, opts?: { timeoutMs?: number }): Promise<string | null | undefined>;
}

/** An engine that can read its whole config table in one query. */
export interface BulkConfigReader extends ConfigReader {
  getAllConfig?(): Promise<Record<string, string>>;
}

/**
 * Read the config table's settings as a key -> value map.
 *
 * Bulk snapshots exclude `transcripts.archive.ledger.*` rows (`BULK_CONFIG_EXCLUDED_PREFIX`);
 * callers that need excluded keys must use `engine.getConfig(key)` or `snapshotConfigReader(engine)`
 * rather than reading the returned map directly.
 *
 * Returns null when the bulk read is unavailable or fails — a brain
 * mid-migration has no config table, and an engine implemented outside this
 * repo may not have `getAllConfig`. Callers fall back to per-key reads, at the
 * old cost but with the old behavior.
 */
export async function loadConfigSnapshot(
  engine: BulkConfigReader | null | undefined,
): Promise<Record<string, string> | null> {
  if (!engine || typeof engine.getAllConfig !== 'function') return null;
  try {
    return await engine.getAllConfig();
  } catch {
    return null;
  }
}

/**
 * Return a reader that answers every key from a single snapshot, or the engine
 * itself when the snapshot is unavailable.
 */
export async function snapshotConfigReader(
  engine: BulkConfigReader | null | undefined,
): Promise<ConfigReader | null> {
  if (!engine) return null;
  const rows = await loadConfigSnapshot(engine);
  if (!rows) return engine;
  return {
    async getConfig(key: string, opts?: { timeoutMs?: number }): Promise<string | null> {
      if (isBulkConfigExcludedKey(key)) return (await engine.getConfig(key, opts)) ?? null;
      return Object.hasOwn(rows, key) ? rows[key]! : null;
    },
  };
}

/**
 * One config snapshot per MCP request.
 *
 * A remote MCP `search` resolves its settings in a dozen modules, each with
 * its own `engine.getConfig(key)`, plus loaders that read the whole table.
 * Behind a transaction pooler each read is a round trip, about 30 ms each to
 * a remote database, for a statement the server answers in well under a
 * millisecond (#6721).
 *
 * `withRequestConfigSnapshot(engine, fn)` runs `fn` with one snapshot of that
 * engine's config table: the first read inside it takes the whole table in
 * one statement, and every later `getConfig` / `getAllConfig` on the same
 * engine object answers from it. The snapshot lives exactly as long as `fn`:
 * reads after it settles (background work it started included) and reads on
 * any other engine object (a transaction's, another brain's) go to the
 * database as before. `setConfig` / `unsetConfig` on the engine update the
 * snapshot, so a request reads its own writes. A write operation runs under
 * `withoutRequestConfigSnapshot`: it reads config live, and when it settles
 * the snapshot is dropped, so a later read in the same request takes a fresh
 * one (raw-SQL config writes included). A failed bulk read leaves every key
 * to its per-key read, the same fallback `loadConfigSnapshot` has.
 */
interface RequestSnapshot {
  engine: object;
  open: boolean;
  rows: Promise<Map<string, string> | null> | null;
  /** Latest synchronously resolved copy of `rows` for sync peeks inside an active request. */
  resolvedRows: Map<string, string> | null | undefined;
  /** Other request-stable reads of the same engine (`requestSnapshotRead`), dropped with `rows`. */
  reads: Map<string, Promise<unknown>>;
}

const requestSnapshot = new AsyncLocalStorage<{ held: RequestSnapshot; live: boolean }>();

/** The open snapshot for `engine` in this async context, if any. */
function activeSnapshot(engine: object): RequestSnapshot | undefined {
  const store = requestSnapshot.getStore();
  return store && !store.live && store.held.open && store.held.engine === engine ? store.held : undefined;
}

/**
 * Run `fn` with one config snapshot of `engine`; an enclosing snapshot of the same engine is reused. `seed` (GBRA-156) is
 * a whole-table read this command already took (`commandStartupConfig`), which the snapshot answers from instead of reading again.
 */
export async function withRequestConfigSnapshot<T>(engine: BulkConfigReader, fn: () => Promise<T>, seed?: Record<string, string>): Promise<T> {
  if (activeSnapshot(engine)) return fn();
  const snapshot = openRequestConfigSnapshot(engine, seed);
  try {
    return await snapshot.run(fn);
  } finally {
    snapshot.close();
  }
}

/**
 * One snapshot of `engine` shared by separate calls that cannot sit inside one
 * callback (#7147: a CLI read builds its context, then runs the operation,
 * each under its own timeout). Each `run(fn)` reads config the way
 * `withRequestConfigSnapshot` does, all from the same snapshot; `close()`
 * ends it, so later reads, and work a run left behind, read live.
 */
export interface RequestConfigSnapshot { run<T>(fn: () => Promise<T>): Promise<T>; close(): void }

export function openRequestConfigSnapshot(engine: BulkConfigReader, seed?: Record<string, string>): RequestConfigSnapshot {
  const seeded = seed ? new Map(Object.entries(seed).filter(([k]) => !isBulkConfigExcludedKey(k))) : undefined;
  const held: RequestSnapshot = {
    engine,
    open: true,
    rows: seeded ? Promise.resolve(seeded) : null,
    resolvedRows: seeded,
    reads: new Map(),
  };
  return {
    run: fn => activeSnapshot(engine) ? fn() : requestSnapshot.run({ held, live: false }, fn),
    close: () => { held.open = false; },
  };
}

/** `fn(...args)` reading config from `snapshot`, for a call site that wants no closure of its own. */
export function readInConfigSnapshot<A extends unknown[], T>(snapshot: RequestConfigSnapshot, fn: (...args: A) => Promise<T>, ...args: A): Promise<T> {
  return snapshot.run(() => fn(...args));
}

/** Run `fn` reading config live and leave the request's snapshot as it was: a read that must see the current value. */
export async function withLiveConfigReads<T>(fn: () => Promise<T>): Promise<T> {
  const store = requestSnapshot.getStore();
  return store ? requestSnapshot.run({ held: store.held, live: true }, fn) : fn();
}

/** Run `fn` reading config live (a write operation inside a request); the request's snapshot is retaken after it. */
export async function withoutRequestConfigSnapshot<T>(fn: () => Promise<T>): Promise<T> {
  const store = requestSnapshot.getStore();
  if (!store) return fn();
  try {
    return await requestSnapshot.run({ held: store.held, live: true }, fn);
  } finally {
    store.held.rows = null;
    store.held.resolvedRows = undefined;
    store.held.reads.clear();
  }
}

function snapshotRows(engine: BulkConfigReader, held: RequestSnapshot): Promise<Map<string, string> | null> {
  held.rows ??= requestSnapshot.run({ held, live: true }, () => loadConfigSnapshot(engine))
    .then(rows => {
      const map = rows ? new Map(Object.entries(rows)) : null;
      held.resolvedRows = map;
      return map;
    });
  return held.rows;
}

/**
 * Synchronous peek of `key` when the active request snapshot of `engine` is
 * already resolved (seeded or previously awaited); undefined otherwise.
 */
export function peekRequestConfigValue(engine: object, key: string): string | null | undefined {
  if (isBulkConfigExcludedKey(key)) return undefined;
  const held = activeSnapshot(engine);
  if (!held || held.resolvedRows === undefined) return undefined;
  return held.resolvedRows ? (held.resolvedRows.get(key) ?? null) : undefined;
}

/**
 * The value of `key` from the request's snapshot of `engine`: a string, null
 * when the key is unset, or undefined when no snapshot applies (no request
 * snapshot, another engine, or the bulk read failed); the engine then reads
 * the key itself.
 */
export async function requestConfigValue(engine: BulkConfigReader, key: string): Promise<string | null | undefined> {
  if (isBulkConfigExcludedKey(key)) return undefined;
  const held = activeSnapshot(engine);
  if (!held) return undefined;
  const rows = await snapshotRows(engine, held);
  return rows ? rows.get(key) ?? null : undefined;
}

/** True when `engine` has an active request config snapshot whose rows are already loaded or in flight. */
export function hasRequestConfigSnapshot(engine: object): boolean {
  return Boolean(activeSnapshot(engine));
}

/** The request's whole snapshot of `engine` as `getAllConfig` returns it, or undefined when none applies. */
export async function requestConfigRows(engine: BulkConfigReader): Promise<Record<string, string> | undefined> {
  const held = activeSnapshot(engine);
  if (!held) return undefined;
  const rows = await snapshotRows(engine, held);
  return rows ? Object.fromEntries(rows) : undefined;
}

/**
 * GBRA-156: the whole config table as the CLI's connect-time merge read it (cli/db-plane-config.ts), kept per engine so the
 * same command's next read-only resolution (makeContext's source resolution) answers from it instead of reading again.
 * Taken once: a later resolution reads live, as before.
 */
const startupRows = new WeakMap<object, { at: number; rows: Record<string, string> }>();
export const STARTUP_CONFIG_MAX_AGE_MS = 5_000;
export function keepCommandStartupConfig(engine: object, rows: Record<string, string>, now: number = Date.now()): void {
  startupRows.set(engine, { at: now, rows });
}
export function commandStartupConfig(engine: object, now: number = Date.now()): Record<string, string> | undefined {
  const kept = startupRows.get(engine);
  startupRows.delete(engine);
  return kept && now - kept.at < STARTUP_CONFIG_MAX_AGE_MS ? kept.rows : undefined;
}

/** Keep an open snapshot of `engine` equal to a write the engine just made (value null = key removed). */
export function noteRequestConfigWrite(engine: object, key: string, value: string | null): void {
  if (isBulkConfigExcludedKey(key)) return;
  const held = activeSnapshot(engine);
  if (!held?.rows) return;
  if (held.resolvedRows) {
    const next = new Map(held.resolvedRows);
    if (value === null) next.delete(key); else next.set(key, value);
    held.resolvedRows = next;
  }
  held.rows = held.rows.then(rows => {
    if (!rows) return rows;
    const next = new Map(rows);
    if (value === null) next.delete(key); else next.set(key, value);
    held.resolvedRows = next;
    return next;
  });
}

/**
 * `load()` once per request snapshot of `engine` under `key`, for a read that
 * stays fixed for one request the way the config table does (the sources
 * rows source resolution reads three ways, #7147). Undefined when no snapshot
 * applies; the caller then reads live. A write operation inside the request
 * drops it with the config rows, so a later read loads again.
 */
export function requestSnapshotRead<T>(engine: object, key: string, load: () => Promise<T>): Promise<T> | undefined {
  const held = activeSnapshot(engine);
  if (!held) return undefined;
  let read = held.reads.get(key) as Promise<T> | undefined;
  if (!read) held.reads.set(key, read = requestSnapshot.run({ held, live: true }, load));
  return read;
}

/**
 * L1 agent policy: config keys only an owner-confirmed path writes (the policy approvals and
 * C2's standing-rule confirmations). Both engines' setConfig and unsetConfig refuse them outside
 * withReservedConfigWrite, which src/core/policy/authority.ts enters carrying the owner's proof, and
 * copyMigrationConfig enters to copy the rows a brain already holds, unchanged, to its new engine.
 */
export const RESERVED_CONFIG_PREFIXES = ['policy.approved.', 'policy.enforcement', 'policy.approval.', 'policy.tool_map', 'ledger.dispatched.', 'rules.confirmed.'] as const;
const reservedWriteScope = new AsyncLocalStorage<true | readonly string[]>();

/** Run fn with reserved writes allowed: every reserved key, or with `only`, just the keys under those prefixes. */
export function withReservedConfigWrite<T>(fn: () => Promise<T>, only?: readonly string[]): Promise<T> {
  return reservedWriteScope.run(only ?? true, fn);
}

export function reservedConfigWriteRefused(key: string): boolean {
  if (!RESERVED_CONFIG_PREFIXES.some(prefix => key.startsWith(prefix))) return false;
  const scope = reservedWriteScope.getStore();
  return scope !== true && !(Array.isArray(scope) && scope.some(prefix => key.startsWith(prefix)));
}

export function assertReservedConfigWrite(key: string): void {
  if (!reservedConfigWriteRefused(key)) return;
  throw Object.assign(new Error(`${key} is reserved: only an owner-confirmed gbrain policy command writes it, so nothing was changed.`), { name: 'ReservedConfigKeyError', code: 'policy_approval_reserved' });
}
