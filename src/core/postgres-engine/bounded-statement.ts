/**
 * #6278: `executeRaw` with `timeoutMs` on Postgres. The session's
 * `statement_timeout` is a startup parameter a transaction-mode pooler drops,
 * so a preparation read outside the publication transaction had no
 * server-side bound and a relation lock held elsewhere pinned its connection
 * for as long as the lock lasted. A reserved connection runs `BEGIN; SET LOCAL
 * statement_timeout` (`BEGIN READ WRITE`, #7183), the statement and `COMMIT` as one pipelined round trip:
 * the pooler pins the transaction to one server connection, `SET LOCAL` ends
 * with it, and a statement past the bound ends server-side with 57014 (a lock
 * wait counts toward it). `COMMIT` after a failed statement is a rollback,
 * never an error of its own. `signal` covers the wait for a free
 * connection (a saturated pool must not hold the bound off); the statement
 * itself ends at the bound or, when `signal` aborts after the connection was
 * reserved, by a cancel request: the call then rejects at once with an
 * `AbortError` and the connection is discarded, so a socket or pooler that
 * stopped answering never keeps it reserved (#8155). A write ended this way may
 * have committed: its outcome is unknown. With `deadlineAt` the
 * bound is the time left after the connection was reserved (#6696 B1).
 *
 * `jitOff` adds `SET LOCAL jit = off` to the same envelope (see
 * jit-off-statement.ts). A non-locking read-only `jitOff` statement without
 * `timeoutMs` opens `BEGIN READ ONLY` so hot standbys and read replicas work
 * without 0A000 recovery refusals; if a user-defined function invoked from a
 * `SELECT` still refuses with SQLSTATE `25006` on a writable primary, the
 * aborted read-only transaction rolls back cleanly and retries once under
 * `BEGIN READ WRITE`. Without `timeoutMs` there is no bound, and a signalled
 * statement runs through `run` (the engine's `runUnsafe`), so `signal` still
 * cancels it in flight as it would a plain `executeRaw`; its `COMMIT` follows
 * the statement instead of riding in the same round trip, with a bounded
 * post-abort discard fallback if `BEGIN` or `COMMIT` stalls on a dead socket.
 */
import type postgres from '#postgres';
import { reserveWithCancellation } from './cancellation.ts';
import { isReadOnlyTransactionError, READ_WRITE_BEGIN } from './read-write-transactions.ts';
import type { CheckoutGauge } from '../pool-gauge.ts';
import { ReadDeadlineError } from '../read-deadline.ts';
import { holdSearchConnection } from '../search/connection-budget.ts';

type Sql = ReturnType<typeof postgres>;
type ReadGauge = Pick<CheckoutGauge, 'acquire' | 'release' | 'checkedOut'>;
export type RunStatement = <T>(conn: Sql, sql: string, params: unknown[] | undefined, opts: { signal?: AbortSignal; prepare?: boolean }) => Promise<T[]>;

