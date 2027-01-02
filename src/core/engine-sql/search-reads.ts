/**
 * Search reads: the ranking-stage statements hybrid search runs after fusion
 * (supersede down-rank, alias boost, collapse, generated-page demotion and
 * the SQL cosine re-score), once for both engines.
 *
 * Every statement here ran through `engine.executeRaw` on master, from
 * src/core/search/{hybrid,collapse,provenance-demotion,cosine-rescore}.ts and
 * hybrid/alias-resolved.ts. They keep master's text and run on master's raw
 * path (`exec.executeRaw`) unscoped, as before. The callers keep their
 * fail-open handling; a refused capability is never swallowed
 * (engine-capability-refusal.ts).
 *
 * One deliberate text change: a read policy's source clause is bound through
 * `sqlFragment` (renderFragment numbers it) instead of `pageReadFilter`'s
 * hand-numbered `$n`, so the remaining clauses render with no values. The
 * predicate and the clause order are master's.
 */
import type { PageReadPolicy, PageReadScope, SupersedingEdgeRow } from '../types.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { rankingLinkSql } from '../link-ranking-policy.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { cosineByChunkIdsStatement } from './chunks.ts';
import { closedLinkFilterForCaller, privatePagesFilterForCaller } from '../search/private-visibility.ts';

/**
 * The supersede-edge probe. `link_type` stays a literal so the planner matches the partial index
 * idx_links_supersedes_to (migration links_supersedes_index) by its predicate; a bind parameter can leave a generic plan that does not, and with no matching row the
 * probe would read the whole composite links index (test/e2e/supersedes-probe-index-postgres.test.ts).
 */
export const SUPERSEDE_EDGE_PROBE_SQL = `SELECT 1 AS one FROM links WHERE link_type = 'supersedes' LIMIT 1`;

const POLICY_ALIASES = { p: 'p', pages: 'pages', pf: 'pf', pt: 'pt', origin: 'origin' } as const;
const SOURCE_COLUMNS = { p: 'p.source_id', pages: 'pages.source_id', pf: 'pf.source_id', pt: 'pt.source_id', origin: 'origin.source_id' } as const;

/** `pageReadFilter(alias, scope, params, live)` as a fragment: the source clause is bound, the rest is master's text. */
export function readFilter(alias: keyof typeof POLICY_ALIASES, scope: PageReadScope | undefined, live: boolean): SqlFragment {
  const rest = pageReadFilter(
    POLICY_ALIASES[alias],
    scope ? { ...scope, sourceId: undefined, sourceIds: undefined, beforeDate: undefined, beforeDateInclusive: undefined } : undefined,
    [],
    live,
  );
  const parts: SqlFragment[] = [];
  const column = trustedSql(SOURCE_COLUMNS[alias]);
  if (scope?.sourceIds?.length) parts.push(sqlFragment`${column} = ANY(${scope.sourceIds}::text[])`);
  else if (scope?.sourceId) parts.push(sqlFragment`${column} = ${scope.sourceId}`);
  if (scope?.beforeDate) {
    const a = trustedSql(POLICY_ALIASES[alias]);
    const op = trustedSql(scope.beforeDateInclusive ? '<=' : '<');
    parts.push(sqlFragment`COALESCE(${a}.effective_date, ${a}.updated_at, ${a}.created_at) ${op} ${scope.beforeDate}::text::timestamptz`);
  }
  if (rest !== 'TRUE') parts.push(sqlFragment`${trustedSql(rest)}`);
  if (parts.length === 0) return sqlFragment`TRUE`;
  return parts.reduce((acc, part) => sqlFragment`${acc} AND ${part}`);
}

/** Render `fragment` and run it on the unscoped raw path. */
export async function rows<R>(exec: LegacyUnscopedRead, fragment: SqlFragment, opts?: { jitOff?: boolean }): Promise<R[]> {
  const { text, params } = renderFragment(fragment);
  return exec.executeRaw<R>(text, params, opts);
}

/** Whether the brain has any `supersedes` link (one index probe). */
export async function hasSupersedeEdges(exec: LegacyUnscopedRead): Promise<boolean> {
  return (await exec.executeRaw<{ one: number }>(SUPERSEDE_EDGE_PROBE_SQL)).length > 0;
}

