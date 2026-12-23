/**
 * The owner's copies of deleted pages (tables: kept-pages-schema.ts). The nightly cleanup and the concept rebuild erase a
 * deleted page without anyone having ordered it, so both call keepPages first, in the transaction that erases: if the copy
 * can't be written, nothing is erased. A purge a person ordered keeps nothing and calls dropKeptPages, redactKeptClaims
 * and closeKeptDerived, so older copies hold no more of the purged content than the live brain does.
 *
 * Every function here is for the trusted local owner. No read path, count, doctor check or tool answer for another caller
 * may name these tables.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { DerivationRef } from '../facts/derivation-inputs.ts';
import { escapeFenceCell } from '../fence-shared.ts';
import { dropPurgedFenceRows } from '../facts/purge-overlay.ts';
import { extractedFromPageSql } from '../facts/gone-page-facts.ts';
import { reasonNeedle } from '../facts/purge-verify.ts';
import { folderRestrictedSql, originAllowedSql, privacyAliasSql, privacyPartSql } from '../search/private-visibility.ts';
import { contentHash } from '../utils.ts';
import { raisePageLabelGuard } from '../trust/page-write.ts';
import { opError } from '../ops/contract.ts';
import { withStoredAttribution, withTrustBackfill, withTrustPromotion } from './context.ts';

type Sql = Pick<BrainEngine, 'executeRaw'>;

/** Copies the owner can still be told about: `restored_at` is set once the page came back from this one. */
export interface KeptPage { id: number; source_id: string; slug: string; page_id: number; deleted_at: string; kept_at: string; closed: boolean; limited: boolean; restored_at: string | null }

const PAGE_FACTS = `(t.source_markdown_slug = k.slug OR ${extractedFromPageSql('t', 'k.slug')})`;

/** What a copy holds, per table: the row as JSON and the rows of `t` that belong to the copied page `k`. */
const COPIED: ReadonlyArray<readonly [tbl: string, data: string, from: string]> = [
  ['pages', `to_jsonb(t) - 'search_vector'`, 'JOIN pages t ON t.id = k.page_id'],
  ['page_versions', 'to_jsonb(t)', 'JOIN page_versions t ON t.page_id = k.page_id'],
  ['raw_data', 'to_jsonb(t)', 'JOIN raw_data t ON t.page_id = k.page_id'],
  ['timeline_entries', 'to_jsonb(t)', 'JOIN timeline_entries t ON t.page_id = k.page_id'],
  ['takes', `to_jsonb(t) - 'embedding'`, 'JOIN takes t ON t.page_id = k.page_id'],
  ['facts', `to_jsonb(t) - 'embedding'`, `JOIN facts t ON t.source_id = k.source_id AND ${PAGE_FACTS}`],
  ['tags', 'to_jsonb(t)', 'JOIN tags t ON t.page_id = k.page_id'],
  ['links', `to_jsonb(t) || jsonb_build_object('from_slug', f.slug, 'from_source', f.source_id, 'to_slug', o.slug, 'to_source', o.source_id)`,
    'JOIN links t ON k.page_id IN (t.from_page_id, t.to_page_id) JOIN pages f ON f.id = t.from_page_id JOIN pages o ON o.id = t.to_page_id'],
  ['files', 'to_jsonb(t)', 'JOIN files t ON t.page_id = k.page_id OR (t.page_id IS NULL AND t.page_slug = k.slug AND (t.source_id = k.source_id OR t.source_id IS NULL))'],
  ['page_aliases', 'to_jsonb(t)', 'JOIN page_aliases t ON t.source_id = k.source_id AND t.slug = k.slug'],
  ['slug_aliases', 'to_jsonb(t)', 'JOIN slug_aliases t ON t.source_id = k.source_id AND t.canonical_slug = k.slug'],
  ['derivation_inputs', 'to_jsonb(t)', `JOIN derivation_inputs t ON t.derived_table = 'pages' AND t.derived_id = k.page_id::text`],
  ['page_label_guards', 'to_jsonb(t)', 'JOIN page_label_guards t ON t.page_id = k.page_id'],
  ['page_body_manifest', 'to_jsonb(t)', 'JOIN page_body_manifest t ON t.page_id = k.page_id AND t.staging_id IS NULL'],
  ['page_segment_texts', `to_jsonb(t) || jsonb_build_object('body', convert_from(t.body, 'UTF8'))`,
    `JOIN page_segment_texts t ON t.source_id = k.source_id AND t.sha256 IN (SELECT m.sha256 FROM page_body_manifest m WHERE m.page_id = k.page_id AND m.staging_id IS NULL)`],
];

