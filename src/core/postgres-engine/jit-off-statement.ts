/**
 * `executeRaw(sql, params, { jitOff: true })` on Postgres (LHF wave 2 item 1).
 *
 * Some short reads outside the search transactions (the typed-search type
 * check) cost more than `jit_above_cost`, and Postgres then compiles them
 * with LLVM on every call: half a second of compilation for a sub-millisecond
 * read. The wrapper costs round trips, so it runs only where it pays:
 *
 * - Outside a transaction, the server's `jit` setting is read once per pool.
 *   With JIT off the statement runs exactly as a plain `executeRaw`; with JIT
 *   on it runs in the pipelined envelope of bounded-statement.ts (`BEGIN; SET
 *   LOCAL jit = off`, the statement, `COMMIT` in one round trip), which keeps
 *   `timeoutMs`/`deadlineAt`, the reservation's abort signal and the checkout
 *   gauge.
 * - Inside a caller's transaction the caller's own value is read, and when
 *   it is on, `SET LOCAL jit = off`, the statement and the restore of the
 *   caller's value are pipelined (a signalled statement's restore follows it). A failed statement aborts the caller's
 *   transaction as a plain `executeRaw` would, so nothing is left to restore.
 *
 * `SET LOCAL` never leaks past the transaction, so a transaction-mode pooler
 * never hands a JIT-off session to another client. PGLite has no JIT
 * provider and ignores the option.
 */
import type postgres from '#postgres';
import { hnswEfSearchFor, supportsHnswIterativeScan } from '../vector-index.ts';
import { VECTOR_SETTING_DEFAULTS } from '../search/vector-settings.ts';
import { VECTOR_EXTENSION_VERSION_SQL } from '../search/vector-statement.ts';
import { ReadDeadlineError } from '../read-deadline.ts';
import { runBoundedStatement, type RunStatement } from './bounded-statement.ts';

type Sql = ReturnType<typeof postgres>;

interface PoolCapsEntry {
  jitOff?: Promise<boolean>;
  iterativePromise?: Promise<boolean>;
  iterativeValue?: boolean;
}
const poolCaps = new WeakMap<object, PoolCapsEntry>();

function poolCapsEntry(pool: object): PoolCapsEntry {
  let entry = poolCaps.get(pool);
  if (!entry) { entry = {}; poolCaps.set(pool, entry); }
  return entry;
}

/** Whether a statement on this pool needs the JIT-off envelope; a failed read counts as on, since the envelope is always correct. */
// engine-sql-ok: jit is a Postgres server setting; PGLite has no JIT provider
export function needsJitOff(pool: Sql, nested: boolean): Promise<boolean> {
  if (nested) return Promise.resolve(true);
  const entry = poolCapsEntry(pool);
  let known = entry.jitOff;
  if (!known) {
    known = pool.unsafe(`SELECT current_setting('jit') AS jit`).then(rows => (rows[0] as { jit?: string } | undefined)?.jit !== 'off');
    entry.jitOff = known;
    known.catch(() => { if (entry.jitOff === known) entry.jitOff = undefined; });
  }
  return known.catch(() => true);
}

// engine-sql-ok: jit is a Postgres server setting; PGLite has no JIT provider
export async function runJitOffStatement<T>(conn: Sql, nested: boolean, sql: string, params: unknown[] | undefined,
  opts: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number; prepare?: boolean }, run: RunStatement, onReserved: () => void): Promise<T[]> {
  if (!nested) return runBoundedStatement<T>(conn, sql, params, { ...opts, jitOff: true }, onReserved, run);
  const [current] = await conn.unsafe(`SELECT current_setting('jit') AS jit`) as unknown as Array<{ jit: string }>;
  if (current?.jit === 'off') return run<T>(conn, sql, params, { signal: opts.signal, prepare: opts.prepare });
  const set = conn.unsafe('SET LOCAL jit = off').execute();
  // As in bounded-statement.ts: a signalled statement goes through `run`, which enqueues it a microtask late, so the restore waits for it.
  const read = opts.signal
    ? (async () => run<T>(conn, sql, params, { signal: opts.signal, prepare: opts.prepare }))()
    : conn.unsafe(sql, params as Parameters<typeof conn.unsafe>[1], { prepare: opts.prepare ?? true }).execute() as unknown as Promise<T[]>;
  const reset = () => conn.unsafe(`SELECT set_config('jit', $1, true)`, [current!.jit]).execute();
  const restore = opts.signal ? read.then(reset, reset) : reset();
  const settled = await Promise.allSettled([set, read, restore]);
  for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
  return (settled[1] as PromiseFulfilledResult<T[]>).value;
}

export interface HnswScanOpts {
  limit: number;
  mode?: 'strict_order' | 'relaxed_order';
  maxScanTuples?: number;
}

export interface LocalHnswSettings {
  sql: string[];
  map: Record<string, string>;
}

function isCallerCancelledOrTimeout(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof ReadDeadlineError) return true;
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string };
  return e.name === 'AbortError' || e.code === '57014';
}

