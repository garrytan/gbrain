/**
 * Read-command statements that ran through `engine.executeRaw` from the ops
 * layer (internal/docs/research/rust-cli-executeraw-map.md, "Read-command queries"):
 * search-exact (with its held-snippet chunk reads), wanted, whois,
 * extraction-pending. The rank-entities pair (with its remote coverage)
 * lives in engine-sql/graph-rank-reads.ts and the held-fence reads of a
 * world-only fact read (eligibility/stamp.ts heldFenceLines, plus the fence
 * overlay's page read) in engine-sql/fence-cell-reads.ts, both off this
 * file's import graph: the slim OpenClaw plugin keeps those reads without
 * this file's exact/identity/schema-pack statements.
 *
 * Every function takes the engine's own `executeRaw`, so each statement runs
 * on exactly the path it ran on before it moved here: on Postgres a
 * `timeoutMs` read runs under a transaction-local statement_timeout and a
 * `jitOff` read with JIT disabled; PGLite runs every read as one statement.
 * The statements and their parameters are unchanged; only their home moved.
 */
import { holdAppliesToPageSql } from '../write-gate-binding.ts';
import { buildExactBatchStatement, type ExactBatchRow, type ExactScanOpts } from '../search/exact-scan.ts';
import { exactIdentityStatement, type ExactIdentityRow, type ExactIdentityStatementOpts } from './exact-identity.ts';
import { chunkVisibleFilter, safeChunksFilter } from '../search/safe-chunks.ts';
import { unverifiedExtractionFragment } from '../extraction-review.ts';
import { buildVisibilityClause } from '../search/sql-ranking.ts';
import { privatePagesFilterForCaller, privateProvenanceFilterUnderPolicy } from '../search/private-visibility.ts';
import { activationSuppressedSql, contestedRefSql, deletedPageProjectionHiddenSql, rederiveHiddenSql } from '../eligibility/sql.ts';
import { heldRowSql } from '../eligibility/fence-overlay.ts';
import { renderFragment, sourceScopeFragment, sqlFragment, trustedSql } from './fragment.ts';
import { pageTypeProbeStatement } from '../search/page-type-probe.ts';
import { longPageSizeStatement, type LongPageSizeRow } from '../search/long-page-sizes.ts';
import type { PageReadScope } from '../types.ts';

/** The engine's `executeRaw` (bound), with the two bounds these reads use. */
export type EngineRawRead = <R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number; jitOff?: boolean; prepare?: boolean }) => Promise<R[]>;

/** Whether each type set has a page `scope` reads live, and (when one has none) the types such pages have. */
export type { LongPageSizeRow };
export interface PageTypeProbe { present: boolean[]; available: string[] | null }

/**
 * The type-filter probe (search/page-type-probe.ts): `present[i]` is whether a live page `scope` reads has a type in
 * `sets[i]` (false for an empty set); `available` lists at most 500 distinct types of such pages, in no set order, when
 * a non-empty set has none, else null. JIT off and planned for its parameters on every call (ops/search-type-filter.ts).
 */
export async function probePageTypes(raw: EngineRawRead, sets: readonly (readonly string[])[], scope: PageReadScope): Promise<PageTypeProbe> {
  const stmt = pageTypeProbeStatement(sets, scope);
  if (!stmt) return { present: sets.map(() => false), available: null };
  const [row] = await raw<Record<string, unknown>>(stmt.text, stmt.params, { jitOff: true, prepare: false });
  return {
    present: sets.map((set, i) => set.length > 0 && row?.[`t${i}`] === true),
    available: Array.isArray(row?.available) ? row.available as string[] : null,
  };
}

/** The long-page size preflight (search/long-page-sizes.ts): each served page's stored body length in characters and bytes. */
export async function readLongPageSizes(raw: EngineRawRead, ids: readonly number[], scope: PageReadScope, opts: { includeTimeline: boolean }): Promise<LongPageSizeRow[]> {
  const { text, params } = longPageSizeStatement(ids, scope, opts.includeTimeline);
  const rows = await raw<LongPageSizeRow>(text, params);
  return rows.map(r => ({ id: Number(r.id), chars: Number(r.chars), bytes: Number(r.bytes) }));
}

/** One batch of the exact-phrase scan; null when the phrase has no searchable word (the statement builder's null). */
export async function scanExactBatch(raw: EngineRawRead, opts: ExactScanOpts, afterPageId: number, batchPages: number, timeoutMs: number): Promise<ExactBatchRow[] | null> {
  const stmt = buildExactBatchStatement(opts, afterPageId, batchPages);
  if (!stmt) return null;
  return raw<ExactBatchRow>(stmt.sql, stmt.params, { timeoutMs, jitOff: true });
}

