/**
 * The takes the removed `consolidate` step promoted from facts (`kind` fact, holder `self`). They were stored in the
 * database only, so a page's takes section says nothing about one it never listed.
 */
import type { BrainEngine } from '../engine.ts';
import { TAKE_FENCE_KIND, fenceOwnerKey, fenceRowKey, takeRowIdentity } from '../generations/fence.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;
export interface PromotedTake { id: number; row_num: number }
interface SectionRow { rowNum: number; claim: string; kind: string; holder: string }

/**
 * The page's promoted takes that neither `section` lists nor its takes section ever listed: no take generation of the
 * page recorded one, and `prior` (row number to claim, of the body a write replaces) doesn't hold it. A missing section
 * row must not delete them (#13212, #13283).
 */
export async function unlistedPromotedTakes(tx: Raw, page: { id: number; slug: string; source_id: string }, section: readonly SectionRow[],
  prior?: ReadonlyMap<number, string>): Promise<PromotedTake[]> {
  const rows = await tx.executeRaw<{ id: number | string; row_num: number | string; claim: string; kind: string; holder: string }>(
    `SELECT id, row_num, claim, kind, holder FROM takes WHERE page_id = $1 AND kind = 'fact' AND holder = 'self' ORDER BY row_num`, [page.id]);
  const keyOf = (row: SectionRow) => fenceRowKey(row.rowNum, takeRowIdentity({ row_num: row.rowNum, claim: row.claim, kind: row.kind, holder: row.holder }));
  const listed = new Set(section.map(keyOf));
  const open = rows.map(row => ({ id: Number(row.id), row_num: Number(row.row_num), claim: row.claim, key: keyOf({ ...row, rowNum: Number(row.row_num) }) }))
    .filter(row => !listed.has(row.key) && prior?.get(row.row_num) !== row.claim);
  if (!open.length) return [];
  const recorded = new Set((await tx.executeRaw<{ item_key: string }>(`SELECT DISTINCT i.item_key FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
      WHERE g.source_id = $1 AND g.kind = $2 AND g.owner_key = $3 AND g.state <> 'held' AND i.action <> 'retired' AND i.item_key = ANY($4::text[])`,
  [page.source_id, TAKE_FENCE_KIND, fenceOwnerKey(page.slug), open.map(row => row.key)])).map(row => row.item_key));
  const promoted = new Set<number>();
  // The page's own facts first, by index: `consolidated_into` has none, and only a take whose facts moved elsewhere needs the full read.
  const ownFacts = (ids: number[]) => tx.executeRaw<{ id: number | string }>(`SELECT k.id FROM takes k
      JOIN (SELECT consolidated_into AS id, min(consolidated_at) AS at FROM facts
             WHERE source_id = $2 AND entity_slug = $3 AND expired_at IS NULL AND consolidated_into = ANY($1::bigint[]) GROUP BY consolidated_into) c ON c.id = k.id
     WHERE k.created_at >= c.at - interval '1 second'`, [ids, page.source_id, page.slug]);
  const allFacts = (ids: number[]) => tx.executeRaw<{ id: number | string }>(`SELECT k.id FROM takes k
      JOIN (SELECT consolidated_into AS id, min(consolidated_at) AS at FROM facts
             WHERE consolidated_into = ANY($1::bigint[]) GROUP BY consolidated_into) c ON c.id = k.id
     WHERE k.created_at >= c.at - interval '1 second'`, [ids]);
  for (const read of [ownFacts, allFacts]) {
    const ids = open.filter(row => !recorded.has(row.key) && !promoted.has(row.id)).map(row => row.id);
    if (!ids.length) break;
    for (const row of await read(ids)) promoted.add(Number(row.id));
  }
  return open.filter(row => promoted.has(row.id)).map(({ id, row_num }) => ({ id, row_num }));
}

/**
 * Before a section row is stored: each of `promoted` whose number a section row claims moves to a fresh number above
 * every take of the page and every claimed number, with its id, grade and citations (#12365).
 */
export async function movePromotedTakes(tx: Raw, pageId: number, promoted: readonly PromotedTake[], claimed: readonly number[]): Promise<PromotedTake[]> {
  const used = new Set(claimed);
  const moving = promoted.filter(take => used.has(take.row_num));
  if (!moving.length) return [...promoted];
  const [top] = await tx.executeRaw<{ top: number | string }>('SELECT max(row_num) AS top FROM takes WHERE page_id = $1', [pageId]);
  let next = Math.max(Number(top!.top), ...claimed);
  const moves = new Map(moving.map(take => [take.id, { id: take.id, was: take.row_num, is_now: ++next }]));
  const list = JSON.stringify([...moves.values()]);
  // `synthesis_evidence` names a take by page and number, so its rows step aside while the number changes.
  const cited = await tx.executeRaw<Record<string, unknown>>(`DELETE FROM synthesis_evidence WHERE take_page_id = $1 AND take_row_num = ANY($2::integer[])
    RETURNING synthesis_page_id, take_row_num, citation_index, created_at`, [pageId, moving.map(take => take.row_num)]);
  await tx.executeRaw(`UPDATE takes k SET row_num = m.is_now FROM jsonb_to_recordset($2::text::jsonb) AS m(id bigint, was integer, is_now integer)
    WHERE k.page_id = $1 AND k.id = m.id`, [pageId, list]);
  if (cited.length) await tx.executeRaw(`INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index, created_at)
    SELECT c.synthesis_page_id, $1, m.is_now, c.citation_index, c.created_at
      FROM jsonb_to_recordset($3::text::jsonb) AS c(synthesis_page_id integer, take_row_num integer, citation_index integer, created_at timestamptz)
      JOIN jsonb_to_recordset($2::text::jsonb) AS m(id bigint, was integer, is_now integer) ON m.was = c.take_row_num`, [pageId, list, JSON.stringify(cited)]);
  await tx.executeRaw(`UPDATE drift_decisions d SET row_num = m.is_now FROM jsonb_to_recordset($1::text::jsonb) AS m(id bigint, was integer, is_now integer)
    WHERE d.take_id = m.id`, [list]);
  return promoted.map(take => ({ id: take.id, row_num: moves.get(take.id)?.is_now ?? take.row_num }));
}
