/**
 * #13632: the soft delete a connector or transcript importer applies when an item is gone at its source, with the record of
 * that decision. What the record means for the retention purge is in source-delete-hold.ts.
 */
import type { BrainEngine } from '../engine.ts';
import { maintenanceTransaction } from './attribution.ts';
import { withTrustKeep } from './context.ts';
import { OWNER_TEXT_SQL, SOURCE_DELETE_TOMBSTONE_OP, UNRECORDED_KINDS } from './source-delete-hold.ts';

/**
 * `deletedBy`: the source kind. `ownerText`: whether the page's text is the owner's, when the caller knows it (an importer
 * that writes its pages through put_page, a caller that wrote to the page just before); read from the page otherwise.
 */
export interface SourceDelete { deletedBy: string; ownerText?: boolean }

/** The live pages among `slugs` whose text the owner wrote. */
export async function ownerTextSlugs(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: readonly string[]): Promise<string[]> {
  return (await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL
    AND ${OWNER_TEXT_SQL('p')}`, [sourceId, [...slugs]])).map(row => row.slug);
}

/** Soft-deletes `slugs` inside the caller's attributed transaction and records each tombstone (UNRECORDED_KINDS excepted); returns the pages it hid. */
export async function softDeleteSourcePagesInTransaction(tx: BrainEngine, sourceId: string, slugs: readonly string[], del: SourceDelete): Promise<string[]> {
  if (!slugs.length) return [];
  const recorded = !UNRECORDED_KINDS.includes(del.deletedBy);
  const edited = !recorded || del.ownerText === false ? [] : del.ownerText ? [...slugs] : await ownerTextSlugs(tx, sourceId, slugs);
  const deleted = await withTrustKeep(tx, ['pages'], () => tx.softDeletePages([...slugs], { sourceId }));
  if (recorded && deleted.length) await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT $1, p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'deleted_by', $2::text,
      'owner_text', p.slug = ANY($5::text[]), 'deleted_at', p.deleted_at)), now()
    FROM pages p WHERE p.source_id = $3 AND p.slug = ANY($4::text[]) AND p.deleted_at IS NOT NULL
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
  [SOURCE_DELETE_TOMBSTONE_OP, del.deletedBy, sourceId, deleted, edited]);
  return deleted;
}

/** The same outside a transaction, for a brain without managed persistence. */
export function softDeleteSourcePages(engine: BrainEngine, sourceId: string, slugs: readonly string[], del: SourceDelete): Promise<string[]> {
  return maintenanceTransaction(engine, tx => softDeleteSourcePagesInTransaction(tx, sourceId, slugs, del));
}
