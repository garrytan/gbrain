import type { ConnectionManager } from '../connection-manager.ts';
import type { BrainEngine, ReservedConnection } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

type IndexBuildConnection = { run<T>(fn: (conn: ReservedConnection) => Promise<T>): Promise<T> };

/** The build can still run on the pool, so say why it has no connection of its own and go on. */
function notOpened(error: unknown): null {
  rethrowCapabilityRefusal(error);
  process.stderr.write(`  no separate connection for the index build (${String((error as { code?: unknown } | null)?.code ?? 'connection failed')}); it runs under the pool's time limit\n`);
  return null;
}

async function closeQuietly(client: { close(): Promise<void> }): Promise<void> {
  // silent-read-ok: closing a connection that is already gone reads nothing
  try { await client.close(); } catch (error) { rethrowCapabilityRefusal(error); }
}

/**
 * The connection an online index build runs on (`withReservedConnection({ indexBuild: true })`): one of its own, without
 * a statement limit. A concurrent build blocks no writes, and it takes as long as the table is large and as the
 * transactions open when it started last, so any fixed limit ends it on some brain on every attempt.
 *
 * The limit is lifted in the startup packet. Some poolers drop that value, and the build then gets the database's own
 * limit (Supabase: 2 minutes, also on its session pooler). A SET lifts it there, but only on a route known to keep one
 * backend per client (`ownSession`): behind a transaction-mode pooler it would reach another client's backend. Null when
 * only a transaction-mode pooler is configured or the connection can't be opened; the build then runs on the pool.
 */
// engine-sql-ok: statement_timeout control on a Postgres-only DDL connection; no storage-domain SQL
export async function openIndexBuildConnection(cm: ConnectionManager): Promise<IndexBuildConnection | null> {
  const client = await cm.openDedicatedDdlClient({ statementTimeoutMs: 0 }).catch(notOpened);
  if (!client) return null;
  const reserved = await client.sql.reserve().catch(notOpened);
  if (!reserved) { await closeQuietly(client); return null; }
  const conn: ReservedConnection = {
    executeRaw: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Array.from(await reserved.unsafe(sql, (params ?? []) as never[])) as R[],
  };
  return {
    run: async fn => {
      let lifted = false;
      try {
        const [limit] = await conn.executeRaw<{ statement_timeout: string }>('SHOW statement_timeout');
        if (limit?.statement_timeout !== '0' && client.ownSession) {
          await conn.executeRaw('SET statement_timeout = 0');
          lifted = true;
        }
        return await fn(conn);
      } finally {
        try {
          if (lifted) await conn.executeRaw('RESET statement_timeout');
        } catch (error) { // silent-read-ok: the session ends with the connection closed below
          rethrowCapabilityRefusal(error);
        }
        reserved.release();
        await closeQuietly(client);
      }
    },
  };
}

/** Runs one statement on such a connection; false, with nothing run, when the engine can't open one. */
export async function runOnIndexBuildConnection(engine: BrainEngine, sql: string): Promise<boolean> {
  const cm = (engine as { connectionManager?: ConnectionManager | null }).connectionManager;
  const building = cm ? await openIndexBuildConnection(cm) : null;
  if (!building) return false;
  await building.run(conn => conn.executeRaw(sql));
  return true;
}
