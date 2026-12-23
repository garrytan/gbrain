/**
 * #13632: the soft delete a connector or transcript importer applies when an item is gone at its source, with the record of
 * that decision. What the record means for the retention purge is in source-delete-hold.ts.
 */
import type { BrainEngine } from '../engine.ts';
import { maintenanceTransaction } from './attribution.ts';
import { withTrustKeep } from './context.ts';
import { markUnclearText, SOURCE_DELETE_TOMBSTONE_OP, UNRECORDED_KINDS } from './source-delete-hold.ts';
import { recordKeptDeletions } from './sync-delete-tombstones.ts';

/** `deletedBy`: the source kind. `versionFirst`: save each page as a version before it is hidden. */
export interface SourceDelete { deletedBy: string; versionFirst?: boolean }

/** Soft-deletes `slugs` inside the caller's attributed transaction and records each tombstone (UNRECORDED_KINDS excepted); returns the pages it hid. */
export async function softDeleteSourcePagesInTransaction(tx: BrainEngine, sourceId: string, slugs: readonly string[], del: SourceDelete): Promise<string[]> {
  if (!slugs.length) return [];
  if (del.versionFirst) for (const slug of slugs) { await markUnclearText(tx, sourceId, slug); await tx.createVersion(slug, { sourceId }); }
  const recorded = !UNRECORDED_KINDS.includes(del.deletedBy);
  const deleted = await withTrustKeep(tx, ['pages'], () => tx.softDeletePages([...slugs], { sourceId }));
  if (recorded && deleted.length) await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT $1, p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'deleted_by', $2::text,
      'deleted_at', p.deleted_at)), now()
    FROM pages p WHERE p.source_id = $3 AND p.slug = ANY($4::text[]) AND p.deleted_at IS NOT NULL
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
  [SOURCE_DELETE_TOMBSTONE_OP, del.deletedBy, sourceId, deleted]);
  return deleted;
}

/** The same outside a transaction, for a brain without managed persistence; a sync under an unexplained claim keeps every page of it (#13375). */
export function softDeleteSourcePages(engine: BrainEngine, sourceId: string, slugs: readonly string[], del: SourceDelete): Promise<string[]> {
  return maintenanceTransaction(engine, async tx => {
    const deleted = await softDeleteSourcePagesInTransaction(tx, sourceId, slugs, del);
    await recordKeptDeletions(tx, sourceId, deleted);
    return deleted;
  });
}
