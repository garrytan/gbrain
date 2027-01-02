/**
 * The owner's copies of deleted pages (tables: kept-pages-schema.ts). The nightly cleanup and the concept rebuild erase a
 * deleted page without anyone having ordered it, so both call keepPages first, in the transaction that erases: if the copy
 * can't be written, nothing is erased. A purge a person ordered keeps nothing and calls dropKeptPages, closeKeptDerived
 * and redactKeptClaims (kept-claims.ts), so older copies hold no more of the purged content than the live brain does.
 *
 * Every function here is for the trusted local owner. No read path, count, doctor check or tool answer for another caller
 * may name these tables.
 */
import { ownerOnlyTakeSql, ownerOnlyTimelineSql } from '../access/owner-only.ts';
import { endsInHashOf, ITEM_IDS, pagesNamingItem } from '../connectors/owner-labels.ts';
import type { BrainEngine } from '../engine.ts';
import type { DerivationRef } from '../facts/derivation-inputs.ts';
import { readFromAnyPageSql, readFromPageAloneSql } from '../facts/gone-page-facts.ts';
import { rowSecurityTables } from '../repair/slug-spelling-guards.ts';
import { folderRestrictedSql, originAllowedSql, privacyAliasSql, privacyPartSql } from '../search/private-visibility.ts';
import { ContentHashStream } from '../page-body/content-hash-stream.ts';
import type { PageInput } from '../types.ts';
import { contentHash } from '../utils.ts';
import { dropSetAsideOfErased, dropSetAsideOfSource, renumberSetAside } from '../set-aside.ts';
import { dropRowsPagesLost, lostValue } from '../table-rules.ts';
import { raisePageLabelGuard } from '../trust/page-write.ts';
import { opError } from '../ops/contract.ts';
import { CREATED_SQL } from '../engine-sql/facts-purge.ts';
import { addsNoText } from './kept-claims.ts';
import { withStoredAttribution, withTrustBackfill, withTrustPromotion } from './context.ts';
import { gateInput, loadWriteGateConfig } from '../trust/gate-outcomes.ts';
import { storedTrustTier } from '../trust/tier.ts';
import { recordWriteGateReceipt } from '../write-gate-store.ts';
import { assessFactForGate, type GateFactRow } from '../write-gate.ts';
import { passOn, type DroppedFile } from './stored-files.ts';
import { followRename, keptAnywhereSql, keptOfPagesSql, OTHER_PAGES, readMovedOn } from './moved-on.ts';

type Sql = Pick<BrainEngine, 'executeRaw'>;

/** Copies the owner can still be told about: `restored_at` is set once the page came back from this one. */
export interface KeptPage { id: number; source_id: string; slug: string; page_id: number; deleted_at: string; kept_at: string; closed: boolean; limited: boolean; restored_at: string | null }

/**
 * The page's facts, with those saved about it that no page holds: the cleanup ends these with the page (gone-page-facts.ts).
 * One that was read from another page stays out, because a purge of that page has to take it everywhere.
 */
const PAGE_FACTS = `(t.source_markdown_slug = k.slug OR (t.source_markdown_slug IS NULL AND t.entity_slug = k.slug AND NOT ${readFromAnyPageSql('t')}) OR ${readFromPageAloneSql('t', 'k.slug')})`;

/** Those pages as source/slug: ids change when the brain moves to another engine. */
const named = (tbl: string) => `jsonb_build_object('named', jsonb_build_object(${OTHER_PAGES[tbl]!.map(column => `'${column}', (SELECT n.source_id || '/' || n.slug FROM pages n WHERE n.id = t.${column})`).join(', ')}))`;

/** Marks a take or timeline entry that is hidden from other readers although its page may be open: a restore leaves it in the copy. */
const HIDDEN = `'{"kept_hidden": true}'::jsonb`;
const hidden = (tbl: string, ownerOnly: string) => `CASE WHEN EXISTS (SELECT 1 FROM needs_rederive n WHERE n.derived_table = '${tbl}' AND n.derived_id = t.id::text)
  OR ${ownerOnly} THEN ${HIDDEN} ELSE '{}'::jsonb END`;
const inputsOf = (tbl: string) => `JOIN ${tbl} x ON x.page_id = k.page_id JOIN derivation_inputs t ON t.derived_table = '${tbl}' AND t.derived_id = x.id::text`;