/**
 * Superseded page id → the slug of a distinct live page in the same source
 * that supersedes it, for `pageIds`. Under a policy both pages and the link's
 * origin page must be readable. Self-edges are ignored. The first row per id wins.
 */
function originLinkVisible(policy: PageReadPolicy | undefined, fromAlias: 'pf', toAlias: 'pt'): SqlFragment {
  const origin = linkOriginVisible(policy, fromAlias, toAlias);
  return policy?.excludePrivate ? sqlFragment`(${origin} AND ${trustedSql(closedLinkFilterForCaller('l'))})` : origin;
}

function linkOriginVisible(policy: PageReadPolicy | undefined, fromAlias: 'pf', toAlias: 'pt'): SqlFragment {
  const visible = (alias: keyof typeof POLICY_ALIASES) => policy
    ? readFilter(alias, policy, true) : trustedSql(rederiveHiddenSql('pages', POLICY_ALIASES[alias]));
  const originExists = sqlFragment`EXISTS (SELECT 1 FROM pages origin WHERE origin.id = l.origin_page_id AND ${visible('origin')})`;
  if (!policy?.beforeDate) return sqlFragment`(l.origin_page_id IS NULL OR ${originExists})`;
  const op = trustedSql(policy.beforeDateInclusive ? '<=' : '<');
  const gtOp = trustedSql(policy.beforeDateInclusive ? '>' : '>=');
  const fa = trustedSql(POLICY_ALIASES[fromAlias]);
  const ta = trustedSql(POLICY_ALIASES[toAlias]);
  // Gate non-derived / links_fence links on l.created_at on both originless and origin-backed rows; derived rows follow origin effective_date or import window.
  return sqlFragment`((l.origin_page_id IS NULL AND (l.created_at ${op} ${policy.beforeDate}::text::timestamptz OR (l.link_source IN ('markdown', 'wikilink-resolved', 'frontmatter', 'mentions', 'mcp-remote-mention') AND GREATEST(${fa}.created_at, ${ta}.created_at) ${gtOp} ${policy.beforeDate}::text::timestamptz AND l.created_at <= GREATEST(${fa}.created_at, ${ta}.created_at) + INTERVAL '5 minutes'))) OR (${originExists} AND ((l.origin_field IS DISTINCT FROM 'links_fence' AND l.link_source IN ('markdown', 'wikilink-resolved', 'frontmatter', 'mentions', 'mcp-remote-mention')) OR l.created_at ${op} ${policy.beforeDate}::text::timestamptz)))`;
}

export async function supersedingPageSlugs(exec: LegacyUnscopedRead, pageIds: number[], policy?: PageReadPolicy): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (pageIds.length === 0) return result;
  const visible = (alias: keyof typeof POLICY_ALIASES) => policy
    ? readFilter(alias, policy, true) : trustedSql(rederiveHiddenSql('pages', POLICY_ALIASES[alias]));
  const origin = originLinkVisible(policy, 'pf', 'pt');
  const found = await rows<{ to_page_id: number; by_slug: string }>(exec, sqlFragment`SELECT DISTINCT l.to_page_id, pf.slug AS by_slug
         FROM links l
         JOIN pages pf ON pf.id = l.from_page_id
         JOIN pages pt ON pt.id = l.to_page_id
        WHERE l.link_type = 'supersedes'
          AND l.from_page_id <> l.to_page_id
          AND pf.deleted_at IS NULL
          AND pf.source_id = pt.source_id
          AND l.to_page_id = ANY(${pageIds}::bigint[])
          AND ${visible('pf')} AND ${visible('pt')} AND ${origin}`, policy?.excludePrivate ? { jitOff: true } : undefined);
  for (const row of found) {
    const id = Number(row.to_page_id);
    if (!result.has(id)) result.set(id, row.by_slug);
  }
  return result;
}

function isoDateOrNull(v: Date | string | null | undefined): string | null {
  if (v == null) return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
  const s = String(v).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
}