/** The first live page after `afterPageId` in id order, in any source (the scan's step past a page that timed out alone). */
export async function nextLivePageAfter(raw: EngineRawRead, afterPageId: number): Promise<{ id: number; slug: string; source_id: string } | null> {
  const { text, params } = renderFragment(sqlFragment`SELECT id, slug, source_id FROM pages WHERE id > ${afterPageId}::int AND deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))} ORDER BY id LIMIT 1`);
  const [next] = await raw<{ id: number; slug: string; source_id: string }>(text, params);
  return next ?? null;
}

/** whois: the title, slug-basename, alias and email candidates (engine-sql/exact-identity.ts). */
export async function listExactIdentityCandidates(raw: EngineRawRead, opts: ExactIdentityStatementOpts): Promise<ExactIdentityRow[]> {
  const { text, params } = exactIdentityStatement(opts);
  return raw<ExactIdentityRow>(text, params);
}

/** One exact-scan snippet to place in its stored chunk: the page, the chunk index and the snippet text. */
export interface ExactSnippetKey { pageId: number; chunkIndex: number; snippet: string }
/** The stored chunk a snippet was cut from; `i` is the 1-based position of its key. */
export interface ExactSnippetChunkRow { i: number; chunk_text: string }
/** One visible, safe-fenced chunk of a page the exact scan reads again. */
export interface ExactRescanChunkRow { page_id: number; chunk_index: number; chunk_source: string; chunk_text: string }

/**
 * search_exact's held-snippet check: per key, the text of its chunk when the chunk is visible (served projection, not
 * ahead of the page's body generation) and holds the snippet, by key position. With `excludePrivate` a private page
 * the caller may not read gives no row.
 */
export async function readExactSnippetChunks(raw: EngineRawRead, keys: readonly ExactSnippetKey[], opts: { excludePrivate: boolean }): Promise<ExactSnippetChunkRow[]> {
  if (!keys.length) return [];
  const privacy = trustedSql(opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('p')}` : '');
  const { text, params } = renderFragment(sqlFragment`SELECT k.i, cc.chunk_text
      FROM unnest(${keys.map(k => k.pageId)}::int[], ${keys.map(k => k.chunkIndex)}::int[], ${keys.map(k => k.snippet)}::text[]) WITH ORDINALITY AS k(page_id, chunk_index, snippet, i)
      JOIN pages p ON p.id = k.page_id JOIN content_chunks cc ON cc.page_id = k.page_id AND cc.chunk_index = k.chunk_index
      WHERE ${trustedSql(chunkVisibleFilter('p', 'cc'))} AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND strpos(cc.chunk_text, k.snippet) > 0${privacy}
      ORDER BY k.i`);
  const rows = await raw<{ i: number | string; chunk_text: string }>(text, params);
  return rows.map(r => ({ i: Number(r.i), chunk_text: r.chunk_text }));
}

/**
 * search_exact's rescan: every visible chunk past the safe-chunk fence of `pageIds`, by page id then chunk index. With
 * `excludePrivate` a private page the caller may not read gives no rows.
 */
export async function listExactRescanChunks(raw: EngineRawRead, pageIds: readonly number[], opts: { excludePrivate: boolean }): Promise<ExactRescanChunkRow[]> {
  if (!pageIds.length) return [];
  const privacy = trustedSql(opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('p')}` : '');
  const { text, params } = renderFragment(sqlFragment`SELECT cc.page_id, cc.chunk_index, cc.chunk_source, cc.chunk_text
      FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE cc.page_id = ANY(${[...pageIds]}::int[]) AND ${trustedSql(chunkVisibleFilter('p', 'cc'))} AND ${trustedSql(safeChunksFilter('p'))} AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}${privacy}
      ORDER BY cc.page_id, cc.chunk_index`);
  const rows = await raw<{ page_id: number | string; chunk_index: number | string; chunk_source: string; chunk_text: string }>(text, params);
  return rows.map(r => ({ page_id: Number(r.page_id), chunk_index: Number(r.chunk_index), chunk_source: r.chunk_source, chunk_text: r.chunk_text }));
}

/** One facts-fence row a chunk names: its source, page slug and row number. */
export interface FenceRowKey { source_id: string; slug: string; row_num: number }
/** The current state of the newest live fact at a fence row: its stored tier, an activation flag and a pending supersede proposal ref. */
export interface FenceRowTrust { source_id: string; slug: string; row_num: number; trust_tier: string; flagged: boolean; contested: string | null }

/**
 * #5575 37-1/37-2/A5: for each fence row key, the newest live fact at that row (an expired fact is skipped; the highest
 * id wins), with its stored tier, whether it is activation-suppressed and its pending supersede proposal ref
 * (`tp<id>:challenger` or `tp<id>:challenged`). A key with no live fact has no row. Rows come ordered by source id,
 * slug and row number; an empty key list reads nothing. The statement is the one eligibility/stamp.ts
 * applyFenceRowTrust ran through `executeRaw`, with its three key arrays bound through sqlFragment.
 */
