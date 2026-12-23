import type {BrainEngine} from '../engine.ts';
import {renderFragment,sqlFragment,trustedSql} from './fragment.ts';
import {dropPurgedCandidates,holdOwnedByDeletedPageSql,noteKeptHoldsCte} from '../write-gate-binding.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
const SLUG_STORE_DELETES = {
  take_proposals: 'DELETE FROM take_proposals WHERE source_id = $1 AND page_slug = ANY($2::text[]) RETURNING 1',
  open_loops: 'DELETE FROM open_loops WHERE source_id = $1 AND page_slug = ANY($2::text[]) RETURNING 1',
  core_edit_notices: 'DELETE FROM core_edit_notices WHERE source_id = $1 AND slug = ANY($2::text[]) RETURNING 1',
  page_aliases: 'DELETE FROM page_aliases WHERE source_id = $1 AND slug = ANY($2::text[]) RETURNING 1',
  slug_aliases: 'DELETE FROM slug_aliases WHERE source_id = $1 AND canonical_slug = ANY($2::text[]) RETURNING 1',
  slug_rename_history: 'DELETE FROM slug_rename_history WHERE source_id = $1 AND new_slug = ANY($2::text[]) RETURNING 1',
} as const;

export const SLUG_STORES = Object.keys(SLUG_STORE_DELETES) as ReadonlyArray<keyof typeof SLUG_STORE_DELETES>;

export interface PurgedSlugStoreRows {
  removed: Record<string, number>;
  /** False only under `ifPresent` when `secret_store_occurrence` does not exist. */
  secretStore: boolean;
}

/**
 * A duplicate decision still finds the page it was made about through the rename that moved it (engine-sql/identity-decisions.ts,
 * #13325). When that page is purged, the rename stays without the page's name, so the decision has a page that is gone and
 * never falls on a page that took the old name later. It keeps the ids of the names the page had (as decisionId makes them,
 * the last name first): a decision file made on another host names the renames before it by those ids.
 */
export async function keepDecisionRenames(tx: Raw, sourceId: string, slugs: readonly string[]): Promise<void> {
  const [table] = await tx.executeRaw<{ present: boolean }>("SELECT to_regclass('entity_identity_reviews') IS NOT NULL AS present");
  if (!table?.present) return;
  await tx.executeRaw(`UPDATE slug_rename_history h SET new_slug = '~purged/' || gen_random_uuid() || '/' || (
      SELECT string_agg(left(encode(sha256(convert_to(h.source_id || chr(9) || n.slug, 'UTF8')), 'hex'), 16), '.' ORDER BY n.slug = h.new_slug DESC, n.slug)
        FROM (SELECT h.new_slug AS slug UNION SELECT o.old_slug FROM slug_rename_history o WHERE o.source_id = h.source_id AND o.new_slug = h.new_slug AND o.old_slug <> h.old_slug) n)
    WHERE h.source_id = $1 AND h.new_slug = ANY($2::text[]) AND EXISTS (
      SELECT 1 FROM entity_identity_reviews r CROSS JOIN LATERAL jsonb_array_elements(r.members) m(member)
       WHERE m.member->>'source_id' = h.source_id AND m.member->>'slug' = h.old_slug)`, [sourceId, [...slugs]]);
}

export async function deletePurgedSlugStoreRows(
  tx: Raw, sourceId: string, slugs: readonly string[], opts: { ifPresent?: boolean } = {},
): Promise<PurgedSlugStoreRows> {
  const removed: Record<string, number> = {};
  const present = async (table: string) =>
    !opts.ifPresent || !!(await tx.executeRaw<{ present: boolean }>('SELECT to_regclass($1) IS NOT NULL AS present', [table]))[0]?.present;
  if (!slugs.length) return { removed, secretStore: await present('secret_store_occurrence') };
  for (const table of SLUG_STORES) {
    if (!await present(table)) continue;
    if (table === 'slug_rename_history') await keepDecisionRenames(tx, sourceId, slugs);
    removed[table] = (await tx.executeRaw(SLUG_STORE_DELETES[table], [sourceId, [...slugs]])).length;
  }
  return { removed, secretStore: await present('secret_store_occurrence') };
}

export async function listPageSecretOccurrences(tx: Raw, pageIds: readonly number[]): Promise<Array<{ id: string; page_id: number }>> {
  if (!pageIds.length) return [];
  return tx.executeRaw<{ id: string; page_id: number }>(
    'SELECT id::text AS id, page_id FROM secret_store_occurrence WHERE page_id = ANY($1::int[]) AND commit_sha IS NULL', [[...pageIds]]);
}

export async function deletePurgedSlugHolds(
  tx: Raw, sourceId: string, pages: ReadonlyArray<{ slug: string; id?: number | null; deletedAt?: string | null }>,
): Promise<{ write_gate_holds: number; write_gate_receipts: number }> {
  if (!pages.length) return { write_gate_holds: 0, write_gate_receipts: 0 };
  // One statement: the holds kept for another page are noted in the delete decision's own snapshot (write-gate-binding.ts),
  // once the notes table exists (a brain whose v337 migration has not run yet still purges).
  const upto = '(d.upto IS NULL OR GREATEST(h.created_at, h.last_seen_at) <= d.upto)';
  const [notes] = await tx.executeRaw<{ ok: boolean }>("SELECT pg_catalog.to_regclass('write_gate_hold_rechecks') IS NOT NULL AS ok");
  const noted = notes?.ok ? noteKeptHoldsSql(`, ${noteKeptHoldsCte('(SELECT id FROM s)', 'd.id', 'd.slug', q => `EXISTS (SELECT 1 FROM d WHERE d.id = ${q}.id)`, 'FROM d', upto)}`) : '';
  const { text, params } = renderFragment(sqlFragment`WITH s(id) AS (SELECT ${sourceId}::text), d AS (SELECT * FROM unnest(${pages.map(p => p.slug)}::text[], ${pages.map(p => p.id ?? null)}::bigint[], ${pages.map(p => p.deletedAt ?? null)}::timestamptz[]) AS d(slug, id, upto))${trustedSql(noted)}
    DELETE FROM write_gate_holds h USING d
    WHERE h.source_id = (SELECT id FROM s) AND ${trustedSql(holdOwnedByDeletedPageSql('h', 'd.id', 'd.slug'))} AND ${trustedSql(upto)} RETURNING h.id::text AS id`);
  const holds: string[] = (await tx.executeRaw<{ id: string }>(text, params)).map(h => h.id);
  holds.push(...await dropPurgedCandidates(tx, sourceId, pages));
  const receipts = holds.length
    ? (await tx.executeRaw("DELETE FROM write_gate_receipts WHERE target_table = 'write_gate_holds' AND target_id = ANY($1::text[]) RETURNING 1", [holds])).length
    : 0;
  return { write_gate_holds: holds.length, write_gate_receipts: receipts };
}
function noteKeptHoldsSql(text: string): string { return text; }