/**
 * Visible same-source `supersedes` edges targeting `pageIds`, carrying provenance, trust tiers and timestamps for
 * bounded multi-hop chain resolution (GST-6937). Keeps literal `l.link_type = 'supersedes'` so Postgres uses the
 * partial index `idx_links_supersedes_to`, matches `supersedingPageSlugs` visibility (no chunk fence on edge reads;
 * chunk hydration enforces `requireSafeChunks` via `resolveFrozenHits`), and enforces `beforeDate`/`beforeDateInclusive`
 * independently of `hasReadPolicy`.
 */
export async function supersedingPageEdges(
  exec: LegacyUnscopedRead,
  pageIds: number[],
  policy?: PageReadPolicy,
): Promise<SupersedingEdgeRow[]> {
  if (pageIds.length === 0) return [];
  const visible = (alias: keyof typeof POLICY_ALIASES) => policy
    ? readFilter(alias, policy, true) : trustedSql(rederiveHiddenSql('pages', POLICY_ALIASES[alias]));
  const origin = originLinkVisible(policy, 'pf', 'pt');
  const found = await rows<{
    to_page_id: number | string;
    from_page_id: number | string;
    by_slug: string;
    source_id: string;
    link_source: string | null;
    origin_page_id: number | string | null;
    effective_date: Date | string | null;
    updated_at: Date | string | null;
    created_at: Date | string | null;
    from_trust_tier: string | null;
    to_trust_tier: string | null;
  }>(exec, sqlFragment`SELECT DISTINCT l.to_page_id, l.from_page_id, pf.slug AS by_slug, pf.source_id,
         l.link_source, l.origin_page_id, pf.effective_date, pf.updated_at, pf.created_at,
         pf.trust_tier AS from_trust_tier, pt.trust_tier AS to_trust_tier
       FROM links l
       JOIN pages pf ON pf.id = l.from_page_id
       JOIN pages pt ON pt.id = l.to_page_id
      WHERE l.link_type = 'supersedes'
        AND l.from_page_id <> l.to_page_id
        AND pf.deleted_at IS NULL
        AND pf.source_id = pt.source_id
        AND l.to_page_id = ANY(${pageIds}::bigint[])
        AND ${visible('pf')} AND ${visible('pt')} AND ${origin}
      ORDER BY l.to_page_id, pf.slug, l.from_page_id`, policy?.excludePrivate ? { jitOff: true } : undefined);
  return found.map((row) => ({
    to_page_id: Number(row.to_page_id),
    from_page_id: Number(row.from_page_id),
    by_slug: row.by_slug,
    source_id: row.source_id,
    link_source: row.link_source ?? null,
    origin_page_id: row.origin_page_id == null ? null : Number(row.origin_page_id),
    effective_date: isoDateOrNull(row.effective_date),
    updated_at: isoDateOrNull(row.updated_at),
    created_at: isoDateOrNull(row.created_at),
    from_trust_tier: row.from_trust_tier ?? null,
    to_trust_tier: row.to_trust_tier ?? null,
  }));
}

/** The refs (source id + slug) that are the canonical slug of some `slug_aliases` row and whose page the policy may read. */
export async function aliasCanonicalRefs(
  exec: LegacyUnscopedRead, refs: Array<{ slug: string; source_id: string }>, policy?: PageReadPolicy,
): Promise<Array<{ source_id: string; canonical_slug: string }>> {
  if (refs.length === 0) return [];
  const aliasCutoff = policy?.beforeDate
    ? sqlFragment` AND a.created_at ${trustedSql(policy.beforeDateInclusive ? '<=' : '<')} ${policy.beforeDate}::text::timestamptz`
    : sqlFragment``;
  return rows(exec, sqlFragment`SELECT DISTINCT a.source_id, a.canonical_slug
       FROM slug_aliases a JOIN pages p ON p.source_id = a.source_id AND p.slug = a.canonical_slug
       WHERE (a.source_id, a.canonical_slug) IN (
         SELECT * FROM unnest(${refs.map(r => r.source_id)}::text[], ${refs.map(r => r.slug)}::text[])
       ) AND ${policy ? readFilter('p', policy, true) : trustedSql(rederiveHiddenSql('pages', 'p'))}${aliasCutoff}`, policy?.excludePrivate ? { jitOff: true } : undefined);
}