/** What a copy holds, per table: the row as JSON and the rows of `t` that belong to the copied page `k`. */
const COPIED: ReadonlyArray<readonly [tbl: string, data: string, from: string]> = [
  ['pages', `to_jsonb(t) - 'search_vector'`, 'JOIN pages t ON t.id = k.page_id'],
  ['page_versions', 'to_jsonb(t)', 'JOIN page_versions t ON t.page_id = k.page_id'],
  ['raw_data', 'to_jsonb(t)', 'JOIN raw_data t ON t.page_id = k.page_id'],
  ['timeline_entries', `to_jsonb(t) || ${named('timeline_entries')} || ${hidden('timeline_entries', ownerOnlyTimelineSql('t', 'mode'))}`, 'JOIN timeline_entries t ON t.page_id = k.page_id'],
  ['takes', `to_jsonb(t) - 'embedding' || ${hidden('takes', ownerOnlyTakeSql('t', 'mode'))}`, 'JOIN takes t ON t.page_id = k.page_id'],
  ['facts', `to_jsonb(t) - 'embedding'`, `JOIN facts t ON t.source_id = k.source_id AND ${PAGE_FACTS}`],
  ['tags', 'to_jsonb(t)', 'JOIN tags t ON t.page_id = k.page_id'],
  ['links', `to_jsonb(t) || ${named('links')}`, 'JOIN links t ON k.page_id IN (t.from_page_id, t.to_page_id)'],
  ['link_transitions', `to_jsonb(t) || ${named('link_transitions')}`, 'JOIN link_transitions t ON k.page_id IN (t.from_page_id, t.to_page_id)'],
  ['files', 'to_jsonb(t)', 'JOIN files t ON t.page_id = k.page_id OR (t.page_id IS NULL AND t.page_slug = k.slug AND (t.source_id = k.source_id OR t.source_id IS NULL))'],
  ['page_aliases', 'to_jsonb(t)', 'JOIN page_aliases t ON t.source_id = k.source_id AND t.slug = k.slug'],
  ['slug_aliases', 'to_jsonb(t)', 'JOIN slug_aliases t ON t.source_id = k.source_id AND t.canonical_slug = k.slug'],
  ['entity_identities', 'to_jsonb(t)', 'JOIN entity_identities t ON t.page_id = k.page_id'],
  ['guest_marks', 'to_jsonb(t)', 'JOIN guest_marks t ON t.page_id = k.page_id'],
  ['guest_promotions', 'to_jsonb(t)', 'JOIN guest_promotions t ON t.guest_page_id = k.page_id'],
  ['derivation_inputs', 'to_jsonb(t)', `JOIN derivation_inputs t ON t.derived_table = 'pages' AND t.derived_id = k.page_id::text`],
  ['derivation_inputs', 'to_jsonb(t)', inputsOf('takes')],
  ['derivation_inputs', 'to_jsonb(t)', inputsOf('timeline_entries')],
  ['page_label_guards', 'to_jsonb(t)', 'JOIN page_label_guards t ON t.page_id = k.page_id'],
  ['page_body_manifest', 'to_jsonb(t)', 'JOIN page_body_manifest t ON t.page_id = k.page_id AND t.staging_id IS NULL'],
  ['page_segment_texts', `to_jsonb(t) || jsonb_build_object('body', convert_from(t.body, 'UTF8'))`,
    `JOIN page_segment_texts t ON t.source_id = k.source_id AND t.sha256 IN (SELECT m.sha256 FROM page_body_manifest m WHERE m.page_id = k.page_id AND m.staging_id IS NULL)`],
];

/** Something other than the page's own labels keeps readers from it: a folder rule, its origins, an owner-only source, or an ordered purge that hid it. */
export const LIMITED_SQL = `(${folderRestrictedSql('p')} OR NOT ${originAllowedSql('p')} OR gbrain_owner_only_lineage_strict('pages', p.id)
  OR EXISTS (SELECT 1 FROM needs_rederive n WHERE n.derived_table = 'pages' AND n.derived_id = p.id::text))`;

/**
 * Copies the deleted pages `ids`, inside the transaction that erases them. Throws when one can't be copied. A failed
 * cleanup's reason is stored where other callers can read it, so the error says only that nothing was erased. A page
 * whose records GBrain moved to another page belongs to that page (moved-on.ts).
 */
export async function keepPages(tx: BrainEngine, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  if ((await rowSecurityTables(tx, [...COPIED.map(([tbl]) => tbl), 'needs_rederive'])).length) throw new Error('Row-level security can hide rows of this page from the database role gbrain runs as, so nothing was erased. Run gbrain as the role that owns its tables, or as one with BYPASSRLS.');
  try {
    await copyMovedPages(tx, ids, await readMovedOn(tx, ids));
  } catch (error) {
    if (!/kept_page/.test(String((error as Error).message))) throw error;
    console.error(`[gbrain] The copy the nightly cleanup keeps could not be written: ${(error as Error).message}`);
    throw Object.assign(new Error('A step before the erase failed, so nothing was erased. The output of gbrain on the brain host has the reason.'), { code: (error as { code?: string }).code });
  }
}

/** The copy of a page that moved on is the other page's too. Where that one was purged by order since, there is nothing left to keep: neither it nor a copy of it is there. */
async function copyMovedPages(tx: BrainEngine, ids: readonly number[], moved: ReadonlyMap<number, number>): Promise<void> {
  if (!moved.size) return await copyPages(tx, ids);
  const others = [...new Set(moved.values())];
  // Waits for a purge of the other page that is under way, and holds a later one back until the copy is there for it to find.
  const to = new Map((await tx.executeRaw<{ id: number; slug: string }>('SELECT id, slug FROM pages WHERE id = ANY($1::int[]) ORDER BY id FOR KEY SHARE', [others])).map(row => [Number(row.id), row.slug]));
  for (const row of await tx.executeRaw<{ id: number; slug: string | null }>(`SELECT t.id, (SELECT k.slug FROM kept_pages k WHERE ${keptOfPagesSql('k', "'{}'::text[]", 'ARRAY[t.id]')} ORDER BY k.id DESC LIMIT 1) AS slug FROM unnest($1::bigint[]) AS t(id)`,
    [others.filter(id => !to.has(id))])) if (row.slug !== null) to.set(Number(row.id), row.slug);
  const kept = ids.filter(id => !moved.has(Number(id)) || to.has(moved.get(Number(id))!));
  await copyPages(tx, kept);
  const now = kept.filter(id => moved.has(Number(id))).map(id => ({ id: Number(id), page: moved.get(Number(id))!, slug: to.get(moved.get(Number(id))!)! }));
  await tx.executeRaw(`INSERT INTO kept_page_rows (kept_id, tbl, data) SELECT (SELECT max(k.id) FROM kept_pages k WHERE k.page_id = n.id AND k.restored_at IS NULL), 'now_at', jsonb_build_object('page', n.page, 'slug', n.slug)
    FROM jsonb_to_recordset($1::text::jsonb) AS n(id bigint, page bigint, slug text)`, [JSON.stringify(now)]);
}