/** Something other than the page's own labels keeps readers from it: a folder rule, its origins, an owner-only source, or an ordered purge that hid it. */
const LIMITED_SQL = `(${folderRestrictedSql('p')} OR NOT ${originAllowedSql('p')} OR gbrain_owner_only_lineage_strict('pages', p.id)
  OR EXISTS (SELECT 1 FROM needs_rederive n WHERE n.derived_table = 'pages' AND n.derived_id = p.id::text))`;

/** Copies the deleted pages `ids`, inside the transaction that erases them. Throws when one can't be copied. */
export async function keepPages(tx: BrainEngine, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  const kept = (await tx.executeRaw<{ id: number }>(`INSERT INTO kept_pages (source_id, slug, page_id, deleted_at, closed, limited)
    SELECT p.source_id, p.slug, p.id, p.deleted_at, (NOT ${privacyPartSql('p')} OR ${privacyAliasSql('p')} OR ${LIMITED_SQL}), ${LIMITED_SQL}
    FROM pages p WHERE p.id = ANY($1::int[]) AND p.deleted_at IS NOT NULL RETURNING id`, [[...ids]])).map(row => Number(row.id));
  if (kept.length !== ids.length) throw new Error(`Only ${kept.length} of ${ids.length} deleted pages could be copied, so none was erased.`);
  for (const [tbl, data, from] of COPIED) {
    await tx.executeRaw(`INSERT INTO kept_page_rows (kept_id, tbl, data) SELECT k.id, '${tbl}', ${data} FROM kept_pages k ${from} WHERE k.id = ANY($1::bigint[])`, [kept]);
  }
}

/** What an ordered purge of pages removes: the copies at those names and of those pages. Returns how many, and the stored files only they still needed. */
export async function dropKeptPages(tx: Sql, sourceId: string, which: { slugs?: readonly string[]; pageIds?: readonly number[]; ids?: readonly number[] }): Promise<{ copies: number; blobs: string[] }> {
  const gone = (await tx.executeRaw<{ id: number }>(`SELECT id FROM kept_pages WHERE source_id = $1 AND (slug = ANY($2::text[]) OR page_id = ANY($3::bigint[]) OR id = ANY($4::bigint[])) FOR UPDATE`,
    [sourceId, [...which.slugs ?? []], [...which.pageIds ?? []], [...which.ids ?? []]])).map(row => Number(row.id));
  if (!gone.length) return { copies: 0, blobs: [] };
  const blobs = (await tx.executeRaw<{ path: string }>(`SELECT DISTINCT r.data->>'storage_path' AS path FROM kept_page_rows r WHERE r.kept_id = ANY($1::bigint[]) AND r.tbl = 'files'
    AND r.data->>'storage_path' <> '' AND NOT EXISTS (SELECT 1 FROM files f WHERE f.storage_path = r.data->>'storage_path')
    AND NOT EXISTS (SELECT 1 FROM kept_page_rows o WHERE o.tbl = 'files' AND o.kept_id <> ALL($1::bigint[]) AND o.data->>'storage_path' = r.data->>'storage_path')`, [gone])).map(row => row.path);
  await tx.executeRaw('DELETE FROM kept_pages WHERE id = ANY($1::bigint[])', [gone]);
  return { copies: gone.length, blobs };
}