const STATUS_REDIRECT = `lower(COALESCE(frontmatter->>'status', '')) ~ '(^|[^a-z])(alias|redirect|redirected)([^a-z]|$)'`;
/** Identical bodies shorter than this (empty templates, one-line stubs) say nothing about a shared document. */
const IDENTICAL_BODY_MIN_CHARS = '200';
/** Body prefix compared for word overlap. */
const OVERLAP_PREFIX_CHARS = '4000';
const BODY = `btrim(COALESCE(${boundedBodyPrefixSql('p')}, ''))`;

export interface PageCollapseFactRow { id: number; target: string | null; body: string | null; body_chars: number | null; lead: string | null }

/**
 * Collapse facts per page id in `ids` (missing pages have no row): the
 * frontmatter redirect target, the bounded body's length and, for
 * `bodyIds`, an md5 of a substantial body and its leading characters. The
 * inner read takes the stored body once per page; written out four times it
 * was unpacked four times (#15024).
 */
export async function pageCollapseFacts(exec: LegacyUnscopedRead, ids: number[], bodyIds: number[]): Promise<PageCollapseFactRow[]> {
  return rows(exec, sqlFragment`SELECT p.id,
            COALESCE(NULLIF(btrim(p.frontmatter->>'redirect_to'), ''), NULLIF(btrim(p.frontmatter->>'redirect'), ''),
                     NULLIF(btrim(p.frontmatter->>'merged_into'), ''),
                     CASE WHEN ${trustedSql(STATUS_REDIRECT)} THEN NULLIF(btrim(p.frontmatter->>'superseded_by'), '') END) AS target,
            length(p.body) AS body_chars,
            CASE WHEN p.id = ANY(${bodyIds}::int[]) AND length(p.body) >= ${trustedSql(IDENTICAL_BODY_MIN_CHARS)} THEN md5(p.body) END AS body,
            CASE WHEN p.id = ANY(${bodyIds}::int[]) THEN left(p.body, ${trustedSql(OVERLAP_PREFIX_CHARS)}) END AS lead
       FROM (SELECT p.id, p.frontmatter, ${trustedSql(BODY)} AS body FROM pages p WHERE p.id = ANY(${ids}::int[]) AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} OFFSET 0) p`);
}

/** Up to two live slugs in `sourceId` that are `word` or end in `/word` (LIKE-escaped). */
export async function slugsEndingIn(exec: LegacyUnscopedRead, sourceId: string, word: string, policy?: PageReadPolicy): Promise<string[]> {
  const visible = policy ? readFilter('pages', { ...policy, sourceId }, true) : trustedSql(rederiveHiddenSql('pages', 'pages'));
  const found = await rows<{ slug: string }>(exec, sqlFragment`SELECT slug FROM pages WHERE source_id = ${sourceId} AND deleted_at IS NULL AND ${visible} AND (slug = ${word} OR slug LIKE ${`%/${word.replace(/[%_\\]/g, '\\$&')}`}) LIMIT 2`);
  return found.map(r => r.slug);
}

export type GeneratedPageRow = { id: number; frontmatter: Record<string, unknown> | null; compiled_truth: string | null };

/** The pages among `ids` gbrain generated (frontmatter `dream_generated: true` or type `extract_receipt`). */
export async function generatedPagesIn(exec: LegacyUnscopedRead, ids: number[]): Promise<GeneratedPageRow[]> {
  return rows(exec, sqlFragment`SELECT id, frontmatter, compiled_truth FROM pages
        WHERE id = ANY(${ids}::int[]) AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))} AND (frontmatter->>'dream_generated' = 'true' OR type = 'extract_receipt')`);
}

/** Ids of the live pages at `refs` (source id + slug). */
export async function livePageIdsAt(exec: LegacyUnscopedRead, refs: Array<{ slug: string; source_id: string }>): Promise<number[]> {
  const found = await rows<{ id: number }>(exec, sqlFragment`SELECT id FROM pages WHERE deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))} AND (source_id, slug) IN (SELECT * FROM unnest(${refs.map(r => r.source_id)}::text[], ${refs.map(r => r.slug)}::text[]))`);
  return found.map(r => Number(r.id));
}

