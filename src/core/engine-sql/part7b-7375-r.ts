/** Part 7b (7.3 purge, 7.5 repair; group r): the SQL each member runs, moved verbatim from its caller at master 509054b0be. */
import type { RequestState } from '../persistence/model.ts';
import type { RawQuery } from './executor.ts';

/** repair/core.ts readCursor. */
export async function readRepairCursor(exec: RawQuery, fingerprint: string): Promise<unknown[] | null> {
  const [row] = await exec.executeRaw<{ completed_keys: unknown[] }>("SELECT completed_keys FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", [fingerprint]);
  return row ? row.completed_keys : null;
}

/** repair/core.ts writeCursor, the upsert of a running cursor. */
export async function writeRepairCursor(exec: RawQuery, fingerprint: string, record: unknown): Promise<void> {
  await exec.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('repair',$1,$2::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`, [fingerprint, JSON.stringify([record])]);
}

/** repair/core.ts writeCursor, a finished run. */
export async function deleteRepairCursor(exec: RawQuery, fingerprint: string): Promise<void> {
  await exec.executeRaw("DELETE FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", [fingerprint]);
}

/** repair/core.ts capacity. */
export async function readJournalCounterTotals(exec: RawQuery, keys: readonly string[]): Promise<Array<{ key: string; lifetime_ids: string; terminal_bytes: string }>> {
  return exec.executeRaw<{ key: string; lifetime_ids: string; terminal_bytes: string }>(
    'SELECT key,lifetime_ids::text,terminal_bytes::text FROM persistence_counters WHERE key=ANY($1::text[])', [[...keys]]);
}

/** repair/core.ts repairRequestId. */
export async function listRequestStates(exec: RawQuery, principalKind: string, principalId: string, requestIds: readonly string[]): Promise<Array<{ request_id: string; state: RequestState }>> {
  return exec.executeRaw<{ request_id: string; state: RequestState }>(
    'SELECT request_id::text AS request_id, state FROM persistence_requests WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[])',
    [principalKind, principalId, [...requestIds]]);
}
