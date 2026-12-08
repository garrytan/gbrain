/**
 * The writes of a resumable op's checkpoint (op-checkpoint.ts): replace the parent's completed keys, append child
 * paths, delete the parent (its paths go with it by the `ON DELETE CASCADE` foreign key), delete the paths, and the
 * seven-day purge of stale checkpoints (`purgeStaleCheckpoints`, on `executeRaw` as op-checkpoint.ts ran it; its text is
 * the constant in ../op-checkpoint-purge-sql.ts, built from the op-name constants it exempts). The read
 * is `readOpCheckpointKeys` (write-misc.ts). Each statement keeps the text op-checkpoint.ts ran and runs on
 * `executeRawDirect`, the direct session pool on Postgres (#1794), so PGLite and Postgres answer exactly as before; a
 * Rust brain answers from its store (rust/crates/gbrain-store/src/persistence/op_checkpoint.rs,
 * rust/docs/store/persistence.md "Op checkpoints").
 */
import type { BrainEngine } from '../engine.ts';

type Direct = Pick<BrainEngine, 'executeRawDirect'>;

/** Deletes the parent; the foreign key's `ON DELETE CASCADE` deletes its paths. A missing row is a no-op. */
export async function deleteOpCheckpoint(direct: Direct, op: string, fingerprint: string): Promise<void> {
  await direct.executeRawDirect(
    `DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`,
    [op, fingerprint],
  );
}

type Raw = Pick<BrainEngine, 'executeRaw'>;

/**
 * The applied-capture records (`ingest_applied_captures`) older than `ttlDays` days deleted; how many. The dream
 * cycle's bookkeeping purge (ingestion/applied-captures.ts purgeStaleAppliedCaptures), beside the checkpoint purge.
 */
export async function purgeStaleAppliedCaptures(raw: Raw, ttlDays: number): Promise<number> {
  const rows = await raw.executeRaw<{ count: string | number }>(
    `WITH deleted AS (
       DELETE FROM ingest_applied_captures WHERE applied_at < now() - ($1 || ' days')::interval RETURNING 1
     )
     SELECT count(*)::text AS count FROM deleted`,
    [String(ttlDays)]);
  return Number(rows[0]?.count ?? 0);
}

/**
 * The first element of each named parent's completed keys (`completed_keys->0`, NULL for an empty array), one row per
 * parent found, in no stated order. The sync import provenance read (persistence/sync-holds.ts
 * readSyncImportProvenances) keeps one record per page this way. Runs on the engine's own `executeRaw`, so a caller
 * inside `transaction()` reads its own writes; the text is the statement sync-holds.ts ran, byte for byte.
 */
export async function readOpCheckpointRecords(raw: Raw, op: string, fingerprints: readonly string[]): Promise<unknown[]> {
  if (!fingerprints.length) return [];
  const rows = await raw.executeRaw<{ record: unknown }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint = ANY($2::text[])',
    [op, [...fingerprints]]);
  return rows.map(row => row.record);
}

/**
 * Each row's parent replaced with the one-element array `[record]`, stamped now; the child paths stay. The caller
 * passes each fingerprint once (sync-holds.ts recordSyncImportProvenances keeps the last value for a page). One
 * statement; `$2` binds through `::text::jsonb`, never `::jsonb` (CLAUDE.md, the positional double-encode trap).
 */
export async function writeOpCheckpointRecords(raw: Raw, op: string, rows: ReadonlyArray<{ fingerprint: string; record: unknown }>): Promise<void> {
  if (!rows.length) return;
  await raw.executeRaw(WRITE_OP_CHECKPOINT_RECORDS_SQL, [op, JSON.stringify(rows.map(({ fingerprint, record }) => ({ fingerprint, record })))]);
}
/** The one statement `writeOpCheckpointRecords` sends (op_checkpoints only): the shadow write sampler judges the member by it (shadow/write-capture.ts). */
export const WRITE_OP_CHECKPOINT_RECORDS_SQL = `INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
    SELECT $1, entry->>'fingerprint', jsonb_build_array(entry->'record') FROM jsonb_array_elements($2::text::jsonb) AS entry
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`;