// engine-sql-ok: pg_extension vector version probe is a Postgres server capability check on the root pool
export async function probeVectorIterativeScan(
  rootSql: Sql,
  opts: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number } | undefined,
  onReserved: () => void,
  seed?: boolean,
): Promise<boolean> {
  if (opts?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
  const entry = poolCapsEntry(rootSql);
  if (seed !== undefined) entry.iterativeValue = seed;
  if (entry.iterativeValue !== undefined) return entry.iterativeValue;
  const hasBound = opts?.timeoutMs !== undefined || opts?.deadlineAt !== undefined || opts?.signal !== undefined;
  if (!hasBound) {
    entry.iterativePromise ??= rootSql.unsafe(VECTOR_EXTENSION_VERSION_SQL)
      .then(rows => {
        const ok = supportsHnswIterativeScan((rows[0] as { extversion?: string } | undefined)?.extversion);
        entry.iterativeValue = ok;
        return ok;
      });
    const probe = entry.iterativePromise;
    try { return await probe; }
    catch {
      if (entry.iterativePromise === probe) entry.iterativePromise = undefined;
      return false;
    }
  }
  if (opts?.deadlineAt !== undefined && Date.now() >= opts.deadlineAt) throw new ReadDeadlineError();
  const effectiveTimeoutMs = opts?.timeoutMs !== undefined
    ? opts.timeoutMs
    : opts?.deadlineAt !== undefined
      ? Math.max(1, Math.ceil(opts.deadlineAt - Date.now()))
      : undefined;
  try {
    const rows = typeof rootSql.reserve === 'function'
      ? await runBoundedStatement<{ extversion?: string }>(
        rootSql,
        VECTOR_EXTENSION_VERSION_SQL,
        undefined,
        { signal: opts?.signal, timeoutMs: effectiveTimeoutMs, deadlineAt: opts?.deadlineAt },
        onReserved,
      )
      : await (rootSql.unsafe(VECTOR_EXTENSION_VERSION_SQL) as unknown as Promise<Array<{ extversion?: string }>>);
    const ok = supportsHnswIterativeScan(rows[0]?.extversion);
    entry.iterativeValue = ok;
    entry.iterativePromise = Promise.resolve(ok);
    return ok;
  } catch (err) {
    if (isCallerCancelledOrTimeout(err, opts?.signal)) throw err;
    return false;
  }
}

// engine-sql-ok: pgvector HNSW GUC SET LOCAL statements are Postgres/PGLite session settings
export function hnswScanSettings(scan: HnswScanOpts, iterative: boolean): LocalHnswSettings {
  const ef = hnswEfSearchFor(scan.limit);
  const map: Record<string, string> = { 'hnsw.ef_search': String(ef) };
  const sql = [`SET LOCAL hnsw.ef_search = ${ef}`];
  if (iterative) {
    const mode = scan.mode === 'relaxed_order' ? 'relaxed_order' : 'strict_order';
    const maxScan = Math.max(1, Math.min(1_000_000, Math.trunc(scan.maxScanTuples ?? 20_000)));
    map['hnsw.iterative_scan'] = mode;
    map['hnsw.max_scan_tuples'] = String(maxScan);
    sql.push(`SET LOCAL hnsw.iterative_scan = '${mode}'`, `SET LOCAL hnsw.max_scan_tuples = ${maxScan}`);
  }
  return { sql, map };
}

// engine-sql-ok: transaction-local GUC save/apply/restore around a caller's nested read (jit + pgvector HNSW scan settings)
export async function runLocalSettingsStatement<T>(
  conn: Sql,
  nested: boolean,
  sql: string,
  params: unknown[] | undefined,
  opts: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number; jitOff?: boolean; prepare?: boolean },
  hnsw: LocalHnswSettings,
  run: RunStatement,
  onReserved: () => void,
): Promise<T[]> {
  if (!nested) return runBoundedStatement<T>(conn, sql, params, { ...opts, extraSettings: hnsw.sql }, onReserved, opts.timeoutMs === undefined ? run : undefined);
  const settings: Record<string, string> = { ...(opts.jitOff ? { jit: 'off' } : {}), ...hnsw.map };
  const names = Object.keys(settings);
  const previous = await conn.unsafe(`SELECT name, current_setting(name, true) AS value FROM unnest($1::text[]) AS s(name)`, [names]) as unknown as Array<{ name: string; value: string | null }>;
  const setSql = `SELECT set_config(name, value, true) FROM unnest($1::text[], $2::text[]) AS s(name, value)`;
  const set = conn.unsafe(setSql, [names, names.map(n => settings[n]!)]) .execute();
  const read = opts.signal
    ? (async () => run<T>(conn, sql, params, { signal: opts.signal, prepare: opts.prepare }))()
    : conn.unsafe(sql, params as Parameters<typeof conn.unsafe>[1], { prepare: opts.prepare ?? true }).execute() as unknown as Promise<T[]>;
  const reset = () => conn.unsafe(setSql, [previous.map(r => r.name), previous.map(r => r.value ?? VECTOR_SETTING_DEFAULTS[r.name] ?? 'on')]).execute();
  const restore = opts.signal ? read.then(reset, reset) : reset();
  const settled = await Promise.allSettled([set, read, restore]);
  for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
  return (settled[1] as PromiseFulfilledResult<T[]>).value;
}
