/**
 * Marks a soft-deleted page whose records GBrain itself moved to another page: a rename that fell back to a page already
 * at the new name (page-move.ts) and a phantom folded into its canonical page. The nightly cleanup erases such a page
 * without keeping a copy (persistence/kept-pages.ts): the copy would lie under the old name, where a purge of the page
 * that has everything now doesn't look.
 *
 * The mark names exactly one deletion: the page by number, source and name, and its `deleted_at`. A page that was restored
 * and deleted again, or that gets a number or name from elsewhere, doesn't match and gets its copy.
 */
import type { BrainEngine } from '../engine.ts';

export const PAGE_MOVED_ON_OP = 'page-moved-on';

/** Call it in the transaction that soft-deletes the page, after the delete. A page this transaction didn't delete isn't marked. */
export async function markMovedOn(tx: Pick<BrainEngine, 'executeRaw'>, pageId: number): Promise<void> {
  await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT '${PAGE_MOVED_ON_OP}', p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'slug', p.slug, 'deleted_at', p.deleted_at)), now()
    FROM pages p WHERE p.id = $1::bigint AND p.deleted_at = now()
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`, [pageId]);
}

/** Those of the deleted pages `ids` that no mark names. */
export async function withoutMovedOn(tx: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[]): Promise<number[]> {
  const marked = new Set((await tx.executeRaw<{ id: number }>(`SELECT p.id FROM pages p JOIN op_checkpoints o ON o.op = '${PAGE_MOVED_ON_OP}' AND o.fingerprint = p.id::text WHERE p.id = ANY($1::int[])
    AND o.completed_keys->0->>'source_id' = p.source_id AND o.completed_keys->0->>'slug' = p.slug AND (o.completed_keys->0->>'deleted_at')::timestamptz = p.deleted_at`, [[...ids]])).map(row => Number(row.id)));
  return ids.filter(id => !marked.has(Number(id)));
}

/** Columns of copied rows that name another page. A purge of that page removes the row, as it does live. */
export const OTHER_PAGES: Readonly<Record<string, readonly string[]>> = {
  links: ['from_page_id', 'to_page_id', 'origin_page_id'], link_transitions: ['from_page_id', 'to_page_id', 'origin_page_id'], timeline_entries: ['event_page_id'],
  erased_claims: ['page'],
};

/**
 * A page's records move to another page, and the older copies of the page with them, so that a purge of the page that
 * stays finds those copies and the rows from the old page in other copies.
 */
export async function moveKeptPages(tx: Pick<BrainEngine, 'executeRaw'>, from: number, to: number): Promise<void> {
  if (!(await tx.executeRaw<{ there: boolean }>("SELECT to_regclass('kept_pages') IS NOT NULL AS there"))[0]?.there) return;
  await tx.executeRaw('UPDATE kept_pages SET page_id = $2::bigint WHERE page_id = $1::bigint', [from, to]);
  for (const [tbl, columns] of Object.entries(OTHER_PAGES)) await tx.executeRaw(`UPDATE kept_page_rows r SET data = r.data || (SELECT jsonb_object_agg(c, $2::bigint) FROM unnest($3::text[]) c WHERE r.data->>c = $1::bigint::text)
    WHERE r.tbl = '${tbl}' AND (${columns.map(column => `r.data->>'${column}' = $1::bigint::text`).join(' OR ')})`, [from, to, [...columns]]);
}
