/**
 * #7130: a managed sync deletion is a machine's inference that a file is gone, not a person's decision, so its
 * tombstone must not turn into a hard delete without review. Each `managed_sync_delete` apply records the tombstone it
 * made, in the same transaction: one `op_checkpoints` row per page (op `sync-delete-tombstone`, fingerprint = the page
 * id), `completed_keys[0]` holding the record. A record is open while its page is still soft-deleted at the recorded
 * `deleted_at`; a restore, a purge or a later delete of the restored page closes it, and only then may the checkpoint
 * sweep (purgeStaleCheckpoints) drop it.
 *
 * The automatic purges (the cycle purge phase and the `purge` job) leave such a tombstone alone unless another live
 * page of its source holds the same content (a live twin); the consented `gbrain pages purge-deleted` purges it and
 * says how many of its set these are. A tombstone made before records existed is recognized by its uncompacted
 * committed `managed_sync_delete` receipt; once that receipt is compacted it is no longer recognized.
 */
import type { BrainEngine } from '../engine.ts';
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';

export const SYNC_DELETE_TOMBSTONE_OP = 'sync-delete-tombstone';

/**
 * Records the tombstone this transaction's soft delete made (`deleted_at = now()`, so it equals the page row's), after
 * `softDeletePage`. A page not soft-deleted by this transaction records nothing.
 */
export async function recordSyncDeleteTombstone(tx: Pick<BrainEngine, 'executeRaw'>,
  row: { source_id: string; source_incarnation: string; slug: string; request_id: string }, p: { passId?: string; runId?: string; keepWithTwin?: boolean }): Promise<void> {
  await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT $1, p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'incarnation', $2::text, 'page_id', p.id, 'slug', p.slug,
      'source_path', p.source_path, 'pass_id', $3::text, 'run_id', $4::text, 'request_id', $5::text, 'deleted_at', p.deleted_at)
      || CASE WHEN $8 THEN jsonb_build_object('keep_with_twin', true) ELSE '{}'::jsonb END), now()
    FROM pages p WHERE p.source_id = $6 AND p.slug = $7 AND p.deleted_at = now()
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
  [SYNC_DELETE_TOMBSTONE_OP, row.source_incarnation, p.passId ?? null, p.runId ?? null, row.request_id, row.source_id, row.slug, p.keepWithTwin === true]);
}

/**
 * SQL: the tombstone `alias` (a soft-deleted `pages` row) was made by a managed sync deletion: its open record, or the
 * uncompacted committed `managed_sync_delete` receipt that deleted it (completed at or after its `deleted_at`).
 */
export const syncDeleteOrigin = (alias: string): string => `(EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE sdt.op = '${SYNC_DELETE_TOMBSTONE_OP}'
      AND sdt.fingerprint = ${alias}.id::text AND ${alias}.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz)
    OR EXISTS (SELECT 1 FROM persistence_requests sdr WHERE sdr.source_id = ${alias}.source_id AND sdr.slug = ${alias}.slug AND sdr.page_id = ${alias}.id
      AND sdr.intent IS NOT NULL AND NOT sdr.compacted AND sdr.state = 'committed' AND sdr.intent->>'kind' = 'managed_sync_delete'
      AND sdr.completed_at >= ${alias}.deleted_at))`;

/**
 * Every tombstone a managed sync made whose content no live page of its source holds (`expired`: older than the cutoff),
 * whatever its age, so a purge that excludes them cannot race a tombstone across its cutoff.
 */
