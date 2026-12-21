/**
 * Dedicated session-scoped Postgres DDL connection helper (B2 / HALFVEC-289839).
 *
 * Routes long-running concurrent DDL and session advisory locks through
 * `ConnectionManager.openDedicatedDdlClient()` (mirroring `chunk-fts-builder.ts`)
 * so they:
 *   1. NEVER multiplex over a transaction-mode pooler (`prepare === false`) —
 *      even in `short_lived` dual-pool mode where `withReservedConnection` can
 *      fall back to `this.sql`, or when the direct pool kill-switch is active.
 *   2. NEVER contend with or deadlock a `GBRAIN_POOL_SIZE=1` read pool or
 *      1-slot `ddl()` pool, keeping heartbeats and `pg_cancel_backend` free.
 *   3. Fail closed (`{ supported: false, reason: 'transaction_pooler_unsupported' }`)
 *      whenever only a transaction-mode pooler is available.
 */
import type { BrainEngine, ReservedConnection } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

interface DedicatedReservedConn {
  unsafe: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => PromiseLike<Iterable<R>>;
  release: () => void;
}

interface DedicatedDdlPool {
  options?: { prepare?: boolean };
  reserve: () => Promise<DedicatedReservedConn>;
  unsafe?: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => PromiseLike<Iterable<R>>;
}

interface DedicatedDdlClient {
  sql: DedicatedDdlPool;
  close: () => Promise<void>;
  startupWorkMem?: boolean;
}

interface ConnectionManagerLike {
  openDedicatedDdlClient?: (opts?: { skipStartupWorkMem?: boolean }) => Promise<DedicatedDdlClient | null>;
  ddl?: () => Promise<DedicatedDdlPool>;
  isDualPoolActive?: () => boolean;
  hasDirectDdlRoute?: () => boolean;
  isKillSwitchActive?: () => boolean;
}

export type SessionDdlResult<T> =
  | { supported: true; value: T }
  | { supported: false; reason: 'transaction_pooler_unsupported' };

/** True when a Postgres engine uses a transaction-mode pooler (prepare === false) with no active direct DDL route. */
export function isTransactionModePostgresPool(engine: unknown): boolean {
  if (!engine || typeof engine !== 'object') return false;
  const e = engine as {
    connectionManager?: ConnectionManagerLike;
    sql?: { options?: { prepare?: boolean } };
  };
  const cm = e.connectionManager;
  if (cm && !cm.isKillSwitchActive?.() && (cm.isDualPoolActive?.() || cm.hasDirectDdlRoute?.())) {
    return false;
  }
  try {
    return e.sql?.options?.prepare === false;
  } catch (err) { // silent-read-ok: disconnected PostgresEngine getter throws before connect
    rethrowCapabilityRefusal(err);
    return false;
  }
}

/**
 * Execute `fn` on a guaranteed session-scoped Postgres DDL connection.
 * Prefers `ConnectionManager.openDedicatedDdlClient()` and fails closed with
 * `{ supported: false, reason: 'transaction_pooler_unsupported' }` whenever
 * only a transaction-mode pooler (`prepare === false`) is available.
 */