async function copyPages(tx: BrainEngine, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  const kept = (await tx.executeRaw<{ id: number }>(`INSERT INTO kept_pages (source_id, slug, page_id, deleted_at, closed, limited)
    SELECT p.source_id, p.slug, p.id, p.deleted_at, (NOT ${privacyPartSql('p')} OR ${privacyAliasSql('p')} OR ${LIMITED_SQL}), ${LIMITED_SQL}
    FROM pages p WHERE p.id = ANY($1::int[]) AND p.deleted_at IS NOT NULL RETURNING id`, [[...ids]])).map(row => Number(row.id));
  if (kept.length !== ids.length) throw new Error(`Only ${kept.length} of ${ids.length} deleted pages could be read, so none was erased.`);
  // A page that was only half back goes again, so the older, fuller copy it came from was never restored.
  await tx.executeRaw('UPDATE kept_pages k SET restored_at = NULL FROM pages p WHERE p.id = ANY($1::int[]) AND p.id = k.page_id AND p.source_id = k.source_id AND p.deleted_at = k.restored_at', [[...ids]]);
  for (const [tbl, data, from] of COPIED) {
    await tx.executeRaw(`INSERT INTO kept_page_rows (kept_id, tbl, data) SELECT k.id, '${tbl}', ${data} FROM kept_pages k ${from} WHERE k.id = ANY($1::bigint[])`, [kept]);
  }
}

const fromPages = (tbl: string) => OTHER_PAGES[tbl]!.map(column => `r.data->>'${column}' = ANY($1::text[]) OR r.data->'named'->>'${column}' = ANY($2::text[])`).join(' OR ');
/** Rows of other pages' copies that came from one of the pages: a link with its sentence, a timeline entry an event page made. */
export const KEPT_FROM_PAGES_SQL = `FROM kept_page_rows r WHERE ${Object.keys(OTHER_PAGES).map(tbl => `(r.tbl = '${tbl}' AND (${fromPages(tbl)}))`).join(' OR ')}`;
export const keptFromPagesParams = (sourceId: string, slugs: readonly string[], pageIds: readonly number[]) => [pageIds.map(String), slugs.map(slug => `${sourceId}/${slug}`)];

/** Names a copy by its page and when that page was deleted, so that a copy of the same deletion made in another brain has the same name. */
const copyKeySql = (k: string) => `(${k}.source_id || '/' || ${k}.slug || ' ' || to_char(${k}.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))`;

/**
 * What an ordered purge of pages removes: the copies at those names and of those pages, those whose text they have now, and rows from those pages in
 * other copies (`rowsOf`: only those of these pages). Returns how many of each, the stored files only the copies still
 * needed, and by name (copyKeySql) the copies it dropped and those it took rows from.
 */
export async function dropKeptPages(tx: Sql, sourceId: string, which: { slugs?: readonly string[]; pageIds?: readonly number[]; ids?: readonly number[]; rowsOf?: { slugs: readonly string[]; pageIds: readonly number[] } }): Promise<{ copies: number; rows: number; files: DroppedFile[]; dropped: string[]; cut: string[] }> {
  const slugs = which.slugs ?? [], pageIds = which.pageIds ?? [];
  const dropped = await tx.executeRaw<{ id: number; page_id: number; key: string }>(`SELECT k.id, k.page_id, ${copyKeySql('k')} AS key FROM kept_pages k WHERE ${keptAnywhereSql('k', '$1', '$2::text[]', '$3::bigint[]')} OR k.id = ANY($4::bigint[]) FOR UPDATE`,
    [sourceId, [...slugs], [...pageIds], [...which.ids ?? []]]), gone = dropped.map(row => Number(row.id));
  const files = !gone.length ? [] : await tx.executeRaw<DroppedFile & { needed: boolean }>(`SELECT r.data->>'storage_path' AS path, r.data->'metadata' AS metadata, r.data->>'content_hash' AS content_hash,
      EXISTS (SELECT 1 FROM files f WHERE f.storage_path = r.data->>'storage_path')
      OR EXISTS (SELECT 1 FROM kept_page_rows o WHERE o.tbl = 'files' AND o.kept_id <> ALL($1::bigint[]) AND o.data->>'storage_path' = r.data->>'storage_path') AS needed FROM kept_page_rows r WHERE r.kept_id = ANY($1::bigint[]) AND r.tbl = 'files'
    AND r.data->>'storage_path' <> ''`, [gone]);
  if (gone.length) await tx.executeRaw('DELETE FROM kept_pages WHERE id = ANY($1::bigint[])', [gone]);
  const erased = [...new Set([...pageIds, ...which.rowsOf?.pageIds ?? [], ...dropped.map(copy => Number(copy.page_id))])].filter(id => id > 0);
  await dropRowsPagesLost(tx, erased);
  await dropSetAsideOfErased(tx, [...erased, ...gone.map(id => -id)]);
  await passOn(tx, files.filter(file => file.needed));
  const from = which.rowsOf ?? { slugs, pageIds };
  const rows = from.slugs.length || from.pageIds.length ? await tx.executeRaw<{ key: string }>(`DELETE ${KEPT_FROM_PAGES_SQL} RETURNING (SELECT ${copyKeySql('k')} FROM kept_pages k WHERE k.id = kept_id) AS key`, keptFromPagesParams(sourceId, from.slugs, from.pageIds)) : [];
  return { copies: gone.length, rows: rows.length, files: files.filter(file => !file.needed), dropped: dropped.map(copy => copy.key), cut: [...new Set(rows.map(row => row.key))] };
}

/**
 * What a page purge removes when it is replayed in a restored brain, which may have been used since the backup. It drops
 * the copies the purge recorded (`copies`), a copy of the page or at its name that was there at a known backup time, a copy
 * of the page with a recorded text, and one that adds nothing to a copy that goes. The page is known by its number and the
 * time it was made; a purge read from the original database has no list of copies. From the copies the purge
 * took rows from (`cut`), and those from before the backup, it takes the rows of that name and number. Every other copy
 * stays. Returned are the numbers of those that go, and those that stay but can hold text the purge removed: later copies
 * of the page, and copies with rows of the page that can't be told from what was written since.
 */
