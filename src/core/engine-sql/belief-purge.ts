/**
 * The belief side of a purge: the source purge epoch, the ledger presence probe, the purge's own suppression writes and
 * the restore replay's tombstone upsert and schema probes (src/core/belief/purge.ts and purge-mirror.ts). One SQL
 * implementation for both engines. Each statement is the text its caller ran through executeRaw, byte for byte, so
 * PGLite and Postgres answer exactly as before; the decisions (when to bump, which fields to suppress or release, what a
 * replay may touch) stay with the callers.
 */
import type { LegacyUnscopedRead } from './brands.ts';
import type { SqlExecutor } from './executor.ts';

/** Raises the source's purge epoch by one; answers the new epoch, or null for an unknown source (no row is updated). */
export async function bumpSourcePurgeEpoch(exec: SqlExecutor, sourceId: string): Promise<number | null> {
  const [row] = await exec.executeRaw<{ purge_epoch: string | number }>('UPDATE sources SET purge_epoch = purge_epoch + 1 WHERE id = $1 RETURNING purge_epoch', [sourceId]);
  return row ? Number(row.purge_epoch) : null;
}

/** Whether the source has any belief event, of any incarnation. */
export async function hasBeliefEvents(exec: LegacyUnscopedRead, sourceId: string): Promise<boolean> {
  const [row] = await exec.executeRaw<{ present: boolean }>('SELECT EXISTS (SELECT 1 FROM belief_events WHERE source_id = $1) AS present', [sourceId]);
  return row?.present === true;
}

export interface PurgeRedactionInsert { sourceId: string; subjectKey: string; field: string; purgeRequest: string; fieldHash: string }

export interface PurgeRedactionRelease { sourceId: string; subjectKey: string; field: string; releasedBy: string; releasedHash: string }

export async function registerPurgeRedaction(exec: SqlExecutor, row: PurgeRedactionInsert): Promise<void> {
  await exec.executeRaw(`INSERT INTO belief_redactions (source_id, subject_key, field, purge_request, field_hash)
    SELECT $1, $2, $3, $4::uuid, $5 WHERE NOT EXISTS (SELECT 1 FROM belief_redactions WHERE source_id = $1 AND subject_key = $2 AND field = $3
      AND purge_request = $4::uuid AND field_hash = $5)`, [row.sourceId, row.subjectKey, row.field, row.purgeRequest, row.fieldHash]);
}

export async function releasePurgeRedactionsForField(exec: SqlExecutor, row: PurgeRedactionRelease): Promise<string[]> {
  const rows = await exec.executeRaw<{ purge_request: string }>(`UPDATE belief_redactions SET released_by = $4::uuid, released_hash = $5 WHERE source_id = $1 AND subject_key = $2
      AND field = $3 AND released_hash IS DISTINCT FROM $5 AND field_hash <> $5 RETURNING purge_request::text AS purge_request`, [row.sourceId, row.subjectKey, row.field, row.releasedBy, row.releasedHash]);
  return rows.map(r => r.purge_request);
}
