import type postgres from '#postgres';
import type { BrainEngine } from '../engine.ts';
import type { connectWithRetry } from '../db.ts';
import { GBrainError, type EngineConfig } from '../types.ts';
import { verifyPoolsReachSameDatabase } from './direct-route-crosscheck.ts';

type Sql = ReturnType<typeof postgres>;

/**
 * Refuse a parallel worker's pool that reached another database than `engine`, or cannot prove that it did not
 * (#13418). The same address can lead elsewhere later: the driver fills the parts a URL leaves out from PGHOST, PGPORT
 * and PGDATABASE on every connect.
 */
export async function assertWorkerReachesDatabaseOf(engine: BrainEngine, pool: Sql): Promise<void> {
  const parent = ((query: TemplateStringsArray, ...values: unknown[]) =>
    engine.executeRaw(query.reduce((sql, part, i) => `${sql}$${i}${part}`), values)) as unknown as Sql;
  try {
    await verifyPoolsReachSameDatabase(parent, pool, { mainTarget: 'brain', directTarget: 'worker', requireServerProof: true });
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'direct_database_mismatch') throw err;
    throw new GBrainError(
      'An import worker could not confirm that it reached the same database as its brain',
      'either the address of the brain leaves out its host, port or database and a PGHOST, PGPORT or PGDATABASE variable changed while gbrain was running, or the database role may read neither pg_locks nor pg_control_system()',
      "Name the host, port and database in the brain's address, then run the command again. If it stops again, add --workers 1. Nothing was written to another database",
      undefined,
      'database_url_mismatch',
    );
  }
}

/** A worker on the main connection would skip the check above. */
export function workerNeedsPool(): GBrainError {
  return new GBrainError('An import worker needs its own connections', 'connect() was called with workerOf but without poolSize', 'Pass poolSize', undefined, 'database_url_mismatch');
}

/** `connectWithRetry` for the workers of a parallel import into `engine`: each one proves it reached `engine`'s database before it is used, and a mounted brain's workers never read the host's direct address (#13330). */
export function connectWorkersOf(engine: BrainEngine, connect: typeof connectWithRetry): typeof connectWithRetry {
  const mounted = (engine as { _savedConfig?: EngineConfig | null })._savedConfig?.mounted;
  return (worker, config, opts) => connect(worker, { ...config, mounted, workerOf: engine } as Parameters<typeof connectWithRetry>[1], opts);
}