export async function dropReplayedCopies(tx: Sql, sourceId: string, purge: { slug: string; pageId?: number; created?: string; existedBy: string | null; backup: string | null; copies: readonly string[]; cut: readonly string[]; hashes: readonly string[]; lifetimes?: readonly string[]; restoredId?: number }): Promise<{ gone: number[]; named: Array<{ id: number; slug: string; source_id: string }> }> {
  const then = purge.backup !== null && purge.existedBy !== null && Date.parse(purge.existedBy) < Date.parse(purge.backup) ? purge.existedBy : purge.backup;
  const lifetime = purge.lifetimes ? 'OR p.page_id IN (SELECT l.page_id FROM belief_page_lifetimes l WHERE l.source_id = $1 AND l.page_lifetime = ANY($10::uuid[]))' : '';
  const dated = `CASE WHEN $6::text IS NULL THEN p.created_at <= $8::timestamptz ELSE ${CREATED_SQL.p} = $6 END`;
  const copies = (await tx.executeRaw<{ id: number; slug: string; page_id: number; listed: boolean; mine: boolean; stated: boolean; there: boolean; maybe: boolean; now_at: string[] }>(`SELECT p.id, p.slug, p.page_id, p.hash = ANY($7::text[]) AS stated,
      ${copyKeySql('p')} = ANY($2::text[]) AS listed, COALESCE(LEAST(p.kept_at, GREATEST(p.updated, p.deleted_at)) <= $3::timestamptz, false) AS there,
      ARRAY(SELECT n.data->>'page' FROM kept_page_rows n WHERE n.kept_id = p.id AND n.tbl = 'now_at' AND n.data->>'page' IS NOT NULL) AS now_at,
      COALESCE(p.page_id <> 0 AND p.first_id = $5::bigint AND ${dated}, false) AS maybe,
      COALESCE(CASE WHEN $5::bigint IS NULL THEN p.slug = $4 AND p.hash = ANY($7::text[]) ELSE p.page_id = $5::bigint END AND ${dated}, false) OR p.page_id <> 0 AND (COALESCE(p.page_id = $9::bigint, false) ${lifetime}) AS mine
    FROM (SELECT k.*, (r.data->>'id')::bigint AS first_id, (r.data->>'created_at')::timestamptz AS created_at, (r.data->>'updated_at')::timestamptz AS updated, COALESCE(r.data->>'content_hash', '') AS hash
      FROM kept_pages k JOIN kept_page_rows r ON r.kept_id = k.id AND r.tbl = 'pages' WHERE k.source_id = $1 OR ${copyKeySql('k')} = ANY($2::text[])) p`,
  [sourceId, [...purge.copies], then, purge.slug, purge.pageId ?? null, purge.created ?? null, [...purge.hashes], purge.existedBy, purge.restoredId ?? null, ...purge.lifetimes ? [purge.lifetimes] : []])).map(copy => ({ ...copy, id: Number(copy.id), page_id: Number(copy.page_id) }));
  const known = copies.filter(copy => copy.listed || copy.there && (copy.mine || copy.slug === purge.slug) || copy.mine && copy.stated), gone = [...known], edited: typeof copies = [];
  // In a restored brain another page can have the purged page's number; the rows with that number are its own then.
  const number = purge.pageId ?? 0, other = copies.some(copy => copy.page_id === number && !copy.mine)
    || (await tx.executeRaw(`SELECT 1 FROM pages p WHERE p.id = $1::int AND NOT (p.source_id = $2 AND CASE WHEN $3::text IS NULL THEN p.created_at <= $4::timestamptz ELSE ${CREATED_SQL.p} = $3 END)`, [number, sourceId, purge.created ?? null, purge.existedBy])).length > 0;
  // The purged page's numbers in this brain. A copy of a page that was moved into it can have its text.
  const own = new Set([other ? 0 : number, purge.restoredId, ...copies.filter(copy => copy.mine).map(copy => copy.page_id)].filter(Boolean));
  for (const copy of copies.filter(one => !known.includes(one))) {
    const earlier = known.filter(old => old.page_id === copy.page_id && old.page_id).map(old => old.id);
    if (earlier.length && await addsNoText(tx, copy.id, earlier)) gone.push(copy);
    // `maybe`: a copy brought back has a new number and keeps the old one in its text. After a move to another engine that can be another page's.
    else if (copy.mine || copy.maybe || copy.now_at.some(page => own.has(Number(page))) || earlier.length) edited.push(copy);
  }
  await dropKeptPages(tx, sourceId, { ids: gone.map(copy => copy.id) });
  // A page brought back from its copy, live or in a copy that stays, still has its number, and its rows are its own.
  const numbers = [...gone.map(copy => copy.page_id), ...(purge.restoredId === undefined ? [] : [purge.restoredId])];
  const back = new Set((await tx.executeRaw<{ id: number }>('SELECT id FROM pages WHERE id = ANY($1::int[]) UNION SELECT page_id FROM kept_pages WHERE page_id = ANY($1::bigint[])', [numbers])).map(row => Number(row.id)));
  await tx.executeRaw(`DELETE ${KEPT_FROM_PAGES_SQL}`, keptFromPagesParams(sourceId, [], numbers.filter(id => id && !back.has(id))));
  await tx.executeRaw(`DELETE FROM kept_page_rows WHERE id IN (SELECT r.id ${KEPT_FROM_PAGES_SQL}) AND kept_id IN (SELECT p.id FROM kept_pages p WHERE ${copyKeySql('p')} = ANY($3::text[]) OR p.kept_at <= $4::timestamptz)`,
    [...keptFromPagesParams(sourceId, [purge.slug], purge.pageId === undefined ? [] : [purge.pageId]), [...purge.cut], then]);
  const named = await tx.executeRaw<{ id: number; slug: string; source_id: string }>(`SELECT k.id, k.slug, k.source_id FROM kept_pages k WHERE k.id = ANY($3::bigint[]) OR k.id IN (SELECT r.kept_id ${KEPT_FROM_PAGES_SQL}) ORDER BY k.id`,
    [...keptFromPagesParams(sourceId, [], [...(other ? [] : [number]), ...[...gone, ...edited].map(copy => copy.page_id)].filter(Boolean)), edited.map(copy => copy.id)]);
  return { gone: gone.map(copy => copy.id), named: named.map(copy => ({ ...copy, id: Number(copy.id) })) };
}

