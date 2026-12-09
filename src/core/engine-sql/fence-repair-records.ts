/**
 * The bookkeeping statements of `gbrain repair fences` and `gbrain repair slug-conflicts` and their helpers, as typed
 * members: the fence repair attempt store's compare-and-swap (fence-repair/attempts.ts), the per-source checkpoint
 * listing of uncommitted repairs (fence-repair/uncommitted.ts), the oldest hold each kind's verification reports
 * (repair/fences.ts, repair/slug-conflicts.ts) and the last finished maintenance job (fence-repair/hold-fix.ts). Both SQL
 * engines delegate here; the Rust store serves the same members (persistence/op_checkpoint.rs, jobs/status.rs and
 * rust-engine/store-members/fence-repair-records.ts). rust/docs/store/repair-fences.md.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** One checkpoint parent of an op: its fingerprint and its first record. */
export interface SourceCheckpointRecord<R> { fingerprint: string; record: R }

/**
 * The first record of each `op` checkpoint whose record names one of `sourceIds` as `source_id` (every one when null), in
 * fingerprint byte order.
 */
export async function listSourceCheckpointRecords<R>(exec: Raw, op: string, sourceIds: readonly string[] | null): Promise<SourceCheckpointRecord<R>[]> {
  return exec.executeRaw<SourceCheckpointRecord<R>>(`SELECT fingerprint, completed_keys->0 AS record FROM op_checkpoints
    WHERE op=$1 AND ($2::text[] IS NULL OR completed_keys->0->>'source_id'=ANY($2::text[])) ORDER BY fingerprint COLLATE "C"`, [op, sourceIds ? [...sourceIds] : null]);
}

/** Stores the checkpoint parent with `completedKeys` when none exists; true when this call stored it. */
export async function insertOpCheckpointIfAbsent(exec: Raw, op: string, fingerprint: string, completedKeys: readonly unknown[]): Promise<boolean> {
  const rows = await exec.executeRaw(
    'INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at) VALUES ($1, $2, $3::text::jsonb, now()) ON CONFLICT (op, fingerprint) DO NOTHING RETURNING 1',
    [op, fingerprint, JSON.stringify(completedKeys)]);
  return rows.length === 1;
}

/**
 * The fence trend row of one sync run (fence-repair/census-store.ts recordSyncRunTrend): stored as `record` when the
 * parent is new; a rewrite of the run replaces the record but keeps the `day` of the first write, so a run counts once.
 */
export async function upsertFenceTrendRunRecord(exec: Raw, op: string, fingerprint: string, record: unknown): Promise<void> {
  await exec.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES($1,$2,$3::text::jsonb,now())
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=jsonb_build_array((EXCLUDED.completed_keys->0)||jsonb_build_object('day',op_checkpoints.completed_keys->0->'day')),updated_at=now()`,
  [op, fingerprint, JSON.stringify([record])]);
}