export async function listFenceRowTrust(raw: EngineRawRead, keys: readonly FenceRowKey[]): Promise<FenceRowTrust[]> {
  if (!keys.length) return [];
  const flagged = trustedSql(activationSuppressedSql('facts', 'f'));
  const contested = trustedSql(contestedRefSql('facts', 'f'));
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT ON (f.source_id, f.source_markdown_slug, f.row_num)
    f.source_id, f.source_markdown_slug AS slug, f.row_num, f.trust_tier, ${flagged} AS flagged, ${contested} AS contested
  FROM facts f JOIN unnest(${keys.map(k => k.source_id)}::text[], ${keys.map(k => k.slug)}::text[], ${keys.map(k => k.row_num)}::int[]) AS k(source_id, slug, row_num)
    ON f.source_id = k.source_id AND f.source_markdown_slug = k.slug AND f.row_num = k.row_num
  WHERE f.expired_at IS NULL
  ORDER BY f.source_id, f.source_markdown_slug, f.row_num, f.id DESC`);
  const rows = await raw<{ source_id: string; slug: string; row_num: number | string; trust_tier: string; flagged: boolean | null; contested: string | null }>(text, params);
  return rows.map(r => ({ source_id: r.source_id, slug: r.slug, row_num: Number(r.row_num), trust_tier: r.trust_tier, flagged: r.flagged === true, contested: r.contested ?? null }));
}

/** One unverified auto-extracted page waiting for review (the `extraction_pending` op's `pending` list). */
export interface ExtractionPendingRow {
  slug: string;
  title: string;
  type: string;
  source_id: string;
  extracted_from: string | null;
  created_at: string;
}

/**
 * The unverified auto-extracted pages (extraction-review.ts `unverifiedExtractionFragment`) that are live, served, in
 * an unarchived source and unquarantined (sql-ranking.ts `buildVisibilityClause`), newest first. `excludePrivate` adds
 * the caller page-read policy list_pages applies (private-visibility.ts `privatePagesFilterForCaller`: private pages,
 * folder rules, readable_by, owner-only sources). A set `sourceIds` wins over `sourceId`, and an explicit empty list
 * reads no rows. Pages created in the same microsecond come newest id first.
 */
export async function listExtractionPendingPages(raw: EngineRawRead, opts: { sourceIds?: readonly string[]; sourceId?: string; limit: number; offset: number; excludePrivate?: boolean }): Promise<ExtractionPendingRow[]> {
  // The list_pages page-read policy (pages.ts listPages); a page list needs no safe-chunk filter.
  const privacy = trustedSql(opts.excludePrivate === true ? ` AND ${privatePagesFilterForCaller('p')}` : '');
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug, p.title, p.type, p.source_id,
              p.frontmatter ->> 'source' AS extracted_from,
              p.created_at::text AS created_at
       FROM pages p
       JOIN sources s ON s.id = p.source_id
       WHERE ${trustedSql(unverifiedExtractionFragment('p'))}
         ${trustedSql(buildVisibilityClause('p', 's'))}${privacy}${sourceScopeFragment('p.source_id', opts)}
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT ${opts.limit} OFFSET ${opts.offset}`);
  return raw<ExtractionPendingRow>(text, params);
}

export interface UnattributedFactRow {
  id: number | string;
  fact: string;
  kind: string | null;
  visibility: string;
  source_id: string;
  created_at: string;
  source: string | null;
}

/**
 * Active facts with no entity in `sourceIds`, newest id first, at most
 * `limit` rows after `offset`. `worldOnly` keeps world-visible facts only;
 * `excludePrivateProvenance` also drops facts whose provenance is private.
 */
export async function listUnattributedFacts(raw: EngineRawRead, opts: { sourceIds: string[]; worldOnly: boolean; excludePrivateProvenance: boolean; limit: number; offset: number }): Promise<UnattributedFactRow[]> {
  const provenance = trustedSql(opts.excludePrivateProvenance ? ` AND ${privateProvenanceFilterUnderPolicy('facts')}` : '');
  const { text, params } = renderFragment(sqlFragment`SELECT id, fact, kind, visibility, source_id, created_at::text AS created_at, source FROM facts
      WHERE source_id = ANY(${opts.sourceIds}::text[]) AND entity_slug IS NULL AND expired_at IS NULL
        AND (valid_until IS NULL OR valid_until > now())
        AND (${opts.worldOnly}::boolean = false OR visibility = 'world')${provenance}
        AND ${trustedSql(deletedPageProjectionHiddenSql('facts', 'facts'))} AND ${trustedSql(rederiveHiddenSql('facts', 'facts'))}
      ORDER BY id DESC LIMIT ${opts.limit} OFFSET ${opts.offset}`);
  return raw<UnattributedFactRow>(text, params);
}

