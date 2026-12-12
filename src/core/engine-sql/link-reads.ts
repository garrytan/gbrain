import {getFtsLanguage} from '../fts-language.ts';

import type { LegacyUnscopedRead } from './brands.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { rows } from './search-reads.ts';
import type { EntityTypeFilter } from '../schema-pack/entity-types.ts';
import { entityTypePredicateSql } from '../schema-pack/entity-types.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import type { PageReadScope } from '../types.ts';

/** One returned link context worldLinkContexts checks (eligibility/fence-overlay.ts): its row index, stored edge and text. */
export interface LinkContextMatch { i: number; link_source: string | null; context: string; page_id: number | null }
/** One ask worldLinkContexts sends: which row of the page's fence it is, its endpoints, its type and its context text. */
export interface LinkContextAsk { i: number; fromSourceId: string; fromSlug: string; toSourceId: string; toSlug: string; linkType: string; context: string }
/** An origin page body worldLinkContexts reads; a segmented page is never returned. */
export interface LinkContextOriginPage { id: number; source_id: string; slug: string; compiled_truth: string | null; timeline: string | null }

const LINK_CONTEXT_MATCH_SQL = (asks: readonly LinkContextAsk[]) => sqlFragment`SELECT u.i, l.link_source, l.context, CASE WHEN e.deleted_at IS NULL THEN e.id END AS page_id
       FROM unnest(${asks.map(a => a.i)}::int[], ${asks.map(a => a.fromSourceId)}::text[], ${asks.map(a => a.fromSlug)}::text[], ${asks.map(a => a.toSourceId)}::text[], ${asks.map(a => a.toSlug)}::text[], ${asks.map(a => a.linkType)}::text[], ${asks.map(a => a.context)}::text[]) AS u(i, fs, fslug, ts, tslug, lt, ctx)
       JOIN pages f ON f.source_id = u.fs AND f.slug = u.fslug
       JOIN pages t ON t.source_id = u.ts AND t.slug = u.tslug
       JOIN links l ON l.from_page_id = f.id AND l.to_page_id = t.id AND l.link_type = u.lt
         AND (l.context = u.ctx OR (right(u.ctx, 1) = '…' AND left(l.context, char_length(u.ctx) - 1) = left(u.ctx, char_length(u.ctx) - 1)))
       LEFT JOIN pages e ON e.id = COALESCE(l.origin_page_id, l.from_page_id)
       WHERE ${trustedSql(rederiveHiddenSql('pages', 'f'))} AND ${trustedSql(rederiveHiddenSql('pages', 't'))} AND ${trustedSql(rederiveHiddenSql('pages', 'e'))}`;

const LINK_CONTEXT_ORIGIN_SQL = (ids: readonly number[]) => sqlFragment`SELECT id, source_id, slug, compiled_truth, timeline FROM pages
       WHERE id = ANY(${[...ids]}::bigint[]) AND body_storage IS DISTINCT FROM 'segmented' AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))}`;

/**
 * The stored link rows behind each ask (worldLinkContexts): every row of the ask's edge whose context is the ask's text,
 * or, for a text ending in `…`, starts with the text before it. The SQL leaves the row order to the plan.
 */
export async function readLinkContextMatches(exec: LegacyUnscopedRead, asks: readonly LinkContextAsk[]): Promise<LinkContextMatch[]> {
  if (asks.length === 0) return [];
  const found = await rows<LinkContextMatch>(exec, LINK_CONTEXT_MATCH_SQL(asks));
  return found.map(r => ({ ...r, i: Number(r.i), page_id: r.page_id == null ? null : Number(r.page_id) }));
}

/** The bodies of the pages in `ids` that are not stored in segments, deleted or not (worldLinkContexts). */
export async function readLinkContextOriginPages(exec: LegacyUnscopedRead, ids: readonly number[]): Promise<LinkContextOriginPage[]> {
  if (ids.length === 0) return [];
  const found = await rows<LinkContextOriginPage>(exec, LINK_CONTEXT_ORIGIN_SQL(ids));
  return found.map(r => ({ ...r, id: Number(r.id) }));
}

/** One page `listPagesTitledIn` returns: an entity anchor candidate. */
export interface TitledPage { id: number; slug: string; title: string; type: string | null; source_id: string }

/**
 * Pages `scope` reads live whose title (three characters or more) the lowercased query contains, by source and slug,
 * at most 50 (search/entity-anchor.ts namedEntity). The statement is the one namedEntity sent through `executeRaw`,
 * byte for byte (test/entity-anchor-sql-pin.test.ts). The order is the database collation's; the Rust store sorts
 * by bytes, which agrees unless more than 50 titles match and the two orders keep different ones.
 */
