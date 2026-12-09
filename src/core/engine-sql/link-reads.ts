import { privateLinkOriginFilterForCaller } from '../search/private-visibility.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { TEMPORAL_LINK_SELECT_SQL } from '../link-validity.ts';
import { temporalLinkJoinSql } from '../link-validity.ts';
import {getFtsLanguage} from '../fts-language.ts';

import type { LegacyUnscopedRead } from './brands.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { sqlFragment, trustedSql } from './fragment.ts';
import { rows } from './search-reads.ts';

/** One returned link context worldLinkContexts checks (eligibility/fence-overlay.ts): its row index, stored edge and text. */
export interface LinkContextMatch { i: number; link_source: string | null; context: string;
    page_id: number | null; }
/** One ask worldLinkContexts sends: which row of the page's fence it is, its endpoints, its type and its context text. */
export interface LinkContextAsk { i: number; fromSourceId: string; fromSlug: string; toSourceId: string; toSlug: string; linkType: string;
    context: string; }
/** An origin page body worldLinkContexts reads; a segmented page is never returned. */
export interface LinkContextOriginPage { id: number; source_id: string; slug: string; compiled_truth: string | null;
    timeline: string | null; }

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

export async function wordLexemes(exec: LegacyUnscopedRead, words: string[]): Promise<Map<string, string[]>> {
  const found = await rows<{ w: string; lexemes: string[] | string | null }>(exec,
    sqlFragment`SELECT w, tsvector_to_array(to_tsvector(${getFtsLanguage()}::regconfig, w)) AS lexemes FROM unnest(${words}::text[]) AS w`);
  return new Map(found.map(r => [r.w,
    Array.isArray(r.lexemes) ? r.lexemes : typeof r.lexemes === 'string' ? r.lexemes.replace(/^\{|\}$/g, '').split(',').filter(Boolean) : []]));
}


/**
 * Link endpoints by slug: every live page in the origin source, plus other
 * sources' pages for the slugs the origin lacks or a link names elsewhere ($3).
 * The origin read and each source's residual read use (source_id, slug).
 */
export const LINK_ENDPOINTS_SQL = `WITH own AS (
    SELECT slug, source_id, type, knowledge_revision,
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso
    FROM pages WHERE source_id=$1 AND slug=ANY($2::text[]) AND deleted_at IS NULL),
  elsewhere AS (SELECT array_agg(k) AS refs FROM unnest($2::text[]) k WHERE k=ANY($3::text[]) OR NOT EXISTS (SELECT 1 FROM own WHERE own.slug=k))
  SELECT slug, source_id, type, knowledge_revision, updated_at_iso FROM own
  UNION ALL
  SELECT p.slug, p.source_id, p.type, p.knowledge_revision, NULL::text AS updated_at_iso FROM elsewhere e, sources s, LATERAL (SELECT slug, source_id, type, knowledge_revision
    FROM pages WHERE source_id=s.id AND slug=ANY(e.refs) AND deleted_at IS NULL OFFSET 0) p
  WHERE s.id<>$1`;

/** `updated_at_iso` (UTC, microseconds) is set on the origin source's rows only; another source's row carries null. */
export interface LinkEndpointPage {
    slug: string;
    source_id: string;
    type: string;
    knowledge_revision: string;
    updated_at_iso: string | null;
}

/** The live pages LINK_ENDPOINTS_SQL names: the origin source's rows first (automatic link preparation). */
export async function listLinkEndpointPages(exec: LegacyUnscopedRead, sourceId: string, slugs: string[], crossSourceSlugs: string[]): Promise<LinkEndpointPage[]> {
    return exec.executeRaw<LinkEndpointPage>(LINK_ENDPOINTS_SQL, [sourceId, slugs, crossSourceSlugs]);
}


/**
 * Inbound links of the page (`sourceId`, `slug`) from live pages of the same source, mentions left out (the entity
 * card's backlink_count). With `excludePrivate` the referrer and the link's origin must be readable; an origin must
 * be live, and in the same source with `originSameSource`.
 */
export async function countInboundLinks(exec: LegacyUnscopedRead, slug: string, sourceId: string, opts: {
    excludePrivate: boolean;
    originSameSource: boolean;
}): Promise<number> {
    const privacy = opts.excludePrivate
        ? sqlFragment ` AND ${trustedSql(privatePagesFilterForCaller('f'))} AND ${trustedSql(privateLinkOriginFilterForCaller('l'))}`
        : sqlFragment ``;
    const originSource = opts.originSameSource ? sqlFragment ` AND lo.source_id = ${sourceId}` : sqlFragment ``;
    const found = await rows<{
        n: string | number;
    }>(exec, sqlFragment `SELECT COUNT(*) AS n
       FROM links l
       JOIN pages f ON f.id = l.from_page_id
       JOIN pages t ON t.id = l.to_page_id
      WHERE t.slug = ${slug} AND t.source_id = ${sourceId} AND f.source_id = ${sourceId} AND f.deleted_at IS NULL
        AND COALESCE(l.link_source, '') <> 'mentions'${privacy} AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM pages lo WHERE lo.id = l.origin_page_id AND lo.deleted_at IS NULL${originSource}))`);
    return Number(found[0]?.n ?? 0);
}

/** One inbound edge of the entity card, with the raw temporal columns of `TEMPORAL_LINK_SELECT_SQL` (annotateTemporalRow). */
export interface EntityInboundEdgeRow {
    from_slug: string;
    link_type: string;
    context: string | null;
    temporal_ranges: string | null;
    temporal_semantics: string | null;
    temporal_disputed: boolean | null;
    temporal_undated_past: number | null;
    temporal_first_start: string | null;
    temporal_recorded_at: Date | string | null;
    temporal_retired_at: Date | string | null;
}

/**
 * The links countInboundLinks counts, by link id, each with its referrer's slug and its relationship's temporal
 * columns in the `world` scope with `excludePrivate`, else `all` (the entity card's incoming edges).
 */
export async function readEntityInboundEdges(exec: LegacyUnscopedRead, slug: string, sourceId: string, opts: {
    excludePrivate: boolean;
    originSameSource: boolean;
}): Promise<EntityInboundEdgeRow[]> {
    const privacy = opts.excludePrivate
        ? sqlFragment ` AND ${trustedSql(privatePagesFilterForCaller('f'))} AND ${trustedSql(privateLinkOriginFilterForCaller('l'))}`
        : sqlFragment ``;
    const originSource = opts.originSameSource ? sqlFragment ` AND lo.source_id = ${sourceId}` : sqlFragment ``;
    return rows<EntityInboundEdgeRow>(exec, sqlFragment `SELECT f.slug AS from_slug, l.link_type, l.context${trustedSql(TEMPORAL_LINK_SELECT_SQL)}
           FROM links l
           JOIN pages f ON f.id = l.from_page_id
           JOIN pages t ON t.id = l.to_page_id
           ${trustedSql(temporalLinkJoinSql('l', opts.excludePrivate))}
          WHERE t.slug = ${slug} AND t.source_id = ${sourceId} AND f.source_id = ${sourceId} AND f.deleted_at IS NULL
            AND COALESCE(l.link_source, '') <> 'mentions'${privacy} AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM pages lo WHERE lo.id = l.origin_page_id AND lo.deleted_at IS NULL${originSource}))
          ORDER BY l.id`);
}