/** The pages among `fromIds` with a ranking link to a page in `toIds`. Under a policy, both endpoints and the link's origin page must satisfy it. */
export async function pagesLinkingTo(exec: LegacyUnscopedRead, fromIds: number[], toIds: number[], policy?: PageReadPolicy): Promise<number[]> {
  const visible = (alias: keyof typeof POLICY_ALIASES) => policy
    ? readFilter(alias, policy, true) : trustedSql(rederiveHiddenSql('pages', POLICY_ALIASES[alias]));
  const origin = originLinkVisible(policy, 'pf', 'pt');
  const found = await rows<{ id: number }>(exec, sqlFragment`SELECT DISTINCT l.from_page_id AS id FROM links l
       JOIN pages pf ON pf.id = l.from_page_id AND ${visible('pf')}
       JOIN pages pt ON pt.id = l.to_page_id AND ${visible('pt')}
       WHERE ${origin}
         AND l.from_page_id = ANY(${fromIds}::int[]) AND l.to_page_id = ANY(${toIds}::int[]) AND ${trustedSql(rankingLinkSql('l'))}`);
  return found.map(r => Number(r.id));
}

/** Text-space cosine per visible chunk id with an embedding in `column` (cosineByChunkIdsStatement); absent ids did not hydrate. */
export async function cosinesByChunkIds(exec: LegacyUnscopedRead, ids: number[], column: string, query: Float32Array): Promise<Map<number, number>> {
  const { text, params } = cosineByChunkIdsStatement(ids, column, query);
  const found = await exec.executeRaw<{ id: number; cosine: number }>(text, params);
  return new Map(found.map(row => [Number(row.id), Number(row.cosine)]));
}

/** One page that may be a copy of another (GST-4957): where it lives and how fresh its source is. Timestamps are `Date` or ISO text by engine. */
export interface PageTwinRow {
  id: number;
  source_id: string;
  updated_at: Date | string | null;
  source_path: string | null;
  source_uri: string | null;
  local_path: string | null;
  last_sync_at: Date | string | null;
  last_commit: string | null;
}

/**
 * The live pages at `slug` in a non-archived source, one per source (get_page's twin pick). `sourceIds` narrows the
 * sources; `excludePrivate` adds the caller's page policy `privatePagesFilterForCaller('p')`. No ORDER BY: callers
 * rank the rows themselves.
 */
export async function readPageTwinCandidates(
  exec: LegacyUnscopedRead, slug: string, opts: { sourceIds?: readonly string[]; excludePrivate?: boolean } = {},
): Promise<PageTwinRow[]> {
  const scope = opts.sourceIds ? sqlFragment` AND p.source_id = ANY(${[...opts.sourceIds]}::text[])` : trustedSql('');
  const priv = opts.excludePrivate ? trustedSql(` AND ${privatePagesFilterForCaller('p')}`) : trustedSql('');
  return rows<PageTwinRow>(exec, sqlFragment`SELECT p.id, p.source_id, p.updated_at, p.source_path, p.source_uri, s.local_path, s.last_sync_at, s.last_commit
         FROM pages p
         JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE
        WHERE p.slug = ${slug}${scope}
          AND p.deleted_at IS NULL${priv}`, opts.excludePrivate ? { jitOff: true } : undefined);
}

/**
 * Per page id in `ids`, its source's freshness (collapse's twin pick). A page whose source row is gone still answers,
 * with null source columns; soft-deleted pages answer too, as the statement has no filter but the ids.
 */
export async function readPageTwinMeta(exec: LegacyUnscopedRead, ids: readonly number[]): Promise<PageTwinRow[]> {
  return rows<PageTwinRow>(exec, sqlFragment`SELECT p.id, p.source_id, p.updated_at, p.source_path, p.source_uri, s.local_path, s.last_sync_at, s.last_commit
         FROM pages p
         LEFT JOIN sources s ON s.id = p.source_id
        WHERE p.id = ANY(${[...ids]}::int[])`);
}