/** The stored files among `paths` that no copy still lists, so a purge may delete them. */
export async function blobsNoCopyNeeds(tx: Sql, paths: readonly string[]): Promise<string[]> {
  if (!paths.length) return [];
  const needed = new Set((await tx.executeRaw<{ path: string }>(`SELECT DISTINCT data->>'storage_path' AS path FROM kept_page_rows WHERE tbl = 'files' AND data->>'storage_path' = ANY($1::text[])`, [[...paths]])).map(row => row.path));
  return paths.filter(path => !needed.has(path));
}

/** The fields of each copied row that hold what someone wrote; every other field is an id, a label or a number. */
const TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  pages: ['title', 'compiled_truth', 'timeline', 'frontmatter', 'truth_lead', 'timeline_lead', 'source_uri', 'write_origin', 'links_extract_failure', 'body_flags'],
  page_versions: ['title', 'compiled_truth', 'timeline', 'frontmatter', 'tags', 'change_reason', 'write_origin'],
  raw_data: ['source', 'data'], timeline_entries: ['source', 'summary', 'detail', 'write_origin'], tags: ['tag'], files: ['filename', 'metadata'],
  takes: ['claim', 'source', 'resolved_source', 'write_origin'],
  facts: ['fact', 'context', 'source', 'source_session', 'value', 'claim_metric', 'write_origin', 'source_window'],
  links: ['context'], page_aliases: ['alias_text', 'alias_norm'], slug_aliases: ['notes'],
  page_body_manifest: ['entry_state', 'protected_regions', 'facts_slots', 'outline'], page_segment_texts: ['body'],
};
/** A shorter claim ("yes", "2024") would cut words out of unrelated text; its facts, takes and fence rows still go. */
const MIN_NEEDLE = 8;
const PURGED = '[purged]';

const needleForms = (claims: readonly string[]) => [...new Set(claims.map(claim => claim.trim()).filter(claim => claim.length >= MIN_NEEDLE)
  .flatMap(claim => [claim, escapeFenceCell(claim), reasonNeedle(claim)]))].filter(Boolean).sort((a, b) => b.length - a.length);

/** `text` without the claims, ignoring case. `sameSize` keeps its byte length and lines (a segment's text is cut by offsets). */
function cutClaims(text: string, needles: readonly string[], sameSize = false): string {
  const cut = (hit: string) => sameSize ? hit.split('\n').map(line => '*'.repeat(Buffer.byteLength(line))).join('\n') : PURGED;
  let out = text;
  for (const needle of needles) out = out.replace(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu'), cut);
  // A case fold that changes the length (as in Turkish) can hide a match from the expression.
  const low = out.toLowerCase();
  return needles.some(needle => low.includes(needle.toLowerCase())) ? cut(out) : out;
}

const cutClaimsDeep = (value: unknown, needles: readonly string[]): unknown => typeof value === 'string' ? cutClaims(value, needles)
  : Array.isArray(value) ? value.map(item => cutClaimsDeep(item, needles))
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [cutClaims(key, needles), cutClaimsDeep(item, needles)])) : value;

const likeJson = (text: string) => JSON.stringify(text).slice(1, -1).toLowerCase();

/**
 * Removes purged claims from every copy of the source: their facts and takes, their rows in the page's fences, and their
 * text wherever a copy quotes it. The purge's tombstones must be written first. Returns the copied rows it changed or removed.
 */
