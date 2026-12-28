/**
 * `executeRaw(sql, params, { jitOff: true })` on Postgres (LHF wave 2 item 1).
 *
 * Some short reads outside the search transactions (the typed-search type
 * check) cost more than `jit_above_cost`, and Postgres then compiles them
 * with LLVM on every call: half a second of compilation for a sub-millisecond
 * read. The wrapper costs round trips, so it runs only where it pays:
 *
 * - Outside a transaction, the server's `jit` setting is read once per pool.
 *   Only a settled probe result is cached; an in-flight probe is bounded by a
 *   short timeout and evicted from `inflight` if all waiters abort (never
 *   sending an unfenced `CancelRequest` on the shared pool, preserving #5466),
 *   failing safe to `true` while still caching a late valid answer so a slow
 *   cold pool converges without re-probing. With JIT off the statement runs as
 *   a plain `executeRaw`; with JIT on it runs in the pipelined 1-RTT envelope
 *   of bounded-statement.ts (`BEGIN READ ONLY; SET LOCAL jit = off` for plain
 *   reads, the statement, `COMMIT`), keeping `timeoutMs`/`deadlineAt`, ambient
 *   request cancellation, explicit abort signals, and the checkout gauge.
 * - Inside a caller's transaction, concurrent `jitOff` calls on the same handle
 *   serialize so `SET LOCAL jit = off` and its restore cannot interleave. The
 *   caller's own value is read, and when it is on, `SET LOCAL jit = off`, the
 *   statement and the restore of the caller's value are pipelined (a signalled
 *   statement's restore follows it, with a bounded post-abort discard fallback).
 *   A failed statement aborts the caller's transaction as a plain `executeRaw`
 *   would, so nothing is left to restore.
 *
 * `SET LOCAL` never leaks past the transaction, so a transaction-mode pooler
 * never hands a JIT-off session to another client. PGLite has no JIT
 * provider and ignores the option.
 */
import type postgres from '#postgres';
import type { ReservedConnection } from '../engine.ts';
import { requestSignal } from '../request-signal.ts';
import { runBoundedStatement, type RunStatement } from './bounded-statement.ts';

type Sql = ReturnType<typeof postgres>;

interface InflightJitProbe {
  readonly promise: Promise<boolean>;
  waiters: number;
  settled: boolean;
  evict: () => void;
}

interface PoolJitState {
  settled?: boolean;
  inflight?: InflightJitProbe;
  nestedTurn?: Promise<void>;
}

const DEFAULT_JIT_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_NESTED_SETTLE_MS = 2_000;

const serverJit = new WeakMap<object, PoolJitState>();

function stateFor(conn: object): PoolJitState {
  let state = serverJit.get(conn);
  if (!state) {
    state = {};
    serverJit.set(conn, state);
  }
  return state;
}

/** Combine an explicit caller AbortSignal with the ambient MCP/warm-CLI request signal, if any. */
export function combineRequestSignal(signal?: AbortSignal): AbortSignal | undefined {
  const req = requestSignal();
  return signal && req ? AbortSignal.any([signal, req]) : signal ?? req;
}