const DEFAULT_BOUNDED_SETTLE_MS = 2_000;
const PLAIN_READ_START = /^\s*(?:\(\s*)*(?:SELECT|WITH|VALUES|TABLE|SHOW)\b/i;
const UNSAFE_FOR_READ_ONLY = /\b(?:INSERT|UPDATE|DELETE|MERGE|INTO|TRUNCATE|COPY|LOCK|CALL|DO|CREATE|ALTER|DROP|GRANT|REVOKE|VACUUM|ANALYZE|CLUSTER|REINDEX|REFRESH|LISTEN|NOTIFY|UNLISTEN|PREPARE|EXECUTE|DEALLOCATE|SET|RESET|DISCARD|CHECKPOINT|COMMENT|SECURITY|IMPORT|LOAD|FOR\s+(?:NO\s+KEY\s+|KEY\s+)?(?:UPDATE|SHARE)|NEXTVAL|SETVAL|CURRVAL|LASTVAL|SET_CONFIG|PG_NOTIFY|PG_ADVISORY\w*|PG_TRY_ADVISORY\w*|PG_RELOAD_CONF|PG_ROTATE_LOGFILE|PG_TERMINATE_BACKEND|PG_CANCEL_BACKEND|TXID_CURRENT|PG_CURRENT_XACT_ID|LO_\w+|DBLINK\w*|PG_STAT_RESET\w*|PG_SWITCH_WAL|PG_CREATE_\w+|PG_DROP_\w+|PG_LOGICAL_\w+|PG_REPLICATION_\w+)\b/i;
const UNSAFE_QUOTED_FUNC = /^(?:nextval|setval|currval|lastval|set_config|pg_notify|pg_advisory\w*|pg_try_advisory\w*|pg_reload_conf|pg_rotate_logfile|pg_terminate_backend|pg_cancel_backend|txid_current|pg_current_xact_id|lo_\w+|dblink\w*|pg_stat_reset\w*|pg_switch_wal|pg_create_\w+|pg_drop_\w+|pg_logical_\w+|pg_replication_\w+)$/i;

function boundedSettleMs(override?: number): number {
  return override ?? DEFAULT_BOUNDED_SETTLE_MS;
}

function isIdentChar(ch: string): boolean {
  return ch.length > 0 && (ch.charCodeAt(0) > 127 || /[A-Za-z0-9_$]/.test(ch));
}

function stripSqlCommentsAndLiterals(sql: string): string | null {
  let out = '';
  for (let i = 0; i < sql.length;) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
      if (depth > 0) return null;
      out += ' ';
      continue;
    }
    if (ch === "'") {
      const prev = i > 0 ? sql[i - 1]! : '';
      const prev2 = i > 1 ? sql[i - 2]! : '';
      const prev3 = i > 2 ? sql[i - 3]! : '';
      if (prev === '&' && (prev2 === 'u' || prev2 === 'U') && !isIdentChar(prev3)) return null;
      const escaped = (prev === 'e' || prev === 'E') && !isIdentChar(prev2);
      if (escaped && out.length > 0) out = out.slice(0, -1);
      i++;
      let closed = false;
      while (i < sql.length) {
        if (escaped && sql[i] === '\\' && i + 1 < sql.length) { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      if (escaped) {
        // Fail closed on PostgreSQL multi-line E'...' literal continuations separated by newlines/comments.
        let j = i;
        let sawLineBreak = false;
        while (j < sql.length) {
          const c = sql[j]!;
          if (c === '\n' || c === '\r') { sawLineBreak = true; j++; continue; }
          if (c === ' ' || c === '\t' || c === '\f') { j++; continue; }
          if (c === '-' && sql[j + 1] === '-') {
            j += 2;
            while (j < sql.length && sql[j] !== '\n' && sql[j] !== '\r') j++;
            continue;
          }
          if (c === '/' && sql[j + 1] === '*') {
            let depth = 1;
            j += 2;
            while (j < sql.length && depth > 0) {
              if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; }
              else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; }
              else j++;
            }
            if (depth > 0) return null;
            continue;
          }
          break;
        }
        if (sawLineBreak && sql[j] === "'") return null;
      }
      out += ' ';
      continue;
    }
    if (ch === '"') {
      const prev = i > 0 ? sql[i - 1]! : '';
      const prev2 = i > 1 ? sql[i - 2]! : '';
      const prev3 = i > 2 ? sql[i - 3]! : '';
      if (prev === '&' && (prev2 === 'u' || prev2 === 'U') && !isIdentChar(prev3)) return null;
      let end = i + 1;
      let closed = false;
      while (end < sql.length) {
        if (sql[end] === '"') {
          if (sql[end + 1] === '"') { end += 2; continue; }
          end++;
          closed = true;
          break;
        }
        end++;
      }
      if (!closed) return null;
      const unquoted = sql.slice(i + 1, end - 1).replace(/""/g, '"');
      if (UNSAFE_QUOTED_FUNC.test(unquoted)) return null;
      out += ' ';
      i = end;
      continue;
    }
    if (ch === '$') {
      const prev = i > 0 ? sql[i - 1]! : '';
      if (!isIdentChar(prev)) {
        const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
        if (tagMatch) {
          const tag = tagMatch[0];
          const end = sql.indexOf(tag, i + tag.length);
          if (end < 0) return null;
          i = end + tag.length;
          out += ' ';
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** `sql` without comments and literals when it is one plain read, safe inside BEGIN READ ONLY (no write, no lock, no second statement); null when that is not certain. */
export function plainReadText(sql: string): string | null {
  const stripped = stripSqlCommentsAndLiterals(sql);
  if (stripped === null) return null;
  const body = stripped.replace(/;\s*$/, '');
  if (body.includes(';')) return null;
  return PLAIN_READ_START.test(body) && !UNSAFE_FOR_READ_ONLY.test(body) ? body : null;
}

// engine-sql-ok: transaction control around a caller's statement (BEGIN / SET LOCAL statement_timeout / SET LOCAL jit / COMMIT), no storage-domain SQL
export async function runBoundedStatement<T>(conn: Sql, sql: string, params: unknown[] | undefined,
  opts: { timeoutMs?: number; deadlineAt?: number; signal?: AbortSignal; jitOff?: boolean; prepare?: boolean; pipeline?: boolean }, onReserved: () => void, run?: RunStatement, settleMs?: number): Promise<T[]> {
  const reserved = opts.signal ? await reserveWithCancellation(reserve => conn.reserve(reserve), opts.signal) : await conn.reserve();
  onReserved();
  const settings = opts.jitOff ? ['SET LOCAL jit = off'] : [];
  if (opts.timeoutMs !== undefined) {
    // #6696 B1: an absolute deadline is re-read after the pool wait, so time spent waiting for a connection is not granted again.
    const ms = Math.max(1, Math.ceil(opts.deadlineAt !== undefined ? Math.min(opts.timeoutMs, opts.deadlineAt - Date.now()) : opts.timeoutMs));
    settings.push(`SET LOCAL statement_timeout = ${ms}`);
  }
  let discarded = false;
  const runOnce = async (readOnly: boolean, verifyOpenFirst = false): Promise<PromiseSettledResult<unknown>[]> => {
    let onAbort: (() => void) | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const open = reserved.unsafe([readOnly ? 'BEGIN READ ONLY' : READ_WRITE_BEGIN, ...settings].join('; ')).simple().execute();
      if (verifyOpenFirst) {
        const openDone = Promise.resolve(open).then(() => null, (e: unknown) => e);
        const openErr = opts.signal
          ? await Promise.race([openDone, new Promise<never>((_, reject) => {
            const abortOpen = () => { discarded = true; reserved.discard(); reject(new DOMException('aborted', 'AbortError')); };
            if (opts.signal!.aborted) abortOpen();
            else { onAbort = abortOpen; opts.signal!.addEventListener('abort', abortOpen, { once: true }); }
          })])
          : await openDone;
        if (onAbort) { opts.signal?.removeEventListener('abort', onAbort); onAbort = undefined; }
        if (openErr) return [{ status: 'rejected', reason: openErr }, { status: 'fulfilled', value: [] }, { status: 'fulfilled', value: [] }];
      }
      // An explicit-signal statement (pipeline !== true) is issued through `run` (cancelFence), which awaits the query
      // and so enqueues it a microtask later than `execute()` would: COMMIT then waits for it to settle instead of
      // riding in the same round trip. Ambient requestSignal() callers set pipeline: true to keep 1-RTT pipelining
      // while retiring the exclusively reserved connection on abort (#8155).
      const cancellable = opts.timeoutMs === undefined && Boolean(opts.signal) && !opts.pipeline && Boolean(run);
      const read = cancellable
        ? (async () => run!<T>(reserved as unknown as Sql, sql, params, { signal: opts.signal, prepare: opts.prepare }))()
        : reserved.unsafe(sql, params as Parameters<typeof reserved.unsafe>[1], { prepare: opts.prepare ?? true }).execute();
      const commit = (): Promise<unknown> => (discarded ? Promise.resolve() : reserved.unsafe('COMMIT').execute() as unknown as Promise<unknown>);
      const close = cancellable ? read.then(commit, commit) : commit();
      const statement = Promise.allSettled([verifyOpenFirst ? Promise.resolve() : open, read, close]);
      if (!opts.signal) return await statement;
      if (!cancellable) {
        return await Promise.race([statement, new Promise<never>((_, reject) => {
          onAbort = () => {
            discarded = true;
            try { void Promise.resolve((read as { cancel?: () => unknown }).cancel?.()).catch(() => {}); } catch { /* the discard below still retires it */ }
            reserved.discard();
            reject(new DOMException('aborted', 'AbortError'));
          };
          if (opts.signal!.aborted) onAbort();
          else opts.signal!.addEventListener('abort', onAbort, { once: true });
        })]);
      }
      return await Promise.race([statement, new Promise<never>((_, reject) => {
        const ms = boundedSettleMs(settleMs);
        onAbort = () => {
          if (settleTimer) return;
          settleTimer = setTimeout(() => {
            discarded = true;
            reserved.discard();
            reject(new DOMException('aborted', 'AbortError'));
          }, ms);
          (settleTimer as { unref?: () => void }).unref?.();
        };
        if (opts.signal!.aborted) onAbort();
        else opts.signal!.addEventListener('abort', onAbort, { once: true });
      })]);
    } finally {
      if (settleTimer) clearTimeout(settleTimer);
      if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
    }
  };
  try {
    const readOnly = Boolean(opts.jitOff && opts.timeoutMs === undefined && plainReadText(sql) !== null);
    const settled = await runOnce(readOnly);
    if (readOnly && settled[0]!.status === 'fulfilled' && settled[1]!.status === 'rejected' && settled[2]!.status === 'fulfilled' && !discarded && !opts.signal?.aborted && isReadOnlyTransactionError(settled[1]!.reason)) {
      const firstErr = settled[1]!.reason;
      const retried = await runOnce(false, true);
      if (retried[0]!.status === 'rejected' && (retried[0]!.reason as { code?: unknown } | null)?.code === '0A000') throw firstErr;
      for (const outcome of retried) if (outcome.status === 'rejected') throw outcome.reason;
      return (retried[1] as PromiseFulfilledResult<unknown>).value as T[];
    }
    for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
    return (settled[1] as PromiseFulfilledResult<unknown>).value as T[];
  } finally {
    if (!discarded) reserved.release();
  }
}

/**
 * #6318: an engine read issued for a bounded preparation (read-deadline.ts) that would otherwise run on the shared pool
 * in autocommit. It runs on one reserved connection as `BEGIN READ ONLY; SET LOCAL statement_timeout = <time left>`
 * (one simple statement), the read's own statements and `COMMIT`, pipelined: the server ends a read still waiting on
 * a lock at the deadline (57014), through a transaction-mode pooler, and the answer returns without waiting for
 * COMMIT's round trip. A failed read leaves the transaction aborted, and COMMIT then rolls it back.
 * #8651: the deadline also ends the wait for a free connection; a read whose deadline passed before it had one is
 * never sent (`ReadDeadlineError`). A COMMIT still unsettled at the deadline, and at least `settleMs` after it was
 * sent, has its connection discarded so the connection and its gauge slot come back.
 * `signal` (the preparation's cancellation, read-deadline.ts) also ends the wait for a connection, and an abort after the
 * connection was reserved rejects at once with an `AbortError` and discards it (#8155): a socket or pooler that stopped
 * answering never keeps the read, or the connection, past the budget.
 * `jitOff` adds `SET LOCAL jit = off` to the opening statement (jit-off-statement.ts says when compiling costs more than the read).
 */
// engine-sql-ok: transaction control around a caller's read (BEGIN READ ONLY / SET LOCAL jit / SET LOCAL statement_timeout / COMMIT), no storage-domain SQL
export function runDeadlineRead<T>(conn: Sql, deadlineAt: number | undefined, run: (tx: Sql) => Promise<T>, gauge: ReadGauge, settleMs: number, signal?: AbortSignal, jitOff = false): Promise<T> {
  if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) return Promise.reject(new ReadDeadlineError());
  return new Promise<T>((resolve, reject) => {
    let settledCaller = false;
    const answer = (value: T) => { if (!settledCaller) { settledCaller = true; resolve(value); } };
    const fail = (err: unknown) => { if (!settledCaller) { settledCaller = true; reject(err); } };
    const expiry = deadlineAt !== undefined ? new AbortController() : undefined;
    const timer = expiry && deadlineAt !== undefined ? setTimeout(() => expiry.abort(), deadlineAt - Date.now()) : undefined;
    const waitSignal = expiry && signal ? AbortSignal.any([expiry.signal, signal]) : expiry?.signal ?? signal;
    void holdSearchConnection(async () => {
      let reserved: postgres.ReservedSql;
      gauge.acquire('reserved');
      try {
        reserved = waitSignal ? await reserveWithCancellation(reserve => conn.reserve(reserve), waitSignal) : await conn.reserve();
      } catch (error) {
        gauge.release('reserved');
        if (signal?.aborted) throw error;
        throw expiry?.signal.aborted ? new ReadDeadlineError() : error;
      } finally { if (timer) clearTimeout(timer); }
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        reserved.release();
        gauge.release('reserved');
        throw new ReadDeadlineError();
      }
      gauge.checkedOut();
      const openSql = ['BEGIN READ ONLY', ...(jitOff ? ['SET LOCAL jit = off'] : []), ...(deadlineAt !== undefined ? [`SET LOCAL statement_timeout = ${Math.max(1, Math.ceil(deadlineAt - Date.now()))}`] : [])].join('; ');
      const opened = reserved.unsafe(openSql).simple().execute().then(() => undefined, (error: unknown) => error);
      let discarded = false;
      let cancelDone: Promise<void> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const read = (async () => {
          const result = await run(reserved as unknown as Sql);
          const failed = await opened;
          if (failed) throw failed;
          return result;
        })();
        let value: T;
        if (signal) {
          read.catch(() => {});
          value = await Promise.race([read, new Promise<never>((_, rej) => {
            onAbort = () => {
              discarded = true;
              const cancelAndDiscard = (reserved as { cancelAndDiscard?: (o?: { timeout?: number }) => Promise<void> }).cancelAndDiscard;
              cancelDone = typeof cancelAndDiscard === 'function'
                ? cancelAndDiscard({ timeout: settleMs }).catch(() => {}).finally(() => gauge.release('reserved'))
                : (reserved.discard(), gauge.release('reserved'), Promise.resolve());
              rej(new DOMException('aborted', 'AbortError'));
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          })]);
        } else {
          value = await read;
        }
        answer(value);
      } catch (err) {
        fail(err);
      } finally {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        if (discarded) await cancelDone;
        else await settleCommit(reserved, gauge, deadlineAt, settleMs);
      }
    }, waitSignal).catch((error) => {
      if (timer) clearTimeout(timer);
      if (signal?.aborted) fail(error);
      else fail(expiry?.signal.aborted ? new ReadDeadlineError() : error);
    });
  });
}

/** Sends the read's trailing COMMIT; resolves once the connection and gauge slot are returned (or discarded on timeout). */
function settleCommit(reserved: postgres.ReservedSql, gauge: ReadGauge, deadlineAt: number | undefined, settleMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(stuck);
      reserved.release();
      gauge.release('reserved');
      resolve();
    };
    const stuck = setTimeout(() => { reserved.discard(); settle(); }, deadlineAt !== undefined ? Math.max(deadlineAt - Date.now(), settleMs) : settleMs);
    stuck.unref?.();
    void reserved.unsafe('COMMIT').execute().then(settle, settle);
  });
}