export async function redactKeptClaims(tx: BrainEngine, sourceId: string, claims: readonly string[]): Promise<number> {
  if (!claims.length || !(await tx.executeRaw('SELECT 1 FROM kept_pages WHERE source_id = $1 LIMIT 1', [sourceId])).length) return 0;
  const needles = needleForms(claims);
  const removed = await tx.executeRaw<{ kept_id: number }>(`DELETE FROM kept_page_rows r USING kept_pages k WHERE k.id = r.kept_id AND k.source_id = $1 AND r.tbl IN ('facts', 'takes')
    AND gbrain_fact_fingerprint(COALESCE(r.data->>'fact', r.data->>'claim')) IN (SELECT gbrain_fact_fingerprint(c) FROM unnest($2::text[]) AS c) RETURNING r.kept_id`, [sourceId, [...claims]]);
  let changed = removed.length;
  const targets = await tx.executeRaw<{ id: number }>(`SELECT r.id FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE k.source_id = $1
    AND ((r.tbl IN ('pages', 'page_versions') AND r.kept_id = ANY($2::bigint[])) OR EXISTS (SELECT 1 FROM unnest($3::text[]) AS n WHERE strpos(lower(r.data::text), n) > 0))
    ORDER BY r.id FOR UPDATE OF r`, [sourceId, [...new Set(removed.map(row => Number(row.kept_id)))], [...new Set(needles.map(likeJson))]]);
  for (const target of targets) {
    const [row] = await tx.executeRaw<{ kept_id: number; tbl: string; slug: string; data: Record<string, unknown> }>(
      'SELECT r.kept_id, r.tbl, k.slug, r.data FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE r.id = $1', [target.id]);
    if (!row) continue;
    const next = { ...row.data };
    for (const field of TEXT_FIELDS[row.tbl] ?? []) {
      const value = next[field];
      if (row.tbl === 'page_segment_texts') next[field] = cutClaims(String(value ?? ''), needles, true);
      else if (typeof value === 'string' && (field === 'compiled_truth' || field === 'timeline')) next[field] = cutClaims(await dropPurgedFenceRows(tx, sourceId, value, row.slug), needles);
      else next[field] = cutClaimsDeep(value, needles);
    }
    if (JSON.stringify(next) === JSON.stringify(row.data)) continue;
    changed++;
    if (row.tbl === 'page_segment_texts') {
      const before = String(row.data.sha256);
      next.sha256 = `\\x${createHash('sha256').update(String(next.body)).digest('hex')}`;
      await tx.executeRaw(`UPDATE kept_page_rows SET data = data || jsonb_build_object('sha256', $2::text) WHERE kept_id = $1 AND tbl = 'page_body_manifest' AND data->>'sha256' = $3`, [row.kept_id, next.sha256, before]);
    }
    await tx.executeRaw('UPDATE kept_page_rows SET data = $2::text::jsonb WHERE id = $1', [target.id, JSON.stringify(next)]);
  }
  return changed;
}

/** Copied pages made from something an ordered purge removed or hid come back closed, as the live ones stay hidden. */
export async function closeKeptDerived(tx: Sql, purged: readonly DerivationRef[]): Promise<number> {
  let refs = purged.map(ref => `${ref.table}:${ref.id}`), closed = 0;
  while (refs.length) {
    const rows = await tx.executeRaw<{ id: number; page_id: number }>(`WITH hit AS (SELECT DISTINCT k.id FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id
        WHERE r.tbl = 'derivation_inputs' AND (r.data->>'input_table') || ':' || (r.data->>'input_id') = ANY($1::text[]) AND NOT (k.closed AND k.limited))
      UPDATE kept_pages k SET closed = true, limited = true FROM hit WHERE k.id = hit.id RETURNING k.id, k.page_id`, [refs]);
    closed += rows.length;
    refs = rows.map(row => `pages:${row.page_id}`);
  }
  return closed;
}

/** The claims behind purge hashes, as the source's copies state them: a restored archive may hold the text nowhere else. */
export async function keptClaimTexts(tx: Sql, sourceId: string, hashes: readonly string[]): Promise<string[]> {
  if (!hashes.length) return [];
  return (await tx.executeRaw<{ claim: string }>(`SELECT DISTINCT COALESCE(r.data->>'fact', r.data->>'claim') AS claim FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id
    WHERE k.source_id = $1 AND r.tbl IN ('facts', 'takes') AND gbrain_fact_fingerprint(COALESCE(r.data->>'fact', r.data->>'claim')) = ANY($2::text[])`, [sourceId, [...hashes]])).map(row => row.claim);
}