/** A deleted source takes its sentences and events out of the copies of other sources; its own copies go with its row. */
export async function dropKeptFromSource(tx: Sql, sourceId: string): Promise<void> {
  await dropSetAsideOfSource(tx, sourceId);
  await tx.executeRaw(`DELETE FROM kept_page_rows r WHERE ${Object.entries(OTHER_PAGES).map(([tbl, columns]) => `(r.tbl = '${tbl}' AND (${columns.map(column => `starts_with(r.data->'named'->>'${column}', $1)`).join(' OR ')}))`).join(' OR ')}`, [`${sourceId}/`]);
}

/** The stored files among `paths` that no copy still lists, so a purge may delete them. */
export async function blobsNoCopyNeeds(tx: Sql, paths: readonly string[]): Promise<string[]> {
  if (!paths.length) return [];
  const needed = new Set((await tx.executeRaw<{ path: string }>(`SELECT DISTINCT data->>'storage_path' AS path FROM kept_page_rows WHERE tbl = 'files' AND data->>'storage_path' = ANY($1::text[])`, [[...paths]])).map(row => row.path));
  return paths.filter(path => !needed.has(path));
}

/** What was made from something an ordered purge removed or hid, as the live rows stay hidden: a copied page comes back closed, and a take or timeline entry stays in its copy. */
export async function closeKeptDerived(tx: Sql, purged: readonly DerivationRef[]): Promise<void> {
  const made = `SELECT DISTINCT r.kept_id, r.data->>'derived_table' AS tbl, r.data->>'derived_id' AS id FROM kept_page_rows r
    WHERE r.tbl = 'derivation_inputs' AND (r.data->>'input_table') || ':' || (r.data->>'input_id') = ANY($1::text[])`;
  for (let refs = purged.map(ref => `${ref.table}:${ref.id}`); refs.length;) {
    const pages = await tx.executeRaw<{ id: string }>(`WITH made AS (${made}) UPDATE kept_pages k SET closed = true, limited = true FROM made
      WHERE made.tbl = 'pages' AND k.id = made.kept_id AND NOT (k.closed AND k.limited) RETURNING made.id`, [refs]);
    const rows = await tx.executeRaw<{ tbl: string; id: string }>(`WITH made AS (${made}) UPDATE kept_page_rows t SET data = t.data || ${HIDDEN} FROM made
      WHERE made.tbl <> 'pages' AND t.kept_id = made.kept_id AND t.tbl = made.tbl AND t.data->>'id' = made.id AND NOT t.data ? 'kept_hidden' RETURNING t.tbl, made.id`, [refs]);
    refs = [...pages.map(row => `pages:${row.id}`), ...rows.map(row => `${row.tbl}:${row.id}`)];
  }
}

/** A restore puts the rows back first and opens the page second. True where the second step never happened: the page is still deleted, as the first step left it. */
const HALFWAY_SQL = 'EXISTS (SELECT 1 FROM pages h WHERE h.id = k.page_id AND h.source_id = k.source_id AND h.deleted_at = k.restored_at)';
/** The name of the page such a restore left behind, null when there is none. */
export const stoppedAt = async (engine: Sql, id: number): Promise<string | null> =>
  (await engine.executeRaw<{ slug: string }>('SELECT p.slug FROM kept_pages k JOIN pages p ON p.id = k.page_id AND p.source_id = k.source_id WHERE k.id = $1 AND p.deleted_at = k.restored_at', [id]))[0]?.slug ?? null;

/** How many copies the brain holds; 0 on a database from before they existed. */
export async function countKeptPages(engine: Sql, sourceId: string | null = null): Promise<number> {
  const [table] = await engine.executeRaw<{ there: boolean }>("SELECT to_regclass('kept_pages') IS NOT NULL AS there");
  return table?.there ? Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM kept_pages WHERE $1::text IS NULL OR source_id = $1', [sourceId]))[0]!.n) : 0;
}

export async function listKeptPages(engine: Sql, opts: { sourceId?: string; slug?: string; id?: number } = {}): Promise<KeptPage[]> {
  const rows = await engine.executeRaw<KeptPage>(`SELECT id, source_id, slug, page_id, deleted_at, kept_at, closed, limited, CASE WHEN ${HALFWAY_SQL} THEN NULL ELSE restored_at END AS restored_at FROM kept_pages k
    WHERE ($1::text IS NULL OR source_id = $1) AND ($2::text IS NULL OR slug = $2) AND ($3::bigint IS NULL OR id = $3) ORDER BY kept_at DESC, id DESC`,
  [opts.sourceId ?? null, opts.slug ?? null, opts.id ?? null]);
  const at = (value: string | null) => value === null ? null : new Date(value).toISOString();
  return rows.map(row => ({ ...row, id: Number(row.id), page_id: Number(row.page_id), deleted_at: at(row.deleted_at)!, kept_at: at(row.kept_at)!, restored_at: at(row.restored_at) }));
}

/** Every row of a copy, by table. */
export async function readKeptRows(engine: Sql, id: number): Promise<Record<string, Array<Record<string, unknown>>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const row of await engine.executeRaw<{ tbl: string; data: Record<string, unknown> }>('SELECT tbl, data FROM kept_page_rows WHERE kept_id = $1 ORDER BY id', [id])) (out[row.tbl] ??= []).push(row.data);
  return out;
}