/** Whether a statement on this pool needs the JIT-off envelope; a failed or timed-out probe counts as on without poisoning the cache. */
// engine-sql-ok: jit is a Postgres server setting; PGLite has no JIT provider
export function needsJitOff(pool: Sql, nested: boolean, signal?: AbortSignal, probeTimeoutMs = DEFAULT_JIT_PROBE_TIMEOUT_MS): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
  if (nested) return Promise.resolve(true);
  const state = stateFor(pool);
  if (state.settled !== undefined) return Promise.resolve(state.settled);
  let entry = state.inflight;
  if (!entry) {
    let resolveEntry!: (value: boolean) => void;
    const promise = new Promise<boolean>((resolve) => { resolveEntry = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: boolean, cache: boolean) => {
      if (cache && state.settled === undefined) state.settled = value;
      if (created.settled) return;
      created.settled = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (state.inflight === created) state.inflight = undefined;
      resolveEntry(value);
    };
    const evict = () => {
      // Never call raw.cancel() on an unreserved pool.unsafe query (#5466/#5560): ReadyForQuery returns
      // the connection immediately to the LIFO pool, so a late out-of-band CancelRequest could kill a successor query.
      finish(true, false);
    };
    const created: InflightJitProbe = { promise, waiters: 0, settled: false, evict };
    entry = created;
    state.inflight = created;
    timer = setTimeout(evict, probeTimeoutMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      const raw = pool.unsafe(`SELECT current_setting('jit') AS jit`);
      void Promise.resolve(raw).then(
        (rows) => {
          const jit = ((rows as Array<{ jit?: string }>)[0])?.jit;
          if (jit === 'on' || jit === 'off') finish(jit !== 'off', true);
          else finish(true, false);
        },
        () => finish(true, false),
      );
    } catch {
      finish(true, false);
    }
  }
  const active = entry;
  active.waiters += 1;
  if (!signal) {
    return active.promise.finally(() => { active.waiters = Math.max(0, active.waiters - 1); });
  }
  return new Promise<boolean>((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      active.waiters = Math.max(0, active.waiters - 1);
    };
    const onAbort = () => {
      cleanup();
      if (active.waiters === 0 && !active.settled) active.evict();
      reject(new DOMException('aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    active.promise.then(
      (v) => { if (done) return; cleanup(); resolve(v); },
      (e) => { if (done) return; cleanup(); reject(e); },
    );
  });
}

function awaitWithSignal(wait: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return wait;
  if (signal.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      reject(new DOMException('aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    wait.then(
      () => { if (done) return; done = true; signal.removeEventListener('abort', onAbort); resolve(); },
      () => { if (done) return; done = true; signal.removeEventListener('abort', onAbort); resolve(); },
    );
  });
}

// engine-sql-ok: jit is a Postgres server setting; PGLite has no JIT provider
export async function runJitOffStatement<T>(conn: Sql, nested: boolean, sql: string, params: unknown[] | undefined,
  opts: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number; prepare?: boolean; pipeline?: boolean }, run: RunStatement, onReserved: () => void, settleMs = DEFAULT_NESTED_SETTLE_MS): Promise<T[]> {
  if (!nested) return runBoundedStatement<T>(conn, sql, params, { ...opts, jitOff: true }, onReserved, run, settleMs);
  if (opts.signal?.aborted) throw new DOMException('aborted', 'AbortError');
  const state = stateFor(conn);
  while (state.nestedTurn) {
    await awaitWithSignal(state.nestedTurn, opts.signal);
    if (opts.signal?.aborted) throw new DOMException('aborted', 'AbortError');
  }
  let releaseTurn!: () => void;
  const turn = new Promise<void>((resolve) => { releaseTurn = resolve; });
  state.nestedTurn = turn;
  try {
    const [current] = opts.signal
      ? await run<{ jit: string }>(conn, `SELECT current_setting('jit') AS jit`, undefined, { signal: opts.signal })
      : await conn.unsafe(`SELECT current_setting('jit') AS jit`) as unknown as Array<{ jit: string }>;
    if (opts.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    if (current?.jit === 'off') return await run<T>(conn, sql, params, { signal: opts.signal, prepare: opts.prepare });
    const set = conn.unsafe('SET LOCAL jit = off').execute();
    // As in bounded-statement.ts: a signalled statement goes through `run`, which enqueues it a microtask late, so the restore waits for it.
    const read = opts.signal
      ? (async () => run<T>(conn, sql, params, { signal: opts.signal, prepare: opts.prepare }))()
      : conn.unsafe(sql, params as Parameters<typeof conn.unsafe>[1], { prepare: opts.prepare ?? true }).execute() as unknown as Promise<T[]>;
    const reset = () => conn.unsafe(`SELECT set_config('jit', $1, true)`, [current!.jit]).execute();
    const restore = opts.signal ? read.then(reset, reset) : reset();
    const statement = Promise.allSettled([set, read, restore]);
    let onAbort: (() => void) | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const settled = opts.signal
        ? await Promise.race([statement, new Promise<never>((_, reject) => {
          onAbort = () => {
            if (settleTimer) return;
            settleTimer = setTimeout(() => {
              // silent-read-ok: best-effort connection discard after full cancel settle window before rejecting AbortError
              try { (conn as { discard?: () => void }).discard?.(); } catch { /* best-effort discard */ }
              reject(new DOMException('aborted', 'AbortError'));
            }, settleMs);
            (settleTimer as { unref?: () => void }).unref?.();
          };
          if (opts.signal!.aborted) onAbort();
          else opts.signal!.addEventListener('abort', onAbort, { once: true });
        })])
        : await statement;
      for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
      return (settled[1] as PromiseFulfilledResult<T[]>).value;
    } finally {
      if (settleTimer) clearTimeout(settleTimer);
      if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    if (state.nestedTurn === turn) state.nestedTurn = undefined;
    releaseTurn();
  }
}

/**
 * A read on the consumer's reserved lane with JIT off (#13704). The idle check costs more than `jit_optimize_above_cost` once
 * tens of thousands of effects wait, and Postgres then compiled it for 5 s to run it for 8 ms. The three statements are sent
 * together, so the lane pays one round trip; the promise settles after `COMMIT`, which rolls a failed read back. `timeoutMs`
 * bounds the read on the server (transaction-local `statement_timeout`): a reserved query cannot be cancelled from here, so
 * without it a lock another session holds keeps the statement and its connection until the lock drops.
 */
// engine-sql-ok: jit is a Postgres server setting; PGLite has no JIT provider
export async function readReservedJitOff<T>(lane: ReservedConnection, sql: string, params: unknown[], timeoutMs?: number): Promise<T[]> {
  const open = `BEGIN READ ONLY; SET LOCAL jit = off${timeoutMs === undefined ? '' : `; SET LOCAL statement_timeout = ${Math.max(1, Math.ceil(timeoutMs))}`}`;
  const [opened, read, close] = await Promise.allSettled([
    lane.executeRaw(open), lane.executeRaw<T>(sql, params), lane.executeRaw('COMMIT'),
  ]);
  if (opened.status === 'rejected') throw opened.reason;
  if (read.status === 'rejected') throw read.reason;
  if (close.status === 'rejected') throw close.reason;
  return read.value;
}
