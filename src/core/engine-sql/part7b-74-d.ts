/**
 * The page, version and fact statements the repairs of duplicate-facts, extractor-facts, fences, redacted-facts,
 * slug-conflicts and unwithdrawn-facts ran inline: each statement and bind vector is the caller's master text, moved here.
 * The orphaned fence hold delete of `repair generations` is `deleteOrphanedFenceHoldRow` in fence-holds.ts.
 */
import type { SqlExecutor } from './executor.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import type { LivePageId, PageInlineBody, RetainedVersionBody, UnwithdrawnFactRestore } from '../engine-members/part7b-74-d.ts';

type Raw = Pick<SqlExecutor, 'executeRaw'>;
const send = <R>(raw: Raw, fragment: SqlFragment) => { const { text, params } = renderFragment(fragment); return raw.executeRaw<R>(text, params); };
/** `INSTANT(column)` of repair/unwithdrawn-facts.ts, spelled out so the statement carries no spliced builder call. */
const EXPIRED_INSTANT_SQL = `to_char(f.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export async function listSegmentedPageSlugs(raw: Raw, pages: ReadonlyArray<readonly [string, string]>): Promise<Array<{ source_id: string; slug: string }>> {
  const rows = await send<{ source_id: string; slug: string }>(raw, sqlFragment`SELECT p.source_id, p.slug FROM pages p
    JOIN unnest(${pages.map(page => page[0])}::text[], ${pages.map(page => page[1])}::text[]) AS t(source_id, slug) ON p.source_id = t.source_id AND p.slug = t.slug
    WHERE p.body_storage = 'segmented' AND p.deleted_at IS NULL`);
  return rows.map(row => ({ source_id: row.source_id, slug: row.slug }));
}

export async function listLivePageIdsBySlugs(raw: Raw, sourceIds: readonly string[], slugs: readonly string[]): Promise<LivePageId[]> {
  const rows = await send<{ id: number | string; source_id: string; slug: string }>(raw,
    sqlFragment`SELECT id, source_id, slug FROM pages WHERE source_id=ANY(${[...sourceIds]}::text[]) AND slug=ANY(${[...slugs]}::text[]) AND deleted_at IS NULL`);
  return rows.map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug }));
}

/** The statement has no ORDER BY (master's caller took the rows as they came), so the sources are put in order here and the Rust store answers in that order. */
export async function listLiveSlugSources(raw: Raw, slug: string, sourceIds: readonly string[]): Promise<string[]> {
  const rows = await send<{ source_id: string }>(raw, sqlFragment`SELECT source_id FROM pages WHERE slug=${slug} AND source_id=ANY(${[...sourceIds]}::text[]) AND deleted_at IS NULL`);
  return rows.map(row => row.source_id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function listRetainedVersionBodies(raw: Raw, pageId: number, limit: number): Promise<RetainedVersionBody[]> {
  const rows = await send<{ id: number | string; compiled_truth: string }>(raw, sqlFragment`SELECT id, compiled_truth FROM page_versions
    WHERE page_id=${pageId} AND compiled_truth IS NOT NULL ORDER BY id DESC LIMIT ${limit}`);
  return rows.map(row => ({ id: Number(row.id), compiled_truth: row.compiled_truth }));
}

export async function readPageSourcePath(raw: Raw, sourceId: string, slug: string): Promise<{ source_path: string | null } | null> {
  const [row] = await send<{ source_path: string | null }>(raw, sqlFragment`SELECT source_path FROM pages WHERE source_id=${sourceId} AND slug=${slug} AND deleted_at IS NULL LIMIT 1`);
  return row === undefined ? null : { source_path: row.source_path };
}

export async function readPageInlineBody(raw: Raw, pageId: number): Promise<PageInlineBody | null> {
  const [row] = await send<{ id: number | string; compiled_truth: string | null; timeline: string | null; body_storage: string | null }>(raw,
    sqlFragment`SELECT id, CASE WHEN body_storage = 'segmented' THEN NULL ELSE compiled_truth END AS compiled_truth,
        CASE WHEN body_storage = 'segmented' THEN NULL ELSE timeline END AS timeline, body_storage FROM pages WHERE id = ${pageId}`);
  return row === undefined ? null : { id: Number(row.id), compiled_truth: row.compiled_truth, timeline: row.timeline, body_storage: row.body_storage };
}

/**
 * Gives the retired fact its recorded lifecycle back: at its recorded row number when no other fact of the page holds it, else one above
 * the highest of the page (expired rows included). The WHERE clause keeps the row only while it is still as the retirement left it.
 */
export async function restoreUnwithdrawnFact(raw: Raw, restore: UnwithdrawnFactRestore): Promise<boolean> {
  const p = restore.preimage;
  const rows = await send<{ id: number }>(raw, sqlFragment`UPDATE facts f SET expired_at=${p.expired_at}::timestamptz, valid_until=${p.valid_until}::timestamptz, superseded_by=${p.superseded_by}::bigint,
        consolidated_at=${p.consolidated_at}::timestamptz, consolidated_into=${p.consolidated_into}::bigint,
        row_num=CASE WHEN NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=${restore.slug} AND o.row_num=${p.row_num}::integer) THEN ${p.row_num}::integer
          ELSE (SELECT COALESCE(max(o.row_num), 0) + 1 FROM facts o WHERE o.source_id=f.source_id AND o.source_markdown_slug=${restore.slug}) END
      WHERE f.source_id=${restore.sourceId} AND f.id=${restore.id}::bigint AND f.fact=${p.fact} AND f.row_num IS NULL AND f.superseded_by IS NULL AND ${trustedSql(EXPIRED_INSTANT_SQL)}=${restore.retiredAt}
      RETURNING f.id`);
  return rows.length > 0;
}