/** Inserts the copied rows of `tbl` with `set` laid over each; columns the table has gained since keep their default, and one the copied row lost with its table's default gets what the repair gives it (table-rules.ts). Returns the new `returning` values. */
async function putRows(tx: Sql, keptId: number, tbl: string, set: Record<string, unknown>, opts: { omit?: readonly string[]; where?: string; data?: string; order?: string; returning?: string } = {}): Promise<unknown[]> {
  const data = opts.data ?? 'k.data || $2::text::jsonb', where = `k.kept_id = $1 AND k.tbl = '${tbl}'${opts.where ? ` AND ${opts.where}` : ''}`;
  const columns = (await tx.executeRaw<{ name: string; raw: string }>(`SELECT quote_ident(a.attname) AS name, a.attname AS raw FROM pg_attribute a WHERE a.attrelid = '${tbl}'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attgenerated = '' AND a.attname <> ALL($2::text[]) AND EXISTS (SELECT 1 FROM kept_page_rows k WHERE k.kept_id = $1 AND k.tbl = '${tbl}' AND k.data ? a.attname) ORDER BY a.attnum`,
  [keptId, [...opts.omit ?? []]])).map(({ name, raw }) => { const lost = lostValue(tbl, raw); return { name, value: lost ? `coalesce(r.${name}, ${lost})` : `r.${name}` }; });
  if (!columns.length) return [];
  return (await tx.executeRaw<{ value: unknown }>(`INSERT INTO ${tbl} (${columns.map(column => column.name).join(', ')}) SELECT ${columns.map(column => column.value).join(', ')}
    FROM kept_page_rows k, jsonb_populate_record(NULL::${tbl}, ${data}) r WHERE ${where} ORDER BY ${opts.order ?? 'k.id'} ON CONFLICT DO NOTHING RETURNING ${opts.returning ?? 'NULL'} AS value`, [keptId, JSON.stringify(set)])).map(row => row.value);
}

/** Puts back what a restored row was made from, under its new id. Inputs from a source that is gone went with it. */
const putInputs = (tx: Sql, keptId: number, tbl: string, id: { old: string; now: number }, page: { old: string; now: number }) => putRows(tx, keptId, 'derivation_inputs', { derived_id: String(id.now) }, {
  data: `k.data || $2::text::jsonb || CASE WHEN k.data->>'input_table' = 'pages' AND k.data->>'input_id' = '${Number(page.old)}' THEN '{"input_id": "${page.now}"}'::jsonb ELSE '{}'::jsonb END`,
  where: `k.data->>'derived_table' = '${tbl}' AND k.data->>'derived_id' = '${Number(id.old)}' AND (k.data->>'source_id' IS NULL OR EXISTS (SELECT 1 FROM sources s WHERE s.id = k.data->>'source_id'))` });

/** Puts the page's own takes or timeline entries back, except those hidden from other readers and entries whose event page is gone: live, they go with it. */
async function putPageRows(tx: Sql, keptId: number, tbl: 'takes' | 'timeline_entries', page: { old: string; now: number }): Promise<void> {
  const mine = `NOT k.data ? 'kept_hidden' AND (k.data->>'event_page_id' IS NULL OR EXISTS (SELECT 1 FROM pages e WHERE e.id = (k.data->>'event_page_id')::int))`;
  const made = `EXISTS (SELECT 1 FROM kept_page_rows d WHERE d.kept_id = k.kept_id AND d.tbl = 'derivation_inputs' AND d.data->>'derived_table' = '${tbl}' AND d.data->>'derived_id' = k.data->>'id')`;
  await putRows(tx, keptId, tbl, { page_id: page.now }, { omit: ['id'], where: `${mine} AND NOT ${made}` });
  for (const row of await tx.executeRaw<{ id: number; old: string }>(`SELECT k.id, k.data->>'id' AS old FROM kept_page_rows k WHERE k.kept_id = $1 AND k.tbl = '${tbl}' AND ${mine} AND ${made} ORDER BY k.id`, [keptId])) {
    const [now] = await putRows(tx, keptId, tbl, { page_id: page.now }, { omit: ['id'], where: `k.id = ${Number(row.id)}`, returning: 'id' });
    if (now !== undefined) await putInputs(tx, keptId, tbl, { old: row.old, now: Number(now) }, page);
  }
}

/**
 * Puts the facts filed in the page's text back with the tier and history they had; restore_page finds them by row number, as
 * it does within the 72 hours. The write gate's mark on a fact that reads like an instruction isn't in the copy, so it is made
 * again. Ended facts left at `slug` by a page that is gone give up their row numbers first, or they would keep these out.
 */
async function putPageFacts(tx: BrainEngine, keptId: number, sourceId: string, slug: string): Promise<void> {
  await tx.executeRaw('UPDATE facts SET row_num = NULL WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL AND expired_at IS NOT NULL', [sourceId, slug]);
  const back = await putRows(tx, keptId, 'facts', { source_markdown_slug: slug }, { omit: ['id', 'superseded_by', 'consolidated_at', 'consolidated_into', 'embedded_at', 'embedding_model', 'embedded_text_hash'],
    data: `k.data || $2::text::jsonb || CASE WHEN k.data->>'entity_slug' = k.data->>'source_markdown_slug' THEN jsonb_build_object('entity_slug', $2::text::jsonb->>'source_markdown_slug') ELSE '{}'::jsonb END`,
    where: `k.data->>'row_num' IS NOT NULL AND k.data->>'expired_at' IS NULL`, returning: `jsonb_build_object('id', id, 'fact', fact, 'context', context, 'source', source, 'tier', trust_tier)` });
  if (!back.length) return;
  const cfg = await loadWriteGateConfig(tx);
  for (const { id, tier, ...fact } of back as Array<GateFactRow & { id: number; tier: string }>) {
    const assessment = assessFactForGate(fact, gateInput({ tier: storedTrustTier(tier), origin: null }, null), cfg);
    if (assessment.verdict !== 'allow') await recordWriteGateReceipt(tx, { targetTable: 'facts', targetId: id, sourceId, assessment: { ...assessment, verdict: 'flag' } });
  }
}

/**
 * Whether the deleted page `pageId` was just put back from a copy, is too long to be read whole and has a facts table: a row
 * there may have no fact row that says who wrote it, so its restore can't keep the page at the owner's tier.
 */
