/**
 * Which live pages have the text of the owner's copies of deleted pages (kept-pages.ts). A copy lies under the
 * name its page had, but a purge of the page that has everything now must find it too. So a copy holds a `now_at` row,
 * {page, slug}, for each page it was brought back as and each page GBrain moved its page's records to: a rename that fell
 * back to a page already at the new name (engine-sql/page-move.ts), a phantom folded into its canonical page, a merged duplicate.
 *
 * A page moved that way is soft-deleted, and only erased and copied days later. Until then `op_checkpoints` says where it
 * went. That mark names exactly one deletion: the page by number and source, and its `deleted_at`. A page that was
 * restored and deleted again doesn't match, and its copy belongs to nobody else.
 */
import type { Notice } from '../agent-output.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { BrainEngine } from '../engine.ts';
import { rowIdOfText } from '../engine-sql/text-row-id.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

export const PAGE_MOVED_ON_OP = 'page-moved-on';

/** Columns of copied rows that name another page. A purge of that page removes the row, as it does live. */
export const OTHER_PAGES: Readonly<Record<string, readonly string[]>> = {
  links: ['from_page_id', 'to_page_id', 'origin_page_id'], link_transitions: ['from_page_id', 'to_page_id', 'origin_page_id'], timeline_entries: ['event_page_id'],
  erased_claims: ['page'],
};

/**
 * SQL: the copy `k` is of a page with one of those names (a text[]) or numbers (a bigint[]), or one of those pages has its
 * text now. That goes by the page's number, so that a new page at its name isn't taken for it; by name only after a move to
 * another engine, which leaves no number.
 */
export const keptOfPagesSql = (k: string, slugs: string, ids: string) => `(${k}.slug = ANY(${slugs}) OR ${k}.page_id = ANY(${ids})
  OR ${k}.id IN (SELECT n.kept_id FROM kept_page_rows n WHERE n.tbl = 'now_at' AND ((n.data->>'page' IS NULL AND n.data->>'slug' = ANY(${slugs})) OR (n.data->>'page')::bigint = ANY(${ids}))))`;

/** SQL: the same copies for pages of one source. A page that went to another source (page-move.ts) left copies in the old one, which only its number finds. */
export const keptAnywhereSql = (k: string, source: string, slugs: string, ids: string) => `((${k}.source_id = ${source} AND ${keptOfPagesSql(k, slugs, ids)}) OR ${keptOfPagesSql(k, "'{}'::text[]", ids)})`;

/**
 * GBrain has moved the records of page `from` to page `to` and soft-deleted `from` in this transaction. Older copies of
 * `from`, and rows from it in other copies, belong to `to` as well from here on, and the copy the nightly cleanup makes of
 * `from` will.
 */
