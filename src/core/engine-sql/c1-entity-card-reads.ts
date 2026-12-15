/**
 * C1 carry (EMBER-c1-156 row 2c-1): the entity card's backlink count, incoming edges and active-fact count
 * (verbs/entity-card.ts assembleCard). Byte copies of rust-engine/main 31dafce26a engine-sql/link-reads.ts
 * countInboundLinks, EntityInboundEdgeRow and readEntityInboundEdges (:218-268) and engine-sql/facts-cycle.ts
 * EntityFactCountOpts and countWorldFacts (:310-336), kept in a carry-owned file.
 */
import type { EngineRawRead } from './cli-reads-ops.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { rows } from './search-reads.ts';
import { privateFactFilterForReader, privateLinkOriginFilterForCaller, privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { TEMPORAL_LINK_SELECT_SQL, temporalLinkJoinSql } from '../link-validity.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';

/**
 * Inbound links of the page (`sourceId`, `slug`) from live pages of the same source, mentions left out (the entity
 * card's backlink_count). With `excludePrivate` the referrer and the link's origin must be readable; an origin must
 * be live, and in the same source with `originSameSource`.
 */
export async function countInboundLinks(exec: LegacyUnscopedRead, slug: string, sourceId: string, opts: { excludePrivate: boolean; originSameSource: boolean }): Promise<number> {
  const privacy = opts.excludePrivate
    ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('f'))} AND ${trustedSql(privateLinkOriginFilterForCaller('l'))}`
    : sqlFragment``;
  const originSource = opts.originSameSource ? sqlFragment` AND lo.source_id = ${sourceId}` : sqlFragment``;
  const found = await rows<{ n: string | number }>(exec, sqlFragment`SELECT COUNT(*) AS n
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
export async function readEntityInboundEdges(exec: LegacyUnscopedRead, slug: string, sourceId: string, opts: { excludePrivate: boolean; originSameSource: boolean }): Promise<EntityInboundEdgeRow[]> {
  const privacy = opts.excludePrivate
    ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('f'))} AND ${trustedSql(privateLinkOriginFilterForCaller('l'))}`
    : sqlFragment``;
  const originSource = opts.originSameSource ? sqlFragment` AND lo.source_id = ${sourceId}` : sqlFragment``;
  return rows<EntityInboundEdgeRow>(exec, sqlFragment`SELECT f.slug AS from_slug, l.link_type, l.context${trustedSql(TEMPORAL_LINK_SELECT_SQL)}
           FROM links l
           JOIN pages f ON f.id = l.from_page_id
           JOIN pages t ON t.id = l.to_page_id
           ${trustedSql(temporalLinkJoinSql('l', opts.excludePrivate))}
          WHERE t.slug = ${slug} AND t.source_id = ${sourceId} AND f.source_id = ${sourceId} AND f.deleted_at IS NULL
            AND COALESCE(l.link_source, '') <> 'mentions'${privacy} AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM pages lo WHERE lo.id = l.origin_page_id AND lo.deleted_at IS NULL${originSource}))
          ORDER BY l.id`);
}

/** What `countWorldFacts` counts: the entity-card payload's predicate. */
export interface EntityFactCountOpts {
  sourceId: string;
  entitySlugs: string[];
  /** Keep world facts only (a remote card). */
  worldOnly: boolean;
  /** Drop facts the caller may not read (a private-provenance page), by `privateFactFilterForReader`. */
  excludePrivate: boolean;
  eligibility?: ReadEligibility;
}

/**
 * The entity card's exact active-fact count: facts of the named entity slugs in one source that are unexpired (a lapsed
 * `valid_until` still counts), under the card's visibility, privacy and read eligibility.
 */
export async function countWorldFacts(raw: EngineRawRead, opts: EntityFactCountOpts): Promise<number> {
  const visibility = trustedSql(opts.worldOnly ? ` AND visibility = 'world'` : '');
  const privacy = opts.excludePrivate ? trustedSql(` AND ${privateFactFilterForReader('facts')}`) : trustedSql('');
  const { text, params } = renderFragment(sqlFragment`SELECT COUNT(*) AS n
           FROM facts
          WHERE source_id = ${opts.sourceId} AND entity_slug = ANY(${opts.entitySlugs}::text[])
            AND expired_at IS NULL${visibility}${privacy}
            AND ${trustedSql(projectionEligibleSql('facts', 'facts', opts.eligibility))}`);
  const rows = await raw<{ n: string | number }>(text, params);
  return Number(rows[0]?.n ?? 0);
}