export async function longPageFromCopyWithFacts(tx: Sql, pageId: number): Promise<boolean> {
  return (await tx.executeRaw(`SELECT 1 FROM kept_pages k JOIN pages p ON p.id = k.page_id AND p.deleted_at = k.restored_at
    WHERE k.page_id = $1 AND EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.page_id = p.id AND m.staging_id IS NULL AND m.gen_to IS NULL AND m.facts_slots <> '[]'::jsonb) LIMIT 1`, [pageId])).length > 0;
}

/** Why the copy can't come back at `slug`, checked before anything is submitted and again under the page's lock. */
export async function assertKeptName(engine: Sql, sourceId: string, slug: string): Promise<void> {
  const [there] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
  if (there) throw opError('kept_name_in_use', `There is already a ${there.deleted ? 'deleted ' : ''}page named ${slug} in source ${sourceId}.`,
    'Nothing was changed. Bring the copy back under another name: add --to <new name>.');
}

/**
 * Refuses a name under which a sync would take the page for its item's old one, and delete it with what its owner wrote on it: its own name once
 * the item has another page, and one that a connector gives the item. `stopped`: the page is at its own name already, still deleted.
 */
export async function assertNotItems(engine: BrainEngine, keptId: number, kept: { source_id: string; slug: string }, slug: string, stopped = false): Promise<void> {
  const [ids] = await engine.executeRaw<Record<string, string | null>>(`SELECT ${ITEM_IDS.map(key => `data->'frontmatter'->>'${key}' AS ${key}`).join(', ')} FROM kept_page_rows WHERE kept_id = $1 AND tbl = 'pages'`, [keptId]);
  for (const key of ITEM_IDS) {
    const id = ids?.[key];
    if (!id) continue;
    if (slug !== kept.slug) {
      if (endsInHashOf(slug, id)) throw opError('kept_name_in_use', `${slug} is a name that a sync gives this page's item, so it would write over the page.`, 'Nothing was changed. Choose another name after --to.');
      continue;
    }
    const other = (await pagesNamingItem(engine, kept.source_id, key, id)).find(page => page.live && page.own && page.slug !== slug);
    if (other) throw opError('kept_name_in_use', `${other.slug} is the page of the same item now, so the next sync would take ${slug} for its old one and delete it.`,
      `Nothing was changed. ${stopped ? 'An earlier restore stopped halfway at this name. After the nightly cleanup has erased that page, 72 hours after it came back, bring' : 'Bring'} the copy back under another name: add --to <new name>.`);
  }
}

/** A purge can have cut words out of a long page's copy: its hash, and the running one each segment carries, are made again from the text that is there, a few segments at a time. */
async function rehashSegments(tx: Sql, pageId: number, page: PageInput, tags: string[]): Promise<string> {
  const hash = ContentHashStream.begin(page);
  for (let after: string | null = null; ;) {
    const rows: Array<{ seq: string; region: string; body: string }> = await tx.executeRaw(`SELECT m.seq::text AS seq, m.region, convert_from(t.body, 'UTF8') AS body FROM page_body_manifest m JOIN page_segment_texts t ON t.source_id = m.source_id AND t.sha256 = m.sha256
      WHERE m.page_id = $1 AND m.staging_id IS NULL AND m.gen_to IS NULL AND ($2::int IS NULL OR m.seq > $2::int) ORDER BY m.seq LIMIT 16`, [pageId, after]);
    if (!rows.length) return hash.finish({ frontmatter: page.frontmatter, tags });
    for (const row of rows) {
      if (row.region === 'timeline') hash.pushTimeline(row.body); else hash.pushTruth(row.body);
      await tx.executeRaw(`UPDATE page_body_manifest SET hash_state = decode($3, 'hex') WHERE page_id = $1 AND seq = $2::int AND staging_id IS NULL AND gen_to IS NULL`, [pageId, row.seq, Buffer.from(hash.exportState()).toString('hex')]);
    }
    after = rows.at(-1)!.seq;
  }
}

const KEPT_HEADER = `COALESCE(k.data->'frontmatter', '{}'::jsonb)`;
/** Under another name the page forgets its old file, which can be another page's by now: a file: address in `source_uri` names it too. */
const oldFileUri = async (tx: Sql, keptId: number, sameName: boolean): Promise<string[]> => sameName ? [] : (await tx.executeRaw<{ name: string }>(
  `SELECT 'source_uri' AS name FROM kept_page_rows WHERE kept_id = $1 AND tbl = 'pages' AND data->>'source_uri' LIKE 'file:%'`, [keptId])).map(row => row.name);

/**
 * Puts the page's older versions back in their order, closed where the page comes back closed. A sync tells by the oldest one
 * who made the page. One of a long page stays in the copy: the parts of its text that the page no longer has aren't put back.
 * So the history has a gap, as after a prune (version-prune.ts): nobody can check who may read why the version before it was replaced.
 */
async function putPageVersions(tx: Sql, keptId: number, pageId: number, labels: Record<string, unknown>, frontmatter: string): Promise<void> {
  await putRows(tx, keptId, 'page_versions', { page_id: pageId }, { omit: ['id'], order: `(k.data->>'id')::bigint`,
    where: `k.data->>'body_storage' IS DISTINCT FROM 'segmented'`,
    data: `k.data || $2::text::jsonb || jsonb_build_object('frontmatter', ${frontmatter} || '${JSON.stringify(labels)}'::jsonb,
      'trust_tier', COALESCE(k.data->>'trust_tier', 'unknown'), 'successor_pruned', (k.data->>'successor_pruned')::boolean IS TRUE OR (k.data->>'id')::bigint = ANY(ARRAY(SELECT v.id FROM (SELECT (n.data->>'id')::bigint AS id,
        lead(n.data->>'body_storage') OVER (ORDER BY (n.data->>'id')::bigint) AS next FROM kept_page_rows n WHERE n.kept_id = $1 AND n.tbl = 'page_versions') v WHERE v.next = 'segmented')))` });
  await tx.executeRaw(`UPDATE pages SET version_history_gap_at = now() WHERE id = $2 AND EXISTS (SELECT 1 FROM kept_page_rows WHERE kept_id = $1 AND tbl = 'page_versions' AND data->>'body_storage' = 'segmented')`, [keptId, pageId]);
}