/** One missing link target, as `listWantedPages` returns it (wanted-links-store.ts re-exports it). */
export interface WantedPageRow {
  target: string;
  target_source_id: string;
  ref_kind: 'slug' | 'name';
  referenced_by: number;
  sample_origins: Array<{ slug: string; source_id: string }>;
  link_types: string[];
  /** Live pages whose basename equals a bare-name target (link them by slug). */
  existing_matches: Array<{ slug: string; source_id: string }>;
  first_seen: string;
  last_checked: string;
}

interface WantedPageRawRow {
  target_source_id: string;
  target_ref: string;
  ref_kind: 'slug' | 'name';
  referenced_by: number;
  origins: Array<{ slug: string; source_id: string }>;
  link_types: string[];
  matches: Array<{ slug: string; source_id: string }> | null;
  first_seen: Date | string;
  last_checked: Date | string;
}

/**
 * Missing link targets, most-referenced first, and how many there are.
 * Scope applies to the origin pages (sourceIds before sourceId); with
 * `excludePrivate`, private origins are removed before aggregation and
 * private pages never appear as bare-name matches.
 */
export async function listWantedPages(raw: EngineRawRead, opts: { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number }): Promise<{ total: number; rows: WantedPageRow[] }> {
  const scope = opts.sourceIds?.length ? sqlFragment` AND o.source_id = ANY(${opts.sourceIds}::text[])`
    : opts.sourceId ? sqlFragment` AND o.source_id = ${opts.sourceId}` : sqlFragment``;
  const originPrivacy = trustedSql(opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('o')}` : '');
  const matchPrivacy = trustedSql(opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('m')}` : '');
  const base = sqlFragment`WITH wanted AS (
      SELECT w.target_source_id, w.target_ref, w.ref_kind, w.link_type, w.first_seen_at, w.checked_at,
        o.slug AS origin_slug, o.source_id AS origin_source_id
      FROM wanted_links w JOIN pages o ON o.id = w.origin_page_id AND o.deleted_at IS NULL
      WHERE NOT EXISTS (SELECT 1 FROM pages t WHERE t.source_id = w.target_source_id AND t.slug = w.target_ref AND t.deleted_at IS NULL)
        ${scope}${originPrivacy}
    ), grouped AS (
      SELECT target_source_id, target_ref, min(ref_kind) AS ref_kind,
        count(DISTINCT (origin_source_id, origin_slug))::int AS referenced_by,
        jsonb_agg(jsonb_build_object('slug', origin_slug, 'source_id', origin_source_id) ORDER BY origin_slug COLLATE "C") AS origins,
        coalesce(jsonb_agg(DISTINCT link_type) FILTER (WHERE link_type <> ''), '[]'::jsonb) AS link_types,
        min(first_seen_at) AS first_seen, max(checked_at) AS last_checked
      FROM wanted GROUP BY target_source_id, target_ref
    )`;
  const count = renderFragment(sqlFragment`${base} SELECT count(*)::int AS total FROM grouped`);
  const [{ total }] = await raw<{ total: number }>(count.text, count.params);
  const page = renderFragment(sqlFragment`${base}
    SELECT g.*, (SELECT jsonb_agg(jsonb_build_object('slug', m.slug, 'source_id', m.source_id))
        FROM (SELECT m.slug, m.source_id FROM pages m WHERE g.ref_kind = 'name' AND m.source_id = g.target_source_id
          AND regexp_replace(m.slug, '^.*/', '') = g.target_ref AND m.deleted_at IS NULL${matchPrivacy}
          ORDER BY m.slug COLLATE "C" LIMIT 3) m) AS matches
    FROM grouped g ORDER BY g.referenced_by DESC, g.target_source_id COLLATE "C", g.target_ref COLLATE "C"
    LIMIT ${opts.limit} OFFSET ${opts.offset}`);
  const rows = await raw<WantedPageRawRow>(page.text, page.params);
  const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
  return { total: Number(total ?? 0), rows: rows.map(row => {
    const seen = new Set<string>();
    const origins = (row.origins ?? []).filter(o => !seen.has(`${o.source_id}\0${o.slug}`) && seen.add(`${o.source_id}\0${o.slug}`));
    return { target: row.target_ref, target_source_id: row.target_source_id, ref_kind: row.ref_kind,
      referenced_by: Number(row.referenced_by), sample_origins: origins.slice(0, 3), link_types: row.link_types ?? [],
      existing_matches: row.matches ?? [], first_seen: iso(row.first_seen),
      last_checked: Number.isFinite(new Date(row.last_checked).getTime()) ? iso(row.last_checked) : 'pending' };
  }) };
}
