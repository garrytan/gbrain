import { classifyHolderLiveness } from '../db-lock.ts';
import type { BrainEngine } from '../engine.ts';
import { NOT_PAGE_EMBEDDING_LEASE, PAGE_EMBEDDING_LEASE_PREFIX } from '../page-embedding-lease.ts';
import { isRustBrain } from './managed-mode.ts';
import type { SqlEngine } from './model.ts';
import { isWriteRequestId } from './types.ts';

/**
 * A Rust brain's legacy writer leases through the typed `readCycleLocks`: every row but the page-embedding leases, by id
 * in byte order, each aged against the store's clock at the read (`db_now`, #7614).
 */
async function rustLegacyLockRows(engine: Pick<BrainEngine, 'readCycleLocks'>) {
  return (await engine.readCycleLocks({ by: 'all' }))
    .filter(row => !row.id.startsWith(PAGE_EMBEDDING_LEASE_PREFIX))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(row => ({ id: row.id, holder_pid: row.holder_pid, holder_host: row.holder_host, acquisition_token: row.acquisition_token,
      age_ms: new Date(row.db_now).getTime() - new Date(row.acquired_at).getTime() }));
}

export async function inspectLegacyWriterLocks(engine: SqlEngine) {
  const rows = isRustBrain(engine) ? await rustLegacyLockRows(engine as unknown as Pick<BrainEngine, 'readCycleLocks'>)
    : await engine.executeRaw<{ id: string; holder_pid: number; holder_host: string; acquisition_token: string; age_ms: number }>(
    `SELECT id,holder_pid,holder_host,acquisition_token,EXTRACT(EPOCH FROM (now()-acquired_at))::double precision*1000 AS age_ms
      FROM gbrain_cycle_locks WHERE ${NOT_PAGE_EMBEDDING_LEASE} ORDER BY id`);
  return rows.map(row => ({ id: row.id, holder_pid: row.holder_pid, holder_host: row.holder_host, acquisition_token: row.acquisition_token,
    liveness: Number.isSafeInteger(row.holder_pid) && row.holder_pid > 0 && isWriteRequestId(row.acquisition_token)
      ? classifyHolderLiveness(row.holder_pid, row.holder_host, row.age_ms) : 'unknown' as const }));
}