/** SQL: header `frontmatter` with the item's id under another name: a page that comes back under another name is its owner's from now on, and no sync looks for it any more. */
const withoutItemSql = (frontmatter: string) => `COALESCE((SELECT jsonb_object_agg(CASE WHEN f.key IN (${ITEM_IDS.map(key => `'${key}'`).join(', ')}) THEN 'was_' || f.key ELSE f.key END, f.value) FROM jsonb_each(${frontmatter}) f), '{}'::jsonb)`;

/**
 * Puts the page of a copy back at `slug` as a deleted page, in one transaction: its text, older versions, labels, tags, takes, timeline,
 * raw data, attachments, guest mark and what it was made from. restore_page then opens it as it opens any deleted page.
 * Where something besides its own labels had closed it, it comes back closed to everyone but the owner.
 */
export async function putKeptPageBack(tx: BrainEngine, keptId: number, slug: string): Promise<{ page_id: number }> {
  const [kept] = await tx.executeRaw<{ source_id: string; slug: string; page_id: number; closed: boolean; limited: boolean }>(
    'SELECT source_id, slug, page_id, closed, limited FROM kept_pages WHERE id = $1 FOR UPDATE', [keptId]);
  if (!kept) throw opError('not_found', `There is no kept copy ${keptId}.`, 'List the copies with gbrain pages kept.');
  await assertKeptName(tx, kept.source_id, slug);
  await assertNotItems(tx, keptId, kept, slug);
  const [ids] = await tx.executeRaw<{ id: number; old: string }>(`SELECT CASE WHEN $1 > 0 AND NOT EXISTS (SELECT 1 FROM pages WHERE id = $1) THEN $1 ELSE nextval(pg_get_serial_sequence('pages', 'id')) END AS id,
    data->>'id' AS old FROM kept_page_rows WHERE kept_id = $2 AND tbl = 'pages'`, [Number(kept.page_id), keptId]);
  if (!ids) throw new Error(`The copy ${keptId} holds no page, so nothing was changed.`);
  const pageId = Number(ids.id), page = { page_id: pageId }, was = { old: ids.old, now: pageId };
  const frontmatter = slug === kept.slug ? KEPT_HEADER : withoutItemSql(KEPT_HEADER);
  const labels = { ...(kept.closed ? { visibility: 'private' } : {}), ...(kept.limited ? { readable_by: [] } : {}) };
  // The rows keep the writer, tier and origin they had: the owner asked for them back, he didn't write them.
  await withStoredAttribution(tx, () => withTrustPromotion(tx, 'user_confirmed', () => withTrustBackfill(tx, async () => {
    await putRows(tx, keptId, 'pages', { id: pageId, slug, ...(slug === kept.slug ? {} : { source_path: null, import_filename: null }) }, {
      omit: await oldFileUri(tx, keptId, slug === kept.slug),
      data: `k.data || $2::text::jsonb || jsonb_build_object('deleted_at', now(), 'frontmatter', ${frontmatter} || '${JSON.stringify(labels)}'::jsonb)` });
    await putRows(tx, keptId, 'page_segment_texts', {}, { data: `k.data || $2::text::jsonb || jsonb_build_object('body', '\\x' || encode(convert_to(k.data->>'body', 'UTF8'), 'hex'))` });
    await putRows(tx, keptId, 'page_body_manifest', page, { where: `k.data->>'gen_to' IS NULL` });
    await putPageVersions(tx, keptId, pageId, labels, frontmatter);
    await putRows(tx, keptId, 'tags', page, { omit: ['id'] });
    await putPageRows(tx, keptId, 'takes', was);
    await putPageRows(tx, keptId, 'timeline_entries', was);
    await putPageFacts(tx, keptId, kept.source_id, slug);
  })));
  await putRows(tx, keptId, 'raw_data', page, { omit: ['id'] });
  await putRows(tx, keptId, 'page_label_guards', page);
  await putRows(tx, keptId, 'guest_marks', page);
  await putRows(tx, keptId, 'guest_promotions', { guest_page_id: pageId }, { omit: ['id'] });
  await putInputs(tx, keptId, 'pages', was, was);
  await putRows(tx, keptId, 'files', { ...page, page_slug: slug }, { omit: ['id'] });
  await tx.executeRaw(`UPDATE files f SET page_id = $2, page_slug = $3 FROM kept_page_rows k WHERE k.kept_id = $1 AND k.tbl = 'files' AND f.storage_path = k.data->>'storage_path' AND f.page_id IS NULL`, [keptId, pageId, slug]);
  if (kept.closed) await raisePageLabelGuard(tx, kept.source_id, slug);
  const back = await tx.readPageSnapshot(slug, { sourceId: kept.source_id, includeDeleted: true });
  if (!back) throw new Error(`The copy ${keptId} did not come back, so nothing was changed.`);
  await tx.executeRaw('UPDATE pages SET content_hash = $2 WHERE id = $1', [pageId, back.page.body_storage === 'segmented' ? await rehashSegments(tx, pageId, back.page, back.tags) : contentHash({ ...back.page, tags: back.tags })]);
  await tx.executeRaw('UPDATE kept_pages SET restored_at = now(), page_id = $2 WHERE id = $1', [keptId, pageId]);
  await renumberSetAside(tx, { id: keptId, page_id: Number(kept.page_id) }, pageId);
  await tx.executeRaw(`DELETE FROM kept_page_rows WHERE kept_id = $1 AND tbl = 'now_at' AND (data->>'page')::bigint = $2::bigint`, [keptId, pageId]);
  await tx.executeRaw(`INSERT INTO kept_page_rows (kept_id, tbl, data) VALUES ($1, 'now_at', jsonb_build_object('page', $2::bigint, 'slug', $3::text))`, [keptId, pageId, slug]);
  await followRename(tx, pageId);
  return { page_id: pageId };
}
