/**
 * Postgres dialect adapter for the engine-sql executor (refactor wave 1, W1 / A4).
 *
 * Wraps one postgres.js handle: the engine's pool (`this.sql`) or a
 * transaction / savepoint handle. `PostgresEngine#engineSql` builds a fresh
 * adapter over `this.sql` on every access (EO1).
 *
 * Driver options (EO2 / EO6 / EO9):
 *   query / run   statements converted from master's tagged templates go
 *                 through `runUnsafe(conn, sql, params, { signal?, prepare:
 *                 true, simple: false })`. postgres.js ANDs the per-call
 *                 `prepare` with the connection option, so direct Postgres keeps
 *                 named prepared statements and PgBouncer (connection
 *                 `prepare: false`) stays unprepared; `simple: false` keeps a
 *                 zero-parameter statement on the extended protocol, exactly
 *                 like a tagged template. No `checkoutGauge` accounting, like
 *                 tagged calls.
 *   executeRaw    master's `engine.executeRaw` path: the `raw` gauge around
 *                 `runUnsafe` with default options.
 *   unsafe        master's direct `conn.unsafe(sql, params)` (default options,
 *                 no gauge). On the pool, a 25006 refusal runs once more in
 *                 BEGIN READ WRITE, as the engine's `runUnsafe` does (#7183).
 */

import type postgres from '#postgres';
import type { CheckoutGauge } from '../pool-gauge.ts';
import { renderFragment, type SqlFragment } from './fragment.ts';
import { readWriteTransactions, retryReadOnlyAutocommit } from '../postgres-engine/read-write-transactions.ts';
import { combineRequestSignal, needsJitOff, runJitOffStatement } from '../postgres-engine/jit-off-statement.ts';
import { carriesPageRule } from '../postgres-engine/page-rule-jit.ts';
import { requestSignal, throwIfRequestAborted } from '../request-signal.ts';
import { holdSearchConnection } from '../search/connection-budget.ts';
import {
  isJsonbParam,
  throwIfAborted,
  type DialectCapabilities,
  type ExecResult,
  type QueryOpts,
  type RawQueryOpts,
  type Row,
  type SqlExecutor,
} from './executor.ts';

type PgConn = ReturnType<typeof postgres>;

export interface RunUnsafeOpts {
  signal?: AbortSignal;
  prepare?: boolean;
  simple?: boolean;
}

/** `PostgresEngine#runUnsafe`, bound by the engine (it owns cancellation + reservation). */
export type RunUnsafe = <T>(conn: PgConn, sql: string, params?: unknown[], opts?: RunUnsafeOpts) => Promise<T[]>;

export interface PostgresExecutorDeps {
  readonly runUnsafe: RunUnsafe;
  readonly gauge: Pick<CheckoutGauge, 'acquire' | 'release'> & Partial<Pick<CheckoutGauge, 'checkedOut'>>;
  readonly inTransaction?: boolean;
  readonly settleMs?: () => number;
}

export const POSTGRES_CAPABILITIES: DialectCapabilities = {
  maxBindParamsPerStatement: 65_533,
  transactionAdvisoryLocks: true,
  probesEmbeddingCast: true,
};

function bind(conn: PgConn, params: readonly unknown[] | undefined): unknown[] {
  if (!params) return [];
  return params.map((p) => (isJsonbParam(p) ? conn.json(p.value as postgres.JSONValue) : p));
}

function envelope<R>(result: unknown): ExecResult<R> {
  return { rows: result as R[], affectedRows: (result as { count?: number }).count ?? 0 };
}

export function postgresExecutor(conn: PgConn, deps: PostgresExecutorDeps): SqlExecutor {
  const nested = Boolean(deps.inTransaction) || typeof (conn as { reserve?: unknown }).reserve !== 'function';
  const query = async <R = Row>(sql: string, params?: readonly unknown[], opts?: QueryOpts): Promise<ExecResult<R>> =>
    envelope<R>(opts?.jitOff ?? (!nested && carriesPageRule(sql))
      ? await executeRaw<R>(sql, bind(conn, params), { signal: opts?.signal, jitOff: true })
      : await deps.runUnsafe<R>(conn, sql, bind(conn, params), { signal: opts?.signal, prepare: true, simple: false }));
  const executeRaw = async <R = Row>(sql: string, params?: unknown[], opts?: RawQueryOpts): Promise<R[]> => {
    throwIfAborted(opts);
    if (!nested && opts?.jitOff === undefined && carriesPageRule(sql)) opts = { ...opts, jitOff: true };
    if (opts?.jitOff) throwIfRequestAborted();
    deps.gauge.acquire('raw');
    try {
      if (opts?.jitOff) {
        const signal = nested ? opts.signal : combineRequestSignal(opts.signal);
        const callOpts = signal === opts.signal ? opts : { ...opts, signal, pipeline: !opts.signal };
        return await holdSearchConnection(async () => {
          if (await needsJitOff(conn, nested, signal)) return await runJitOffStatement<R>(conn, nested, sql, params, callOpts, (c, s, p, o) => deps.runUnsafe(c, s, p, o), () => deps.gauge.checkedOut?.(), deps.settleMs?.());
          if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
          return await deps.runUnsafe<R>(conn, sql, params, opts);
        }, signal);
      }
      return await deps.runUnsafe<R>(conn, sql, params, opts);
    } finally {
      deps.gauge.release('raw');
    }
  };
  return {
    dialect: 'postgres',
    capabilities: POSTGRES_CAPABILITIES,
    query,
    async run<R = Row>(fragment: SqlFragment, opts?: QueryOpts) {
      const { text, params } = renderFragment(fragment);
      return query<R>(text, params, opts);
    },
    executeRaw,
    async unsafe<R = Row>(sql: string, params: readonly unknown[]) {
      const bound = bind(conn, params) as never[];
      return envelope<R>(await retryReadOnlyAutocommit(conn, async c => await (requestSignal() ? c.unsafe(sql, bound, { cancelFence: true }) : c.unsafe(sql, bound))));
    },
    transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return readWriteTransactions(conn).begin((tx) => fn(postgresExecutor(tx as unknown as PgConn, { ...deps, inTransaction: true }))) as Promise<T>;
    },
  };
}