/** How many copied rows of the source still state one of the claims, as a fact or take of its own or quoted in any text. */
export function keptClaimsSql(claims: readonly string[]): { sql: string; params: (sourceId: string) => unknown[] } {
  return { sql: `SELECT 1 FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE k.source_id = $1
    AND ((r.tbl IN ('facts', 'takes') AND gbrain_fact_fingerprint(COALESCE(r.data->>'fact', r.data->>'claim')) IN (SELECT gbrain_fact_fingerprint(c) FROM unnest($2::text[]) AS c))
      OR EXISTS (SELECT 1 FROM unnest($3::text[]) AS n WHERE strpos(lower(r.data::text), n) > 0))`,
  params: sourceId => [sourceId, [...claims], [...new Set(needleForms(claims).map(likeJson))]] };
}

/** How many copies the brain holds; 0 on a database from before they existed. */
export async function countKeptPages(engine: Sql): Promise<number> {
  const [table] = await engine.executeRaw<{ there: boolean }>("SELECT to_regclass('kept_pages') IS NOT NULL AS there");
  return table?.there ? Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM kept_pages'))[0]!.n) : 0;
}

export async function listKeptPages(engine: Sql, opts: { sourceId?: string; slug?: string; id?: number } = {}): Promise<KeptPage[]> {
  const rows = await engine.executeRaw<KeptPage>(`SELECT id, source_id, slug, page_id, deleted_at, kept_at, closed, limited, restored_at FROM kept_pages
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

/** Inserts the copied rows of `tbl` with `set` laid over each; columns the table has gained since keep their default. */
async function putRows(tx: Sql, keptId: number, tbl: string, set: Record<string, unknown>, opts: { omit?: readonly string[]; where?: string; data?: string } = {}): Promise<void> {
  const data = opts.data ?? 'k.data || $2::text::jsonb', where = `k.kept_id = $1 AND k.tbl = '${tbl}'${opts.where ? ` AND ${opts.where}` : ''}`;
  const columns = (await tx.executeRaw<{ name: string }>(`SELECT quote_ident(a.attname) AS name FROM pg_attribute a WHERE a.attrelid = '${tbl}'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attgenerated = '' AND a.attname <> ALL($2::text[]) AND EXISTS (SELECT 1 FROM kept_page_rows k WHERE k.kept_id = $1 AND k.tbl = '${tbl}' AND k.data ? a.attname) ORDER BY a.attnum`,
  [keptId, [...opts.omit ?? []]])).map(row => row.name);
  if (!columns.length) return;
  await tx.executeRaw(`INSERT INTO ${tbl} (${columns.join(', ')}) SELECT ${columns.map(name => `r.${name}`).join(', ')}
    FROM kept_page_rows k, jsonb_populate_record(NULL::${tbl}, ${data}) r WHERE ${where} ORDER BY k.id ON CONFLICT DO NOTHING`, [keptId, JSON.stringify(set)]);
}

/** Why the copy can't come back at `slug`, checked before anything is submitted and again under the page's lock. */
export async function assertKeptName(engine: Sql, sourceId: string, slug: string): Promise<void> {
  const [there] = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
  if (there) throw opError('kept_name_in_use', `There is already a ${there.deleted ? 'deleted ' : ''}page named ${slug} in source ${sourceId}.`,
    'Nothing was changed. Bring the copy back under another name: add --as <new name>.');
}

/**
 * Puts the page of a copy back at `slug` as a deleted page, in one transaction: its text, labels, tags, takes, timeline,
 * raw data, attachments and what it was made from. restore_page then opens it as it opens any deleted page. Where something
 * besides its own labels had closed it, it comes back closed to everyone but the owner.
 */
export async function putKeptPageBack(tx: BrainEngine, keptId: number, slug: string): Promise<{ page_id: number }> {
  const [kept] = await tx.executeRaw<{ source_id: string; slug: string; page_id: number; closed: boolean; limited: boolean }>(
    'SELECT source_id, slug, page_id, closed, limited FROM kept_pages WHERE id = $1 FOR UPDATE', [keptId]);
  if (!kept) throw opError('not_found', `There is no kept copy ${keptId}.`, 'List the copies with gbrain pages kept.');
  await assertKeptName(tx, kept.source_id, slug);
  const [free] = await tx.executeRaw<{ id: number; same: boolean }>(`SELECT CASE WHEN same THEN $1 ELSE nextval(pg_get_serial_sequence('pages', 'id')) END AS id, same
    FROM (SELECT $1 > 0 AND NOT EXISTS (SELECT 1 FROM pages WHERE id = $1) AS same) free`, [Number(kept.page_id)]);
  const pageId = Number(free!.id), page = { page_id: pageId };
  const labels = { ...(kept.closed ? { visibility: 'private' } : {}), ...(kept.limited ? { readable_by: [] } : {}) };
  // The rows keep the writer, tier and origin they had: the owner asked for them back, he didn't write them.
  await withStoredAttribution(tx, () => withTrustPromotion(tx, 'user_confirmed', () => withTrustBackfill(tx, async () => {
    await putRows(tx, keptId, 'pages', { id: pageId, slug, ...(slug === kept.slug ? {} : { source_path: null, import_filename: null }) }, {
      data: `k.data || $2::text::jsonb || jsonb_build_object('deleted_at', now(), 'frontmatter', COALESCE(k.data->'frontmatter', '{}'::jsonb) || '${JSON.stringify(labels)}'::jsonb)` });
    await putRows(tx, keptId, 'page_segment_texts', {}, { data: `k.data || $2::text::jsonb || jsonb_build_object('body', '\\x' || encode(convert_to(k.data->>'body', 'UTF8'), 'hex'))` });
    await putRows(tx, keptId, 'page_body_manifest', page, { where: `k.data->>'gen_to' IS NULL` });
    await putRows(tx, keptId, 'tags', page, { omit: ['id'] });
    await putRows(tx, keptId, 'takes', page, { omit: ['id'] });
    await putRows(tx, keptId, 'timeline_entries', page, { omit: ['id'],
      data: `k.data || $2::text::jsonb || CASE WHEN EXISTS (SELECT 1 FROM pages e WHERE e.id = (k.data->>'event_page_id')::int) THEN '{}'::jsonb ELSE '{"event_page_id": null}'::jsonb END` });
  })));
  await putRows(tx, keptId, 'raw_data', page, { omit: ['id'] });
  await putRows(tx, keptId, 'page_label_guards', page);
  if (free!.same) await putRows(tx, keptId, 'derivation_inputs', {});
  await putRows(tx, keptId, 'files', { ...page, page_slug: slug }, { omit: ['id'] });
  await tx.executeRaw(`UPDATE files f SET page_id = $2, page_slug = $3 FROM kept_page_rows k WHERE k.kept_id = $1 AND k.tbl = 'files' AND f.storage_path = k.data->>'storage_path' AND f.page_id IS NULL`, [keptId, pageId, slug]);
  if (kept.closed) await raisePageLabelGuard(tx, kept.source_id, slug);
  const back = await tx.readPageSnapshot(slug, { sourceId: kept.source_id, includeDeleted: true });
  if (!back) throw new Error(`The copy ${keptId} did not come back, so nothing was changed.`);
  if (back.page.body_storage !== 'segmented') await tx.executeRaw('UPDATE pages SET content_hash = $2 WHERE id = $1', [pageId, contentHash({ ...back.page, tags: back.tags })]);
  await tx.executeRaw('UPDATE kept_pages SET restored_at = now(), page_id = $2 WHERE id = $1', [keptId, pageId]);
  return { page_id: pageId };
}
