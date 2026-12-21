/**
 * Cross-process transaction-scoped advisory lock for Postgres vector fallback
 * admission (FALLBACK-289975 / AUTOPLAN-290144).
 *
 * In-process FIFO admission (VectorFallbackAdmission) limits each Node/Bun
 * process to at most one concurrent post-timeout/pressure pool scan (or one
 * exact scan) so a single process never ties up multiple connections waiting
 * in Postgres. When multiple processes (serve, MCP stdio, cron, CLI) hit the
 * same database concurrently under cache pressure, `pg_advisory_xact_lock`
 * enforces the same cap globally across all processes:
 *   - Transaction-scoped: automatically released on COMMIT, ROLLBACK,
 *     statement_timeout cancel, or client disconnect (PgBouncer
 *     transaction-pooling safe; works in BEGIN READ ONLY).
 *   - Bounded by the transaction's SET LOCAL statement_timeout (remaining
 *     shared deadline); if waiting on the lock consumes >= 50 ms, refreshes
 *     statement_timeout to the remaining budget before executing the scan.
 *   - Zero overhead on warm walks and non-pressure scans (only invoked when
 *     `attempt.advisoryLock` is set).
 */
import { remainingVectorBudget } from '../search/vector-pool.ts';

export type VectorFallbackLockKind = 'pool' | 'exact';

// engine-sql-ok: Postgres-only transaction-scoped advisory lock for cross-process vector fallback admission; no storage-domain SQL
export const VECTOR_FALLBACK_LOCK_SQL: Record<VectorFallbackLockKind, string> = {
  pool: "SELECT pg_advisory_xact_lock(hashtext('gbrain:vector-fallback:pool')::bigint)",
  exact: "SELECT pg_advisory_xact_lock(hashtext('gbrain:vector-fallback:exact')::bigint)",
};

// engine-sql-ok: acquires a Postgres transaction-scoped advisory lock and refreshes local statement_timeout after lock wait; no storage-domain SQL
export async function acquireVectorFallbackLock(
  tx: { unsafe: (sql: string, params?: string[]) => Promise<unknown> },
  kind: VectorFallbackLockKind | undefined,
  deadline: number,
): Promise<void> {
  if (!kind) return;
  const lockStarted = performance.now();
  await tx.unsafe(VECTOR_FALLBACK_LOCK_SQL[kind]);
  if (performance.now() - lockStarted >= 50) {
    const remainingMs = remainingVectorBudget(deadline);
    await tx.unsafe("SELECT set_config('statement_timeout', $1, true)", [`${remainingMs}ms`]);
  }
}