// engine-sql-ok: Postgres-only dedicated DDL client lifecycle + pg_backend_pid/pg_cancel_backend cancellation
export async function withSessionDdlConnection<T>(
  engine: BrainEngine,
  fn: (conn: ReservedConnection) => Promise<T>,
  opts: { signal?: AbortSignal } = {},
): Promise<SessionDdlResult<T>> {
  if (opts.signal?.aborted) {
    throw new DOMException('aborted', 'AbortError');
  }
  const pg = engine as unknown as {
    connectionManager?: ConnectionManagerLike;
    sql?: DedicatedDdlPool;
  };
  const cm = pg.connectionManager;

  if (cm && typeof cm.openDedicatedDdlClient === 'function') {
    const dedicated = await cm.openDedicatedDdlClient({ skipStartupWorkMem: true });
    if (!dedicated || dedicated.sql.options?.prepare === false) {
      if (dedicated) {
        await dedicated.close().catch(() => {});
      }
      return { supported: false, reason: 'transaction_pooler_unsupported' };
    }
    let rawConn: DedicatedReservedConn | null = null;
    let onAbort: (() => void) | undefined;
    try {
      rawConn = await dedicated.sql.reserve();
      if (opts.signal) {
        if (opts.signal.aborted) {
          throw new DOMException('aborted', 'AbortError');
        }
        let backendPid: number | null = null;
        try {
          const rows = Array.from(await rawConn.unsafe<{ pid: number }>('SELECT pg_catalog.pg_backend_pid()::int AS pid'));
          backendPid = rows[0]?.pid ?? null;
        } catch (err) { // silent-read-ok: backend pid lookup is an optional cancellation optimization for dedicated DDL
          rethrowCapabilityRefusal(err);
        }
        if (opts.signal.aborted) {
          throw new DOMException('aborted', 'AbortError');
        }
        if (backendPid !== null) {
          let cancelPool: DedicatedDdlPool | null = null;
          if (typeof cm.ddl === 'function') {
            try {
              const p = await cm.ddl();
              if (p && p !== dedicated.sql && typeof p.unsafe === 'function') cancelPool = p;
            } catch (err) { // silent-read-ok: fall back to engine.sql for best-effort backend cancellation
              rethrowCapabilityRefusal(err);
            }
          }
          if (!cancelPool) {
            try {
              const s = pg.sql;
              if (s && s !== dedicated.sql && typeof s.unsafe === 'function') cancelPool = s;
            } catch (err) { // silent-read-ok: disconnected engine.sql getter during cancellation setup
              rethrowCapabilityRefusal(err);
            }
          }
          const pidToCancel = backendPid;
          onAbort = () => {
            if (cancelPool?.unsafe) {
              void Promise.resolve(cancelPool.unsafe('SELECT pg_catalog.pg_cancel_backend($1::int)', [pidToCancel])).catch(() => {});
            }
          };
          opts.signal.addEventListener('abort', onAbort, { once: true });
          if (opts.signal.aborted) {
            onAbort();
            throw new DOMException('aborted', 'AbortError');
          }
        }
      }
      const conn: ReservedConnection = {
        executeRaw: async <R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]> => {
          const rows = await rawConn!.unsafe<R>(sql, (params ?? []) as never[]);
          return Array.from(rows);
        },
      };
      const value = await fn(conn);
      return { supported: true, value };
    } finally {
      if (onAbort && opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      if (rawConn) {
        try { rawConn.release(); } catch { /* ignore double-release on dropped conn */ }
      }
      await dedicated.close().catch(() => {});
    }
  }

  // Fallback for lightweight mock engines without a ConnectionManager.
  if (isTransactionModePostgresPool(engine)) {
    return { supported: false, reason: 'transaction_pooler_unsupported' };
  }
  if (typeof engine.withReservedConnection === 'function') {
    const value = await engine.withReservedConnection(fn, {
      selfContained: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return { supported: true, value };
  }
  const value = await fn(engine as unknown as ReservedConnection);
  return { supported: true, value };
}

/** Postgres-only pgvector extension version probe (returns null if absent or unreadable). */
// engine-sql-ok: Postgres-only pg_extension catalog version probe for pgvector halfvec support
export async function readPgvectorExtensionVersion(
  engine: Pick<BrainEngine, 'executeRaw'>,
): Promise<string | null> {
  try {
    const [row] = await engine.executeRaw<{ extversion?: string | null }>(
      `SELECT extversion FROM pg_extension WHERE extname = 'vector' LIMIT 1`,
    );
    return typeof row?.extversion === 'string' && row.extversion.trim() ? row.extversion.trim() : null;
  } catch (err) { // silent-read-ok: extension version probe returns null on unreadable/older server
    rethrowCapabilityRefusal(err);
    return null;
  }
}
