import { privatePagesFilterFastForCaller } from '../search/private-visibility.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { privateLinkOriginFilterForCaller } from '../search/private-visibility.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { activationSuppressedSql } from '../eligibility/sql.ts';
import { pageEligibleSql } from '../eligibility/sql.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';



/** The caller's read filters the referrer CTEs apply. */
export interface ReferrerSqlScope {
  excludePrivate: boolean;
  eligibility?: ReadEligibility;
  includeQuarantined?: boolean;
}


/** The caller's read filters, shared by the single-target CTE and its batched variant. */
export function referrerFilters(scope: ReferrerSqlScope) {
  return {
    targetPriv: scope.excludePrivate ? ` AND ${privatePagesFilterForCaller('t')}` : '',
    linkPriv: ` AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM pages o WHERE o.id = l.origin_page_id AND ${rederiveHiddenSql('pages', 'o')}))`
      + (scope.excludePrivate ? ` AND ${privateLinkOriginFilterForCaller('l')}` : ''),
    pagePriv: scope.excludePrivate ? ` AND ${privatePagesFilterFastForCaller('f')}` : '',
    pageTrust: ` AND ${pageEligibleSql('f', scope.eligibility)}${scope.includeQuarantined ? '' : ` AND ${quarantineFilterFragment('f')}`}`,
  };
}


/**
 * The shared CTE `typed`: one row per referring page with its canonical type
 * and date. Params $1..$5 are fixed (target sources, target slugs, referrer
 * sources, stored type aliases, their canonical types; all bound as text[]).
 * The target's own privacy is checked once in `tgt`, and the referring page
 * ids are collected once in `refs`, so a hub with thousands of inbound links
 * costs one hashed membership test per candidate page.
 */
export function referrersCte(scope: ReferrerSqlScope): string {
  const { targetPriv, linkPriv, pagePriv, pageTrust } = referrerFilters(scope);
  return `WITH tgt AS MATERIALIZED (
      SELECT t.id FROM pages t JOIN unnest($1::text[], $2::text[]) AS k(s, g) ON t.source_id = k.s AND t.slug = k.g
       WHERE t.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 't')}${targetPriv}
    ),
    refs AS MATERIALIZED (
      SELECT DISTINCT l.from_page_id AS id FROM links l WHERE l.to_page_id IN (SELECT id FROM tgt)${linkPriv}
    ),
    typed AS MATERIALIZED (
      SELECT f.id, f.slug, f.source_id, f.type,
             COALESCE(f.effective_date, f.updated_at) AS d,
             COALESCE(($5::text[])[array_position($4::text[], f.type)], NULLIF(f.type, ''), 'untyped') AS canonical_type
        FROM pages f
       WHERE f.id IN (SELECT id FROM refs)
         AND f.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'f')} AND f.source_id = ANY($3::text[])
         AND f.id NOT IN (SELECT id FROM tgt)${pagePriv}${pageTrust}
    )`;
}


/** A timestamp as UTC ISO text with microseconds (a cursor compares at full precision). */
export const dateText = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;


/**
 * The live pages with this slug (`$1`) in these sources (`$2`, text[]): the entity page's candidate sources. With
 * `excludePrivate` a page the caller cannot read (`privatePagesFilterForCaller`) is left out, so it resolves like a missing one.
 */
export function referrerTargetSourcesSql(excludePrivate: boolean): string {
  return excludePrivate
    ? `SELECT p.source_id FROM pages p WHERE p.slug = $1 AND p.source_id = ANY($2::text[]) AND p.deleted_at IS NULL AND ${privatePagesFilterForCaller('p')}`
    : 'SELECT source_id FROM pages WHERE slug = $1 AND source_id = ANY($2::text[]) AND deleted_at IS NULL';
}


/** The referrer page's type filter: `$6` a canonical or stored type, or null for every type. */
const REFERRER_TYPE_FILTER = `($6::text IS NULL OR canonical_type = $6 OR type = $6)`;


/** The canonical and stored types among the referrers (no type filter). Params: the five of `referrersCte`. */
export function referrerTypesSql(scope: ReferrerSqlScope): string {
  return `${referrersCte(scope)} SELECT DISTINCT canonical_type, type FROM typed`;
}


/** The referrer page's total. Params: the five of `referrersCte`, then $6 the type (or null). */
export function referrerCountSql(scope: ReferrerSqlScope): string {
  return `${referrersCte(scope)} SELECT count(*)::int AS n FROM typed WHERE ${REFERRER_TYPE_FILTER}`;
}


/**
 * One referrer page, newest first by `(d DESC, source_id, slug)`, the text keys in byte order (COLLATE "C"). Params: the five of `referrersCte`, $6 the type (or
 * null); with a cursor $7 its date (or null), $8 its source and $9 its slug; then the row limit, last. $7 binds as text
 * (`$7::text::timestamptz`): bound as a timestamptz, postgres.js turns it into a JavaScript Date and drops the
 * microseconds, so the next page skipped a referrer dated earlier in the cursor row's millisecond.
 */
export function referrerRowsSql(scope: ReferrerSqlScope, cursor: boolean): string {
  const after = cursor ? ` AND ((d IS NOT DISTINCT FROM $7::text::timestamptz AND (source_id COLLATE "C", slug COLLATE "C") > ($8::text, $9::text))
                OR ($7::text::timestamptz IS NOT NULL AND (d < $7::text::timestamptz OR d IS NULL)))` : '';
  return `${referrersCte(scope)}
     SELECT id, slug, source_id, type, canonical_type, ${dateText('d')} AS d FROM typed
      WHERE ${REFERRER_TYPE_FILTER}${after}
      ORDER BY d DESC NULLS LAST, source_id COLLATE "C", slug COLLATE "C" LIMIT $${cursor ? 10 : 7}`;
}


/** The card details of the referring pages a group read kept (`$1` the page ids, as int[]). */
export function referrerPageDetailsSql(): string {
  return `SELECT id, title, left(${boundedBodyPrefixSql('pages')}, 4000) AS body,
            CASE WHEN effective_date IS NULL THEN 'updated_at' ELSE COALESCE(effective_date_source, 'effective_date') END AS date_source,
            trust_tier, write_origin, ${activationSuppressedSql('pages', 'pages')} AS flagged, frontmatter
       FROM pages WHERE id = ANY($1::int[]) AND ${rederiveHiddenSql('pages', 'pages')}`;
}