export async function listPagesTitledIn(exec: LegacyUnscopedRead, queryLower: string, scope: PageReadScope): Promise<TitledPage[]> {
  // The query binds first ($1), so pageReadFilter numbers the scope's values after it.
  const params: unknown[] = [queryLower];
  const filter = pageReadFilter('p', scope, params, true);
  // The title match runs first over bare rows; the read filter (page visibility subqueries) then sees only the matches.
  const statement = renderFragment(sqlFragment`WITH titled AS MATERIALIZED (SELECT id FROM pages WHERE title IS NOT NULL AND length(title) >= 3 AND strpos(${queryLower}, lower(title)) > 0)
     SELECT p.id, p.slug, p.title, p.type, p.source_id FROM pages p
     WHERE p.id IN (SELECT id FROM titled) AND ${trustedSql(filter)}
     ORDER BY p.source_id, p.slug LIMIT 50`);
  const found = await exec.executeRaw<TitledPage>(statement.text, params);
  return found.map(r => ({ ...r, id: Number(r.id) }));
}

export async function wordLexemes(exec: LegacyUnscopedRead, words: string[]): Promise<Map<string, string[]>> {
  const found = await rows<{ w: string; lexemes: string[] | string | null }>(exec,
    sqlFragment`SELECT w, tsvector_to_array(to_tsvector(${getFtsLanguage()}::regconfig, w)) AS lexemes FROM unnest(${words}::text[]) AS w`);
  return new Map(found.map(r => [r.w,
    Array.isArray(r.lexemes) ? r.lexemes : typeof r.lexemes === 'string' ? r.lexemes.replace(/^\{|\}$/g, '').split(',').filter(Boolean) : []]));
}

/**
 * Live entity pages under `filter`: unquarantined ones with `excludeQuarantined` (doctor graph_coverage), in one
 * source with `sourceId` (doctor orphan_ratio).
 */
export async function countEntityPages(exec: LegacyUnscopedRead, filter: EntityTypeFilter, opts?: { sourceId?: string; excludeQuarantined?: boolean }): Promise<number> {
  const isEntity = entityTypePredicateSql('pages', filter);
  const { text, params } = opts?.excludeQuarantined
    ? renderFragment(sqlFragment`SELECT COUNT(*)::int AS count FROM pages WHERE pages.deleted_at IS NULL AND ${isEntity} AND ${trustedSql(quarantineFilterFragment('pages'))}`)
    : renderFragment(sqlFragment`SELECT COUNT(*)::int AS count FROM pages
      WHERE ${isEntity} AND pages.deleted_at IS NULL
        ${opts?.sourceId ? sqlFragment`AND pages.source_id = ${opts.sourceId}::text` : sqlFragment``}`);
  return Number((await exec.executeRaw<{ count: number }>(text, params))[0]?.count ?? 0);
}

/** The page feature `entityFeatureCoverage` looks for: an inbound link, or a timeline entry. */
export type EntityCoverageFeature = 'links' | 'timeline';

/** The row that marks a sampled entity `s` as having each feature. */
const COVERAGE_FEATURE_MATCH = {
  links: 'SELECT 1 FROM links f WHERE f.to_page_id = s.id',
  timeline: 'SELECT 1 FROM timeline_entries f WHERE f.page_id = s.id',
} as const;

/**
 * `{ sampleSize, matched }` over the live unquarantined entity pages under `filter`: how many there are (or how
 * many a TABLESAMPLE BERNOULLI of `samplePercent` drew) and how many of them have `feature` (doctor
 * entity_link_coverage and timeline_coverage, onboard impact capture). Both counts come from the same sampled
 * rows, so the ratio never exceeds 100%.
 */
export async function entityFeatureCoverage(exec: LegacyUnscopedRead, filter: EntityTypeFilter, feature: EntityCoverageFeature, opts?: { samplePercent?: number }): Promise<{ sampleSize: number; matched: number }> {
  if (!Object.hasOwn(COVERAGE_FEATURE_MATCH, feature)) throw new Error(`entityFeatureCoverage: unknown feature ${String(feature)}`);
  const pct = opts?.samplePercent;
  if (pct !== undefined && !(Number.isFinite(pct) && pct > 0 && pct <= 100)) {
    throw new Error(`entityFeatureCoverage: samplePercent must be a number in (0, 100], got ${String(pct)}`);
  }
  const sample = pct === undefined ? '' : `TABLESAMPLE BERNOULLI (${pct})`;
  const { text, params } = renderFragment(sqlFragment`WITH sampled_entities AS (
         SELECT p.id
           FROM pages p ${trustedSql(sample)}
          WHERE ${entityTypePredicateSql('p', filter)} AND p.deleted_at IS NULL AND ${trustedSql(quarantineFilterFragment('p'))}
       )
       SELECT
         COUNT(*)::int AS sample_size,
         COUNT(*) FILTER (
           WHERE EXISTS (${trustedSql(COVERAGE_FEATURE_MATCH[feature])})
         )::int AS matched
         FROM sampled_entities s`);
  const row = (await exec.executeRaw<{ sample_size: number; matched: number }>(text, params))[0];
  return { sampleSize: Number(row?.sample_size ?? 0), matched: Number(row?.matched ?? 0) };
}

/** Live meeting pages with an effective date: what extract-timeline-from-meetings can read (doctor timeline_coverage). */
export async function countDatedMeetingPages(exec: LegacyUnscopedRead): Promise<number> {
  const rows = await exec.executeRaw<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM pages
         WHERE type = 'meeting' AND effective_date IS NOT NULL AND deleted_at IS NULL`,
  );
  return Number(rows[0]?.count ?? 0);
}