export async function markMovedOn(tx: Raw, from: number, to: number): Promise<void> {
  await tx.executeRaw(`UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,to}', to_jsonb($2::bigint)) WHERE op = '${PAGE_MOVED_ON_OP}' AND completed_keys->0->>'to' = $1::bigint::text`, [from, to]);
  await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT '${PAGE_MOVED_ON_OP}', p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'deleted_at', p.deleted_at, 'to', $2::bigint)), now()
    FROM pages p WHERE p.id = $1::bigint AND p.deleted_at = now()
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`, [from, to]);
  if (!await anyKept(tx)) return;
  await tx.executeRaw(`INSERT INTO kept_page_rows (kept_id, tbl, data) SELECT k.id, 'now_at', jsonb_build_object('page', p.id, 'slug', p.slug) FROM kept_pages k, pages p
    WHERE p.id = $2::bigint AND ${keptOfPagesSql('k', "'{}'::text[]", 'ARRAY[$1::bigint]')} AND NOT EXISTS (SELECT 1 FROM kept_page_rows n WHERE n.kept_id = k.id AND n.tbl = 'now_at' AND (n.data->>'page')::bigint = p.id)`, [from, to]);
  await renameInCopies(tx, from, to);
}

/** Page `id` has a new name: the copies it belongs to, and rows from it in other copies, go by that one. */
export async function followRename(tx: Raw, id: number): Promise<void> {
  if (await anyKept(tx)) await renameInCopies(tx, id, id);
}

async function renameInCopies(tx: Raw, from: number, to: number): Promise<void> {
  const names = (tbl: string) => (OTHER_PAGES[tbl] ?? ['page']).map(column => `r.data->>'${column}' = ANY($1::text[])`).join(' OR ');
  // One pass over the rows finds the tables to change; most renames change none.
  const found = await tx.executeRaw<{ tbl: string }>(`SELECT DISTINCT r.tbl FROM kept_page_rows r WHERE ${['now_at', ...Object.keys(OTHER_PAGES)].map(tbl => `(r.tbl = '${tbl}' AND (${names(tbl)}))`).join(' OR ')}`, [[String(from), String(to)]]);
  for (const { tbl } of found) {
    if (tbl === 'now_at') await tx.executeRaw(`UPDATE kept_page_rows n SET data = n.data || jsonb_build_object('slug', p.slug) FROM pages p WHERE p.id = $1::bigint AND n.tbl = 'now_at' AND (n.data->>'page')::bigint = p.id`, [to]);
    else await tx.executeRaw(`UPDATE kept_page_rows r SET data = r.data || o.ids || jsonb_build_object('named', COALESCE(r.data->'named', '{}'::jsonb) || o.names)
      FROM kept_page_rows q JOIN pages p ON p.id = $2::bigint CROSS JOIN LATERAL (SELECT jsonb_object_agg(c, p.id) AS ids, jsonb_object_agg(c, p.source_id || '/' || p.slug) AS names FROM unnest($3::text[]) c WHERE q.data->>c = $1::bigint::text) o
      WHERE r.id = q.id AND q.tbl = $4 AND o.ids IS NOT NULL`, [from, to, [...OTHER_PAGES[tbl]!], tbl]);
  }
}

async function anyKept(tx: Raw): Promise<boolean> {
  return (await tx.executeRaw<{ there: boolean }>("SELECT to_regclass('kept_pages') IS NOT NULL AS there"))[0]?.there === true && (await tx.executeRaw('SELECT 1 FROM kept_pages LIMIT 1')).length > 0;
}

/** Those of the deleted pages `ids` whose records moved to another page, with that page. */
export async function readMovedOn(tx: Raw, ids: readonly number[]): Promise<Map<number, number>> {
  return new Map((await tx.executeRaw<{ id: number; to: string }>(`SELECT p.id, o.completed_keys->0->>'to' AS to FROM pages p JOIN op_checkpoints o ON o.op = '${PAGE_MOVED_ON_OP}' AND o.fingerprint = p.id::text WHERE p.id = ANY($1::int[])
    AND o.completed_keys->0->>'source_id' = p.source_id AND (o.completed_keys->0->>'deleted_at')::timestamptz = p.deleted_at`, [[...ids]])).map(row => [Number(row.id), Number(row.to)]));
}

/** Whether GBrain moved the records of page `from`, which may be live again since, to page `to`. */
export async function tookRecordsOf(tx: Raw, to: number, from: number): Promise<boolean> {
  return (await tx.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = '${PAGE_MOVED_ON_OP}' AND fingerprint = $1 AND completed_keys->0->>'to' = $2`, [String(from), String(to)])).length > 0;
}

/**
 * What a sync says once about each page that is live again while the page that took its records is live too: a
 * `git revert` of a rename over another page brings both files back. The records stay where they are, because rows of
 * two joined pages can't be told apart.
 */
export async function backWithoutRecordsNotice(engine: BrainEngine, sourceId: string): Promise<Notice | null> {
  try {
    const pairs = await engine.executeRaw<{ back: string; has: string }>(`UPDATE op_checkpoints o SET completed_keys = jsonb_set(o.completed_keys, '{0,told}', 'true') FROM pages b, pages h
      WHERE o.op = '${PAGE_MOVED_ON_OP}' AND b.id = ${rowIdOfText('o.fingerprint')} AND h.id = ${rowIdOfText("o.completed_keys->0->>'to'")} AND o.completed_keys->0->'told' IS NULL
        AND b.source_id = $1 AND b.deleted_at IS NULL AND h.deleted_at IS NULL AND h.id <> b.id RETURNING b.slug AS back, h.slug AS has`, [sourceId]);
    if (!pairs.length) return null;
    const one = pairs.length === 1, named = pairs.map(pair => `${pair.back} (now on ${pair.has})`).sort();
    return { code: 'page_back_without_records', kind: 'info',
      why: `${named.slice(0, 5).join(', ')}${named.length > 5 ? ` and ${named.length - 5} more` : ''} ${one ? 'is' : 'are'} back, but what gbrain had saved about ${one ? 'it' : 'them'} outside the file stays on the other page: `
        + `facts, predictions, timeline and saved versions were joined there when the ${one ? 'page' : 'pages'} went away, and gbrain can't tell them apart any more. Nothing was deleted.` };
  } catch (error) { // silent-read-ok: nothing is lost without the notice, and the next sync says it
    rethrowCapabilityRefusal(error);
    return null;
  }
}