const syncDeleteKeepWithTwin = (alias: string): string => `(EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE sdt.op = '${SYNC_DELETE_TOMBSTONE_OP}'
      AND sdt.fingerprint = ${alias}.id::text AND ${alias}.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz
      AND sdt.completed_keys->0->>'keep_with_twin' = 'true')
    OR EXISTS (SELECT 1 FROM persistence_requests sdr WHERE sdr.source_id = ${alias}.source_id AND sdr.slug = ${alias}.slug AND sdr.page_id = ${alias}.id
      AND sdr.intent IS NOT NULL AND NOT sdr.compacted AND sdr.state = 'committed' AND sdr.intent->>'kind' = 'managed_sync_delete'
      AND sdr.completed_at >= ${alias}.deleted_at AND sdr.intent->>'keepWithTwin' = 'true')
    OR EXISTS (SELECT 1 FROM raw_data rd WHERE rd.page_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM takes tk WHERE tk.page_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM timeline_entries te WHERE te.page_id = ${alias}.id OR te.event_page_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM files fl WHERE fl.page_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM page_versions pv WHERE pv.page_id = ${alias}.id
      AND (CASE WHEN pv.content_hash IS NOT NULL AND ${alias}.content_hash IS NOT NULL
        THEN pv.content_hash <> ${alias}.content_hash
        ELSE pv.compiled_truth IS DISTINCT FROM ${alias}.compiled_truth
          OR COALESCE(pv.timeline, '') <> COALESCE(${alias}.timeline, '')
          OR COALESCE(pv.title, '') <> COALESCE(${alias}.title, '')
          OR COALESCE(pv.type, '') <> COALESCE(${alias}.type, '')
          OR COALESCE(pv.frontmatter, '{}'::jsonb) <> COALESCE(${alias}.frontmatter, '{}'::jsonb)
      END OR (jsonb_typeof(pv.tags) = 'array'
        AND COALESCE((SELECT array_agg(DISTINCT vt ORDER BY vt) FROM jsonb_array_elements_text(pv.tags) AS vt), ARRAY[]::text[])
         <> COALESCE((SELECT array_agg(DISTINCT pt.tag ORDER BY pt.tag) FROM tags pt WHERE pt.page_id = ${alias}.id), ARRAY[]::text[])))))`;

const hasLiveTwin = (alias: string): string =>
  `EXISTS (SELECT 1 FROM pages tw WHERE tw.source_id = ${alias}.source_id AND tw.deleted_at IS NULL AND tw.content_hash = ${alias}.content_hash)`;

export async function readUnreviewedSyncTombstones(engine: Pick<BrainEngine, 'executeRaw'>, olderThanHours: number):
  Promise<Array<{ id: number; source_id: string; slug: string; expired: boolean; has_live_twin: boolean }>> {
  requireLegacyPart5Sql(engine, 'listUnreviewedSyncTombstones');
  const rows = await engine.executeRaw<{ id: number | string; source_id: string; slug: string; expired: boolean; has_live_twin: boolean }>(
    `SELECT p.id, p.source_id, p.slug, p.deleted_at < now() - ($1 || ' hours')::interval AS expired,
            ${hasLiveTwin('p')} AS has_live_twin
       FROM pages p
      WHERE p.deleted_at IS NOT NULL AND ${syncDeleteOrigin('p')}
        AND (NOT ${hasLiveTwin('p')} OR ${syncDeleteKeepWithTwin('p')})
      ORDER BY p.deleted_at ASC, p.source_id ASC, p.slug ASC`, [String(Math.max(0, Math.floor(olderThanHours)))]);
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

/** The `blocked` entry of a tombstone an automatic purge keeps. */
export const syncDeleteHeld = (row: { source_id: string; slug: string; has_live_twin?: boolean }, olderThanHours: number) => ({ source_id: row.source_id, slug: row.slug,
  code: 'sync_delete_unreviewed', reason: (row.has_live_twin
    ? `A managed sync deleted this page and it still holds records or history not on its live twin in ${row.source_id}, so the automatic purge keeps it. `
    : `A managed sync deleted this page and no live page of ${row.source_id} has its content, so the automatic purge keeps it. `)
    + `Restore it with gbrain restore ${row.slug} --source-id ${row.source_id} --force, or review the set with gbrain pages purge-deleted --older-than ${olderThanHours}h --dry-run `
    + 'and purge it with --yes; a purged page can only come back from a backup.' });
