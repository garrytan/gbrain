/**
 * Byte-identical pins for the caller raw SQL that became typed engine members (Rust engine lane 11).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member sends Postgres exactly the statement text its caller ran through `executeRaw` before the
 *    move. Each expected text below is copied verbatim from the caller at 7470c703ed, or at the commit its `from`
 *    names, except where a pin's comment names an equivalent statement.
 *  - Regression: an edited statement changes what Postgres and PGLite answer while the parity cases may still pass on
 *    a small fixture.
 *  - Why existing coverage misses it: the sql-text goldens cover the W1 domains only (test/engine-sql-sql-text.test.ts),
 *    and these members live outside them.
 *  - Seam: the fake postgres.js driver (test/helpers/fake-postgres-sql.ts) records the text; no database runs.
 */
import { describe, expect, test } from 'bun:test';
import { makeEngineWithFake, runCase, withPinnedSqlEnvironment, type SqlCase } from './helpers/postgres-engine-sql-cases.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { chunkGenerationProbe, requiresSafeChunks, safeChunksFilter, servedTextProjectionFilter } from '../src/core/search/safe-chunks.ts';
import { TIMELINE_SEPARATOR } from '../src/core/page-window/document.ts';
import { boundedBodyPrefixSql } from '../src/core/page-window/bounded-lead.ts';
import { privateLinkOriginFilterForCaller, privatePagesFilterFastForCaller, privatePagesFilterForCaller, remoteReadFloorSql, privateFactFilterForReader, privateFactFilterForCaller, privateTimelineEventFilterForCaller, privateTimelineEventFilterFragment } from '../src/core/search/private-visibility.ts';
import { planManualClient, GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { clientGrantInsert, grantValidationContext, insertClientGrant } from '../src/core/grants/service.ts';
import { CREDENTIAL_SQL, OAUTH_CODE_SQL, OAUTH_EXPIRE_ALL_SQL, OAUTH_REFRESH_SQL, OAUTH_TOKEN_SQL } from '../src/core/engine-sql/access-credentials.ts';
import { CLIENT_GRANT_SQL } from '../src/core/engine-sql/client-grants.ts';
import { PENDING_WRITE_HEALTH_SQL } from '../src/core/engine-sql/telemetry.ts';
import { ABANDONED_TAKES_SQL, TOP_RESOLVED_TAKES_SQL } from '../src/core/engine-sql/takes-reads.ts';
import { createHash } from 'node:crypto';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';

/** get_page's chunk generation probe as its caller built it (get-page-body.ts, a role that reads page_body_manifest). */
const GET_PAGE_GENERATION_PROBE = chunkGenerationProbe('content_chunks', true);
/** chunkManifestReads' privilege probe, which a Postgres engine runs before get_page's chunk reads (safe-chunks.ts). */
const CHUNK_MANIFEST_ACCESS = `-- chunk-visibility-ok: whether any chunk row of a segmented body exists, no row is returned
SELECT has_table_privilege('page_body_manifest', 'SELECT') AS readable,
  NOT has_table_privilege('page_body_manifest', 'SELECT')
    AND (EXISTS (SELECT 1 FROM content_chunks WHERE body_generation IS NOT NULL)
      OR EXISTS (SELECT 1 FROM content_chunks WHERE occurrence_id IS NOT NULL)) AS segmented`;
import { markedScopeSources } from '../src/core/access/attest-sources.ts';
import { resolveTokenGrant, touchTokenLastUsed } from '../src/core/grants/legacy-token.ts';
import { OAuthGrants } from '../src/core/oauth-grants.ts';
import { hashToken } from '../src/core/utils.ts';
import { pageEligibleSql, projectionEligibleSql, rederiveHiddenSql } from '../src/core/eligibility/sql.ts';
import { grantedPrivateFactSql } from '../src/core/access/member-facts.ts';
import { quarantineFilterFragment } from '../src/core/quarantine.ts';
import { pageReadFilter } from '../src/core/search/read-policy-sql.ts';
import type { TrustTier } from '../src/core/trust/tier.ts';
import { SAVED_FACT_COLLAPSE_COLUMNS } from '../src/core/search/saved-fact-collapse.ts';
import { MARKDOWN_CHUNKER_VERSION } from '../src/core/chunkers/recursive.ts';
import { syncDeleteOrigin } from '../src/core/persistence/sync-delete-tombstones.ts';
import { extractedFromPageSql } from '../src/core/facts/gone-page-facts.ts';
import { holdAppliesToPageSql } from '../src/core/write-gate-binding.ts';

/** findPrivateOnlySlugs' statement, as the caller built it at f9592f7a7e (private-visibility.ts:1162). */
const privateOnlySlugsSql = (scopeClause: string, includeDeleted: boolean) => `SELECT p.slug FROM pages p
      WHERE p.slug = ANY($1::text[])
        ${includeDeleted ? '' : 'AND p.deleted_at IS NULL'}
        ${scopeClause}
      GROUP BY p.slug
      HAVING bool_and(NOT (${privatePagesFilterForCaller('p')}))`;
/** persistence/concept-rebuild.ts STATED_SQL at 7c85d5696f, rebuilt from the builders it interpolated. */
const conceptStatedSql = () => `SELECT array_remove(ARRAY[
  CASE WHEN EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $2 AND (f.entity_slug = $3 OR f.source_markdown_slug = $3) AND NOT ${extractedFromPageSql('f', '$3')}) THEN 'facts' END,
  CASE WHEN EXISTS (SELECT 1 FROM takes t WHERE t.page_id = $1) THEN 'takes' END,
  CASE WHEN EXISTS (SELECT 1 FROM timeline_entries t WHERE t.page_id = $1) THEN 'timeline_entries' END,
  CASE WHEN EXISTS (SELECT 1 FROM links l WHERE (l.to_page_id = $1 OR l.from_page_id = $1) AND l.link_source IS NOT NULL
    AND l.link_source <> ALL($4::text[])) THEN 'links' END,
  CASE WHEN EXISTS (SELECT 1 FROM tags t WHERE t.page_id = $1) THEN 'tags' END,
  CASE WHEN EXISTS (SELECT 1 FROM files x WHERE x.page_id = $1) THEN 'files' END,
  CASE WHEN EXISTS (SELECT 1 FROM page_aliases a WHERE a.source_id = $2 AND a.slug = $3) THEN 'page_aliases' END,
  CASE WHEN EXISTS (SELECT 1 FROM slug_aliases a WHERE a.source_id = $2 AND a.canonical_slug = $3) THEN 'slug_aliases' END,
  CASE WHEN EXISTS (SELECT 1 FROM core_edit_notices c WHERE c.source_id = $2 AND c.slug = $3) THEN 'core_edit_notices' END,
  CASE WHEN EXISTS (SELECT 1 FROM write_gate_holds h WHERE h.source_id = $2 AND ${holdAppliesToPageSql('h', '$1', '$3')}) THEN 'write_gate_holds' END,
  CASE WHEN EXISTS (SELECT 1 FROM pages p WHERE p.id = $1 AND p.title <> replace(regexp_replace(p.slug, '^.*/', ''), '-', ' ')) THEN 'title' END,
  CASE WHEN EXISTS (SELECT 1 FROM pages p, jsonb_each(p.frontmatter) e WHERE p.id = $1 AND e.key <> ALL($6::text[]) AND e.key <> ALL($5::text[])
    AND NOT (e.key = 'tags' AND e.value = '[]'::jsonb)) THEN 'frontmatter' END,
  CASE WHEN EXISTS (SELECT 1 FROM pages p WHERE p.id = $1 AND p.body_storage IS DISTINCT FROM 'segmented' AND coalesce(p.timeline, '') <> '') THEN 'timeline' END,
  CASE WHEN EXISTS (SELECT 1 FROM pages p WHERE p.id = $1 AND ((p.source_path IS NOT NULL AND p.source_path <> p.slug || '.md')
    OR p.source_uri IS NOT NULL OR p.withheld_source_path IS NOT NULL)) THEN 'source_path' END,
  CASE WHEN EXISTS (SELECT 1 FROM link_transitions t WHERE t.from_page_id = $1 OR t.to_page_id = $1 OR t.origin_page_id = $1) THEN 'link_transitions' END,
  CASE WHEN EXISTS (SELECT 1 FROM raw_data r WHERE r.page_id = $1) THEN 'raw_data' END,
  CASE WHEN EXISTS (SELECT 1 FROM link_edge_proposals e WHERE $1 IN (e.from_page_id, e.a_to_page_id, e.b_to_page_id, e.ending_to_page_id)
    AND e.status IN ('rejected', 'undone', 'reverted_by_user')) THEN 'link_edge_proposals' END,
  CASE WHEN EXISTS (SELECT 1 FROM entity_identities i WHERE i.page_id = $1) THEN 'entity_identities' END,
  CASE WHEN EXISTS (SELECT 1 FROM guest_marks g WHERE g.page_id = $1) THEN 'guest_marks' END,
  CASE WHEN EXISTS (SELECT 1 FROM guest_promotions g WHERE g.guest_page_id = $1) THEN 'guest_promotions' END,
  CASE WHEN EXISTS (SELECT 1 FROM secret_store_occurrence o WHERE o.source_id = $2 AND o.commit_sha IS NULL
    AND (o.page_id = $1 OR (o.page_id IS NULL AND o.slug = $3)) AND NOT EXISTS (SELECT 1 FROM secret_store_occurrence k WHERE k.entry_id = o.entry_id
      AND NOT (k.source_id = $2 AND k.commit_sha IS NULL AND (k.page_id = $1 OR (k.page_id IS NULL AND k.slug = $3)))
      AND (k.commit_sha IS NOT NULL OR EXISTS (SELECT 1 FROM pages pk WHERE pk.deleted_at IS NULL
        AND (pk.id = k.page_id OR (k.page_id IS NULL AND pk.source_id = k.source_id AND pk.slug = k.slug)))))) THEN 'secret_store_occurrence' END,
  CASE WHEN EXISTS (SELECT 1 FROM page_label_guards g WHERE g.page_id = $1) OR EXISTS (SELECT 1 FROM pages p WHERE p.id = $1
    AND p.frontmatter ?| $5::text[]) THEN 'labels' END
], NULL) AS kinds,
  (SELECT ${boundedBodyPrefixSql('p')} FROM pages p WHERE p.id = $1) AS lead, (SELECT p.body_storage = 'segmented' FROM pages p WHERE p.id = $1) AS segmented`;

const memberSql = (member: string) => `SELECT m.id, COALESCE(array_agg(g.group_id ORDER BY g.group_id) FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
  FROM access_members m LEFT JOIN access_group_members g ON g.member_id = m.id
  WHERE m.id = (${member}) AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL
  GROUP BY m.id`;


interface Pin {
  /** The caller site the statement came from, at 7470c703ed unless it names another commit. */
  from: string;
  case: SqlCase;
  /** The statement texts, in order, as the caller sent them; a function renders them in the pinned environment. */
  texts: string[] | (() => string[]);
}

type PinPrivacy = 'none' | 'caller' | 'floor';

/** context/retrieval-reflex.ts's `privacySql` at efeb078093 (`excludePrivate === false` is 'none'). */
function pinnedReflexPrivacy(privacy: PinPrivacy): string {
  return privacy === 'none' ? '' : `AND ${privacy === 'caller' ? privatePagesFilterForCaller('p') : remoteReadFloorSql('p')}`;
}

/** Each retrieval-reflex statement and the brief's entity-page statement at efeb078093, verbatim, for every privacy mode. */
function reflexPins(): Pin[] {
  const PREFIX_SQL = boundedBodyPrefixSql('p');
  const at = (line: string) => `src/core/context/retrieval-reflex.ts:${line} at efeb078093`;
  const scope = (privacy: PinPrivacy) => ({ sourceIds: ['default', 'wiki'], privacy });
  const names = { kind: 'names' as const, titlesLc: ['alice example'], exactSlugs: ['alice-example'], slugSuffixes: ['%/alice-example'] };
  return (['none', 'caller', 'floor'] as const).flatMap((privacy): Pin[] => {
    const privacySql = pinnedReflexPrivacy(privacy);
    /** engine-sql/reflex-reads.ts liveReflexPage (master #10971): live, unmarked, then the privacy conjunct. */
    const live = `p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')}${privacySql ? ` ${privacySql}` : ''}`;
    return [
      { from: `${at('79')} weakTitleHits (${privacy})`,
        case: { method: 'readReflexPages', variant: `titles-${privacy}`, run: e => e.readReflexPages(scope(privacy), { kind: 'titles', titlesLc: ['acme example'] }) },
        texts: () => [`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${PREFIX_SQL} AS compiled_truth
         FROM pages p
        WHERE ${live}
          AND p.source_id = ANY($1::text[])
          AND lower(p.title) = ANY($2::text[])`] },
      { from: `${at('357')} the alias live check (${privacy})`,
        case: { method: 'readReflexLiveKeys', variant: privacy, run: e => e.readReflexLiveKeys(scope(privacy), ['people/alice-example']) },
        texts: () => [`SELECT p.slug, p.source_id FROM pages p
            WHERE ${live} AND p.source_id = ANY($1::text[]) AND p.slug = ANY($2::text[])`] },
      { from: `${at('417')} the title, slug and surname arm (${privacy})`,
        case: { method: 'readReflexPages', variant: `surname-${privacy}`, run: e => e.readReflexPages(scope(privacy), { ...names, surnamePatterns: ['% example'] }) },
        texts: () => [`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${PREFIX_SQL} AS compiled_truth
             FROM pages p
            WHERE ${live}
              AND p.source_id = ANY($1::text[])
              AND ( lower(p.title) = ANY($2::text[])
                 OR p.slug = ANY($3::text[])
                 OR p.slug LIKE ANY($4::text[])
                 OR (lower(p.title) LIKE ANY($5::text[]) AND p.type = 'person') ) ORDER BY p.id`] },
      { from: `${at('428')} the title and slug arm (${privacy})`,
        case: { method: 'readReflexPages', variant: `names-${privacy}`, run: e => e.readReflexPages(scope(privacy), names) },
        texts: () => [`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${PREFIX_SQL} AS compiled_truth
             FROM pages p
            WHERE ${live}
              AND p.source_id = ANY($1::text[])
              AND ( lower(p.title) = ANY($2::text[])
             OR p.slug = ANY($3::text[])
             OR p.slug LIKE ANY($4::text[]) ) ORDER BY p.id`] },
      { from: `${at('447')} the alias-only hydration (${privacy})`,
        case: { method: 'readReflexPages', variant: `slugs-${privacy}`, run: e => e.readReflexPages(scope(privacy), { kind: 'slugs', slugs: ['people/alice-example'] }) },
        texts: () => [`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${PREFIX_SQL} AS compiled_truth
           FROM pages p
          WHERE ${live} AND p.source_id = ANY($1::text[]) AND p.slug = ANY($2::text[])`] },
      { from: `${at('531')} the CJK exact arm (${privacy})`,
        case: { method: 'readReflexPages', variant: `cjk-${privacy}`, run: e => e.readReflexPages(scope(privacy), { kind: 'cjkExact', norms: ['爱丽丝'] }) },
        texts: () => [`SELECT p.slug, p.source_id, p.title, p.type, p.frontmatter, ${PREFIX_SQL} AS compiled_truth
             FROM pages p
            WHERE ${live}
              AND p.source_id = ANY($1::text[])
              AND ( lower(p.title) = ANY($2::text[]) OR p.slug = ANY($3::text[]) )`] },
      { from: `src/core/context/proactive-brief.ts:203 entityPages at efeb078093 (${privacy}, a trust floor)`,
        case: { method: 'readBriefEntityPages', variant: privacy, run: e => e.readBriefEntityPages('default', ['people/alice-example'], { privacy, eligibility: { floor: 'operator_curated', suppressFlagged: true } }) },
        texts: () => [`SELECT p.slug, p.title, p.type FROM pages p
      WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')}${privacy !== 'none' ? ` AND ${privacy === 'caller' ? privatePagesFilterForCaller('p') : remoteReadFloorSql('p')}` : ''}
        AND ${pageEligibleSql('p', { floor: 'operator_curated', suppressFlagged: true })}`] },
    ];
  });
}

/**
 * The proactive brief's meeting, alias, world-fact, edit-page, timeline and revision statements at 0ea77f47bd.
 * The meeting, alias and world-fact texts are verbatim. The edit-page, timeline and revision texts are equivalent
 * statements, not byte for byte: master bound `[source, slug, maxBytes]` and `[pageId, since(, maxBytes)]` and used
 * `$3` before `$1`, and the timeline read used `$2` twice; engine-sql numbers placeholders in the order they appear
 * (renderFragment), so the byte ceiling binds first and `since` binds twice. The same values reach the same places,
 * so the same rows come back in the same order. The rest of each text is verbatim; the parameter test below pins
 * the new order.
 */
function briefPins(): Pin[] {
  const at = (line: string) => `src/core/context/proactive-brief.ts:${line} at 0ea77f47bd`;
  const elig = { floor: 'operator_curated' as const, suppressFlagged: true };
  const fixed: Pin[] = [
    { from: `${at('276')} upcomingMeetings (a trust floor)`,
      case: { method: 'readBriefMeetingPages', variant: 'floor', run: e => e.readBriefMeetingPages(['g1'], '2026-11-20', '2026-11-21~', elig) },
      texts: () => [`SELECT p.slug, p.source_id, p.frontmatter->>'start' AS start, p.frontmatter->'attendees' AS attendees, p.frontmatter->>'account' AS account
       FROM pages p
      WHERE p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')} AND p.type = 'meeting' AND p.source_id = ANY($1::text[])
        AND p.frontmatter->>'start' >= $2 AND p.frontmatter->>'start' <= $3
        AND ${remoteReadFloorSql('p')} AND ${pageEligibleSql('p', elig)}`] },
    { from: `${at('338')} meetingCounterparties (a trust floor)`,
      case: { method: 'readBriefEmailAliasPages', variant: 'floor', run: e => e.readBriefEmailAliasPages('default', ['alice@example.com'], elig) },
      texts: () => [`SELECT a.alias_norm, p.slug, p.title, p.type FROM page_aliases a
       JOIN pages p ON p.source_id = a.source_id AND p.slug = a.slug AND p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')}
      WHERE a.source_id = $1 AND a.alias_norm = ANY($2::text[])
        AND ${remoteReadFloorSql('p')} AND ${pageEligibleSql('p', elig)}`] },
    { from: `${at('421')} loopItems worldProjections (a trust floor)`,
      case: { method: 'readBriefWorldFacts', variant: 'floor', run: e => e.readBriefWorldFacts([7], elig) },
      texts: () => [`SELECT facts.id, facts.fact, facts.trust_tier, facts.write_origin FROM facts
        WHERE facts.id = ANY($1::bigint[]) AND facts.expired_at IS NULL AND facts.visibility = 'world'
          AND ${privateFactFilterForCaller('facts')}
          AND ${projectionEligibleSql('facts', 'facts', elig)}`] },
    { from: `${at('499')} editItem revisions (renumbered: maxBytes $1, pageId $2, since $3)`,
      case: { method: 'readBriefPageVersions', variant: 'default', run: e => e.readBriefPageVersions(5, '2026-11-01T00:00:00.000Z', 65536, 5) },
      texts: [`SELECT v.id, CASE WHEN octet_length(v.compiled_truth) + octet_length(COALESCE(v.timeline, '')) <= $1 THEN v.compiled_truth END AS compiled_truth,
              v.timeline, v.snapshot_at, v.is_deleted
         FROM page_versions v JOIN pages p ON p.id = v.page_id AND ${rederiveHiddenSql('pages', 'p')}
        WHERE v.page_id = $2 AND v.snapshot_at >= $3::timestamptz
        ORDER BY v.id DESC LIMIT 5`] },
  ];
  const byPrivacy = (['none', 'caller', 'floor'] as const).flatMap((privacy): Pin[] => [
    { from: `${at('479')} editItem page (${privacy}, a trust floor; renumbered: maxBytes $1, source $2, slug $3)`,
      case: { method: 'readBriefEditPage', variant: privacy, run: e => e.readBriefEditPage('default', 'people/alice-example', 65536, { privacy, eligibility: elig }) },
      texts: () => [`SELECT p.id, CASE WHEN octet_length(p.compiled_truth) + octet_length(COALESCE(p.timeline, '')) <= $1 THEN p.compiled_truth END AS compiled_truth,
            p.timeline, p.trust_tier, p.write_origin
       FROM pages p
      WHERE p.source_id = $2 AND p.slug = $3 AND p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')}
        AND ${privacy === 'none' ? 'TRUE' : privacy === 'caller' ? privatePagesFilterForCaller('p') : remoteReadFloorSql('p')}
        AND ${pageEligibleSql('p', elig)}`] },
    { from: `${at('491')} editItem timeline entry (${privacy}, a trust floor; renumbered: since $2 and $3)`,
      case: { method: 'readBriefTimelineEntry', variant: privacy, run: e => e.readBriefTimelineEntry(5, '2026-11-01T00:00:00.000Z', { privacy, eligibility: elig }) },
      texts: () => [`SELECT te.id, te.date::text AS date, te.summary, te.detail, te.created_at FROM timeline_entries te
        WHERE te.page_id = $1 AND te.created_at >= $2::timestamptz AND te.date >= $3::timestamptz::date
          AND ${privacy === 'none' ? 'TRUE' : privacy === 'caller' ? privateTimelineEventFilterForCaller('te') : privateTimelineEventFilterFragment('te')}
          AND ${projectionEligibleSql('timeline_entries', 'te', elig)}
        ORDER BY te.created_at DESC, te.date DESC, te.id DESC LIMIT 1`] },
  ]);
  return [...fixed, ...byPrivacy];
}

/**
 * search/entity-facts.ts newestFacts's statement at efeb078093 (`worldOnly` stands for `worldOnlyFacts(opts.remote)`), with
 * master's ordering at ddbcac0b4e (e821edba7f, #10495): a fact whose `valid_from` is unknown or lies in the future sorts by
 * `created_at`.
 */
function pinnedNewestFacts(remote: boolean, worldOnly: boolean, minTrust?: TrustTier): string {
  const visibility = remote ? `${worldOnly ? `AND (f.visibility = 'world' OR ${grantedPrivateFactSql('f')})` : ''} AND ${privateFactFilterForReader('f')}` : '';
  return `SELECT f.id, f.fact, f.entity_slug, f.kind, f.valid_from::text AS valid_from, f.source, ${SAVED_FACT_COLLAPSE_COLUMNS}
       FROM facts f
      WHERE f.source_id = $1 AND f.entity_slug = ANY($2::text[])
        AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
        AND f.source != ALL($3::text[])
        ${visibility}
        AND ${projectionEligibleSql('facts', 'f', { floor: minTrust })}
      ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC
      LIMIT 50`;
}

/** search/evidence-date.ts factObservationDates' page read at 4ca2fa285e, verbatim. */
function pinnedPageDateFields(scope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; excludePrivate?: boolean }): string {
  const params: unknown[] = [['default'], ['meetings/a']];
  const policy = pageReadFilter('p', scope, params, true);
  return `SELECT p.source_id, p.slug, p.frontmatter, p.import_filename FROM pages p
     JOIN unnest($1::text[], $2::text[]) AS w(source_id, slug) ON p.source_id = w.source_id AND p.slug = w.slug WHERE ${policy}`;
}

/** ops/search-type-filter.ts reconcileTypeFilter's probe statement at efeb078093, verbatim (`{ ...scope, excludePrivate }`). */
function pinnedTypeProbe(expanded: string[][], scope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; excludePrivate?: boolean }): string {
  const params: unknown[] = [];
  const filter = pageReadFilter('p', scope, params, true);
  const probes = expanded.flatMap((set, i) => {
    if (set.length === 0) return [];
    params.push(set);
    return [{ name: `t${i}`, sql: `EXISTS (SELECT 1 FROM pages p WHERE ${filter} AND p.type = ANY($${params.length}::text[])) AS t${i}` }];
  });
  return `SELECT probe.*, CASE WHEN ${probes.map(p => `probe.${p.name}`).join(' AND ')} THEN NULL
         ELSE ARRAY(SELECT DISTINCT p.type FROM pages p WHERE ${filter} LIMIT 500) END AS available
       FROM (SELECT ${probes.map(p => p.sql).join(', ')} OFFSET 0) probe`;
}

/**
 * search/evidence-delivery.ts selectLongPages size preflight at efeb078093, verbatim, with master's byte count at ddbcac0b4e
 * (6d2e6bd3bf, #10516): detail low counts the whole timeline's bytes too. `timeline` is detail other than low.
 */
function pinnedLongPageSizes(scope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; excludePrivate?: boolean }, timeline: boolean): string {
  const params: unknown[] = [[3]];
  const filter = pageReadFilter('p', scope, params, true);
  const tl = !timeline ? null : `CASE WHEN COALESCE(p.timeline, '') !~ '\\S' THEN 0 ELSE ${TIMELINE_SEPARATOR.length} + `;
  return `SELECT p.id, char_length(COALESCE(p.compiled_truth, ''))${tl ? ` + ${tl}char_length(p.timeline) END` : ''} AS chars,
              octet_length(COALESCE(p.compiled_truth, '')) + ${tl ? `${tl}octet_length(p.timeline) END` : `octet_length(COALESCE(p.timeline, ''))`} AS bytes FROM pages p
        WHERE p.id = ANY($1::int[]) AND ${filter} AND ${servedTextProjectionFilter('p')}${requiresSafeChunks(scope) ? ` AND ${safeChunksFilter('p')}` : ''}`;
}

/** mentions/referrers-sql.ts referrersCte at 97bf5544dd, verbatim, for the floored remote scope or the local one. */
function pinnedReferrersCte(excludePrivate: boolean, floored: boolean): string {
  return `WITH tgt AS MATERIALIZED (
      SELECT t.id FROM pages t JOIN unnest($1::text[], $2::text[]) AS k(s, g) ON t.source_id = k.s AND t.slug = k.g
       WHERE t.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 't')}${excludePrivate ? ` AND ${privatePagesFilterForCaller('t')}` : ''}
    ),
    refs AS MATERIALIZED (
      SELECT DISTINCT l.from_page_id AS id FROM links l WHERE l.to_page_id IN (SELECT id FROM tgt) AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM pages o WHERE o.id = l.origin_page_id AND ${rederiveHiddenSql('pages', 'o')}))${excludePrivate ? ` AND ${privateLinkOriginFilterForCaller('l')}` : ''}
    ),
    typed AS MATERIALIZED (
      SELECT f.id, f.slug, f.source_id, f.type,
             COALESCE(f.effective_date, f.updated_at) AS d,
             COALESCE(($5::text[])[array_position($4::text[], f.type)], NULLIF(f.type, ''), 'untyped') AS canonical_type
        FROM pages f
       WHERE f.id IN (SELECT id FROM refs)
         AND f.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'f')} AND f.source_id = ANY($3::text[])
         AND f.id NOT IN (SELECT id FROM tgt)${excludePrivate ? ` AND ${privatePagesFilterFastForCaller('f')}` : ''} AND ${pageEligibleSql('f', floored ? { floor: 'operator_curated' } : undefined)} AND ${quarantineFilterFragment('f')}
    )`;
}

/** caller.ts MEMBER_SQL at 7470c703ed: MEMBERS_WHERE_SQL(`m.id = (${member})`), copied verbatim. */

const ADMITTED_REQUEST = 'b0000000-0000-4000-8000-0000000000b1';

const SYNC_PASS_Q = { sourceId: 'default', incarnation: 'inc-1', expected: { parser_version: 'p', markdown_chunker: 4, schema_pack: null } };

/** sync-pass.ts readPages `select` at 2e7e4b6554, verbatim; `offsetZero` is `kind === 'postgres' && !only`. */
function syncPassSelect(offsetZero: boolean): string {
  return `SELECT p.id, p.slug, p.source_path, p.knowledge_revision::text AS revision, p.deleted_at IS NOT NULL AS deleted,
      p.revision_write_request_id::text AS request_id, c.fingerprint IS NOT NULL AS has_record,
      c.origin IS NOT DISTINCT FROM p.source_path AS rec_origin_same,
      CASE WHEN c.origin IS DISTINCT FROM p.source_path THEN c.origin END AS rec_origin,
      c.blob_oid AS rec_blob_oid,
      c.disk_blob_oid IS NOT DISTINCT FROM c.blob_oid AS rec_disk_same,
      CASE WHEN c.disk_blob_oid IS DISTINCT FROM c.blob_oid THEN c.disk_blob_oid END AS rec_disk_blob_oid,
      c.revision IS NULL AS rec_revision_null,
      NULLIF(c.revision, p.knowledge_revision::text) AS rec_revision,
      CASE WHEN c.parser IS DISTINCT FROM $4::jsonb THEN c.parser::text END AS rec_parser, c.parser = $4::jsonb AS rec_parser_expected,
      c.full_episode AS rec_full_episode, c.working AS rec_working,
      (p.page_kind = 'markdown' AND p.chunker_version = ${MARKDOWN_CHUNKER_VERSION} AND p.body_storage IS DISTINCT FROM 'segmented'
        AND p.text_projection_revision IS NOT DISTINCT FROM p.knowledge_revision AND p.contextual_retrieval_mode IS NOT NULL) AS derived_current,
      CASE WHEN p.deleted_at IS NOT NULL THEN ${syncDeleteOrigin('p')} ELSE false END AS sync_deleted
    FROM pages p LEFT JOIN (SELECT fingerprint, completed_keys->0->>'origin' AS origin, completed_keys->0->>'blob_oid' AS blob_oid,
        completed_keys->0->>'disk_blob_oid' AS disk_blob_oid, completed_keys->0->>'revision' AS revision,
        completed_keys->0->'parser' AS parser, completed_keys->0->>'full_episode' AS full_episode, (completed_keys->0->'working')::text AS working
      FROM op_checkpoints WHERE op=$2${offsetZero ? ' OFFSET 0' : ''}) c ON c.fingerprint=$3||p.id::text
    WHERE p.source_id=$1 AND p.source_path IS NOT NULL`;
}

/** sync-holds.ts READ_HOLD_RECORD_SQL at 8bfcd19ad8, verbatim. */
const READ_HOLD_RECORD_SQL = `CASE WHEN COALESCE(s.config->>'mirror_read_only','false')='true' THEN jsonb_set(h.completed_keys->0,'{read_only_checkout}','true'::jsonb) ELSE h.completed_keys->0 END`;

/** entity-card.ts CARD_ROW_COLUMNS at 7470c703ed, verbatim. */
function CARD_ROW_COLUMNS(): string {
  return `slug, source_id, title, type, frontmatter, ${boundedBodyPrefixSql('pages')} AS compiled_truth, updated_at,
              GREATEST(last_retrieved_at, (SELECT r.last_retrieved_at FROM page_retrievals r WHERE r.page_id = pages.id)) AS last_retrieved_at`;
}

describe('the reflex and brief members keep the request-abort check of executeRaw', () => {
  // The warm CLI socket and the Rust owner IPC server abort a request whose client left; the Postgres engine then
  // refuses every later statement of it. The reflex and brief members delegate through executeRaw so that check stays.
  const scope = { sourceIds: ['default'], privacy: 'floor' as const };
  const calls: Array<[string, (e: any) => Promise<unknown>]> = [
    ['readReflexPages', e => e.readReflexPages(scope, { kind: 'slugs', slugs: ['people/alice-example'] })],
    ['readReflexLiveKeys', e => e.readReflexLiveKeys(scope, ['people/alice-example'])],
    ['readBriefEntityPages', e => e.readBriefEntityPages('default', ['people/alice-example'], { privacy: 'floor' })],
    ['readBriefMeetingPages', e => e.readBriefMeetingPages(['g1'], '2026-11-20', '2026-11-21~')],
    ['readBriefEmailAliasPages', e => e.readBriefEmailAliasPages('default', ['alice@example.com'])],
    ['readBriefWorldFacts', e => e.readBriefWorldFacts([7])],
    ['readBriefEditPage', e => e.readBriefEditPage('default', 'people/alice-example', 65536, { privacy: 'floor' })],
    ['readBriefTimelineEntry', e => e.readBriefTimelineEntry(5, '2026-11-01T00:00:00.000Z', { privacy: 'floor' })],
    ['readBriefPageVersions', e => e.readBriefPageVersions(5, '2026-11-01T00:00:00.000Z', 65536, 5)],
  ];
  for (const [method, call] of calls) {
    test(`${method} throws AbortError and sends no statement on an aborted request`, async () => {
      const { engine, fake } = makeEngineWithFake();
      const controller = new AbortController();
      controller.abort(new Error('client left'));
      const error = await withRequestSignal(controller.signal, () => call(engine)).then(() => undefined, (e: unknown) => e);
      expect((error as DOMException | undefined)?.name).toBe('AbortError');
      expect(fake.trace.filter(s => s.kind === 'query')).toEqual([]);
    });
  }
});

describe('the renumbered brief statements bind the same values in placeholder order', () => {
  const since = '2026-11-01T00:00:00.000Z';
  const cases: Array<[string, (e: any) => Promise<unknown>, unknown[]]> = [
    ['readBriefEditPage', e => e.readBriefEditPage('default', 'people/alice-example', 65536, { privacy: 'none' }), [65536, 'default', 'people/alice-example']],
    ['readBriefTimelineEntry', e => e.readBriefTimelineEntry(5, since, { privacy: 'none' }), [5, since, since]],
    ['readBriefPageVersions', e => e.readBriefPageVersions(5, since, 65536, 5), [65536, 5, since]],
  ];
  for (const [method, run, expected] of cases) {
    test(`${method} parameters`, async () => {
      const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method, variant: 'params', run }));
      expect(capture.error).toBeUndefined();
      expect(capture.trace.filter(s => s.kind === 'query').map(s => s.params)).toEqual([expected]);
    });
  }
  test('readBriefPageVersions refuses a limit that is not a positive integer and sends no statement', async () => {
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'readBriefPageVersions', variant: 'bad-limit', run: e => e.readBriefPageVersions(5, since, 65536, limit) }));
      expect(capture.error).toStartWith('RangeError: readBriefPageVersions: limit must be a positive integer');
      expect(capture.trace.filter(s => s.kind === 'query')).toEqual([]);
    }
  });
});

describe('insertOauthClientGrant sends what insertClientGrant sends', () => {
  // The drift pin: grants/service.ts insertClientGrant stays the provider's path, so the member's constant text and
  // parameter order must keep matching the template it was captured from.
  test('same statement text and parameters for one planned client', async () => {
    const plan = planManualClient('pin-client', ['client_credentials'], 'read write', [], 'default', ['default']);
    const context = await grantValidationContext({ listAllSources: async () => [{ id: 'default' }] } as never);
    const grant = plan.grant(context);
    const sent = async (run: (e: any) => Promise<unknown>) => {
      const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'insert', variant: 'default', run }));
      expect(capture.error).toBeUndefined();
      return capture.trace.filter(s => s.kind === 'query').map(s => ({ text: s.text, params: s.params }));
    };
    const template = await sent(e => insertClientGrant(sqlQueryForEngine(e), grant, plan.metadata));
    const member = await sent(e => e.insertOauthClientGrant(clientGrantInsert(grant, plan.metadata)));
    expect(template.length).toBe(1);
    expect(member).toEqual(template);
    expect(member[0].text).toBe(CREDENTIAL_SQL.client_grant_insert);
  });
});

describe('markedScopeSources sends the same statement through an engine as through a SqlQuery', () => {
  // The drift pin: the grant writes still pass a transaction SqlQuery (the template path); an engine caller now reads
  // through readScopeSourceConfigs. Both must send one text and one parameter list.
  for (const lock of [undefined, 'share', 'update'] as const) {
    test(`lock ${lock ?? 'none'}`, async () => {
      const sent = async (run: (e: any) => Promise<unknown>) => {
        const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'markedScopeSources', variant: lock ?? 'none', run }));
        expect(capture.error).toBeUndefined();
        return capture.trace.filter(s => s.kind === 'query').map(s => ({ text: s.text, params: s.params }));
      };
      const ids = ['team-b', 'team-a', 'team-b'];
      const template = await sent(e => markedScopeSources(sqlQueryForEngine(e), ids, lock));
      const member = await sent(e => markedScopeSources(e, ids, lock));
      expect(template.length).toBe(1);
      expect(member).toEqual(template);
      expect(member[0].params).toEqual([JSON.stringify(['team-b', 'team-a'])]);
    });
  }
});

describe('the bearer check sends the same statements through an engine as through a SqlQuery', () => {
  // The drift pin: a provider built with only `sql` (no engine) keeps the template statements; serve --http passes its
  // engine, which reads through readOauthAccessTokenRows, readActiveAccessTokenByHash and touchAccessTokenLastUsed.
  const TOKEN_ROW = { id: '00000000-0000-4000-8000-0000000000b1', name: 'bearer', scopes: ['read'], permissions: {}, source_grant: 'default',
    source_id: null, federated_read: null, allowed_operations: null, takes_holders: null, grant_revision: 1, min_trust: null,
    private_pages: 'none', member_id: null, may_act_for: null, reads_unscoped: null, created_at: new Date(0) };
  const sent = async (rows: unknown[], degrade: number, run: (e: any) => Promise<unknown>) => {
    let failures = degrade;
    const capture = await withPinnedSqlEnvironment(undefined, () => runCase({
      method: 'verifyAccessToken', variant: 'default', run: async e => {
        await run(e).catch(() => undefined);
        await new Promise(r => setTimeout(r, 20)); // the last-use stamp is fire-and-forget
      },
      rows: [
        [/FROM oauth_tokens t/, () => { if (failures-- > 0) throw Object.assign(new Error('column "surface" does not exist'), { code: '42703' }); return []; }],
        [/SELECT \* FROM access_tokens/, rows],
        [/UPDATE access_tokens SET last_used_at/, []],
      ],
    }));
    expect(capture.error).toBeUndefined();
    return capture.trace.filter(s => s.kind === 'query').map(s => ({ text: s.text, params: s.params }));
  };
  for (const degrade of [0, 4]) {
    test(`a legacy token with ${degrade} failed OAuth rungs`, async () => {
      const template = await sent([TOKEN_ROW], degrade, e => new GBrainOAuthProvider({ sql: sqlQueryForEngine(e) }).verifyAccessToken('tok'));
      const member = await sent([TOKEN_ROW], degrade, e => new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), engine: e }).verifyAccessToken('tok'));
      expect(template.length).toBe(degrade + 3);
      expect(member).toEqual(template);
    });
  }
  test('an unknown token', async () => {
    const template = await sent([], 0, e => new GBrainOAuthProvider({ sql: sqlQueryForEngine(e) }).verifyAccessToken('tok'));
    const member = await sent([], 0, e => new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), engine: e }).verifyAccessToken('tok'));
    expect(template.length).toBe(2);
    expect(member).toEqual(template);
  });
  for (const unified of [true, false]) {
    test(`touchTokenLastUsed on a ${unified ? 'unified' : 'legacy'} row`, async () => {
      const row: Record<string, unknown> = unified ? { id: TOKEN_ROW.id, source_grant: 'default' } : { id: TOKEN_ROW.id };
      const template = await sent([], 0, e => touchTokenLastUsed(sqlQueryForEngine(e), row));
      const member = await sent([], 0, e => touchTokenLastUsed(e, row));
      expect(template.length).toBe(1);
      expect(member).toEqual(template);
    });
  }
});

describe('a legacy-shape token converts with the same statement through an engine as through a SqlQuery', () => {
  // serve --http and the legacy transport pass their engine, so resolveTokenGrant runs convertLegacyAccessTokenGrant;
  // without an engine it keeps the template. Both send the same text and params and authorize the same grant.
  const LEGACY_ROW = { id: '00000000-0000-4000-8000-0000000000b2', name: 'legacy', scopes: null, source_grant: null, source_id: null,
    federated_read: null, allowed_operations: null, takes_holders: null, grant_revision: 0, created_at: new Date(0),
    permissions: { source_id: 'default', federated_read: ['default', 'wiki'], takes_holders: ['world', 'garry'] } };
  const converted = { ...LEGACY_ROW, source_grant: 'federated', source_id: 'default', federated_read: ['default', 'wiki'],
    takes_holders: ['garry', 'world'], grant_revision: 1 };
  const resolved = async (run: (e: any) => Promise<unknown>, returned: unknown[]) => {
    let grant: unknown;
    const capture = await withPinnedSqlEnvironment(undefined, () => runCase({
      method: 'resolveTokenGrant', variant: 'legacy', run: async e => { grant = await run(e); },
      rows: [[/UPDATE access_tokens SET source_grant/, returned]],
    }));
    expect(capture.error).toBeUndefined();
    return { grant, sent: capture.trace.filter(s => s.kind === 'query').map(s => ({ text: s.text, params: s.params })) };
  };
  for (const [label, returned] of [['the row converts', [converted]], ['another reader converted it first', []]] as const) {
    test(label, async () => {
      const template = await resolved(e => resolveTokenGrant(sqlQueryForEngine(e), LEGACY_ROW), [...returned]);
      const member = await resolved(e => resolveTokenGrant(sqlQueryForEngine(e), LEGACY_ROW, e), [...returned]);
      expect(template.sent.length).toBe(1);
      expect(member).toEqual(template);
    });
  }
});

describe('the expired-credential sweep sends the same statements through an engine as through a SqlQuery', () => {
  // serve --http passes its engine, so sweepExpiredTokens runs deleteExpiredOauthCredentials; a provider built with only
  // `sql` keeps the template statements. Both send the same text and params and return the same count.
  const swept = async (run: (e: any) => Promise<number>) => {
    let count: number | undefined;
    const capture = await withPinnedSqlEnvironment(undefined, () => runCase({
      method: 'sweepExpiredTokens', variant: 'default', run: async e => { count = await run(e); },
      rows: [[/DELETE FROM oauth_tokens/, [{ '?column?': 1 }, { '?column?': 1 }]], [/DELETE FROM oauth_codes/, [{ '?column?': 1 }]]],
    }));
    expect(capture.error).toBeUndefined();
    return { count, sent: capture.trace.filter(s => s.kind === 'query').map(s => ({ text: s.text, params: s.params })) };
  };
  test('two expired tokens and one expired code', async () => {
    const template = await swept(e => new GBrainOAuthProvider({ sql: sqlQueryForEngine(e) }).sweepExpiredTokens());
    const member = await swept(e => new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), engine: e }).sweepExpiredTokens());
    // Master ceaaca6fae (#10485): the sweep also runs sweepExpiredRotations, whose first statement is the
    // `SELECT to_regclass('oauth_refresh_rotations') IS NOT NULL AS ready` probe (no table answers here), so three statements.
    expect(template.sent.length).toBe(3);
    expect(template.count).toBe(3);
    expect({ ...member, sent: member.sent.map(s => ({ ...s, params: s.params.map(() => 'now') })) })
      .toEqual({ ...template, sent: template.sent.map(s => ({ ...s, params: s.params.map(() => 'now') })) });
  });
});

describe('insertOauthToken sends what OAuthGrants.issue sends', () => {
  // The drift pin for a grant built without the transaction handle (mcp-provision, auth.ts): issue() sends the templates
  // through the grant transaction's SqlQuery, so the member's constant text and parameter order must keep matching them.
  // The next describe pins the handle route (what serve --http runs) against the same statements.
  const NOW = 1_700_000_000_000;
  const CLIENT = { client_id: 'pin-oauth', client_name: 'pin', grant_types: ['client_credentials'], scope: 'read write', client_secret_hash: hashToken('secret'),
    client_secret_expires_at: 0, deleted_at: null };
  for (const marked of [true, false]) {
    test(marked ? 'a schema with grant_type' : 'a schema without grant_type', async () => {
      const client = marked ? { ...CLIENT, attest_actor: false } : CLIENT;
      const capture = await withPinnedSqlEnvironment(undefined, () => runCase({
        method: 'issue', variant: marked ? 'grant' : 'plain',
        rows: [[/FROM oauth_clients WHERE client_id = \$1 FOR UPDATE/, [client]]],
        run: async e => {
          const grants = new OAuthGrants({ sql: sqlQueryForEngine(e), transaction: fn => fn(sqlQueryForEngine(e)) as never, tokenTtl: 3600, refreshTtl: 86400, now: () => NOW });
          await grants.clientCredentials('pin-oauth', 'secret');
        },
      }));
      expect(capture.error).toBeUndefined();
      const template = capture.trace.flatMap(t => (t.kind === 'query' && /INSERT INTO oauth_tokens/.test(t.text) ? [{ text: t.text, params: t.params as unknown[] }] : []));
      expect(template.length).toBe(1);
      expect(template[0].text).toBe(marked ? OAUTH_TOKEN_SQL.insert_grant : OAUTH_TOKEN_SQL.insert_plain);
      const [hash, type, clientId, scopes, expiresAt, resource, created, grantType] = template[0].params;
      expect([type, clientId, scopes, expiresAt, resource, created, grantType]).toEqual(['access', 'pin-oauth', '{"read","write"}', NOW / 1000 + 3600, null, NOW / 1000, ...(marked ? ['client_credentials'] : [])]);
      const row = { token_hash: hash as string, token_type: 'access' as const, client_id: 'pin-oauth', scopes: ['read', 'write'], expires_at: expiresAt as number, resource: null, created_at: created as number,
        ...(marked ? { grant_type: 'client_credentials' as const } : {}) };
      const member = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'insertOauthToken', variant: marked ? 'grant' : 'plain', run: e => e.insertOauthToken(row) }));
      expect(member.error).toBeUndefined();
      expect(member.trace.flatMap(t => (t.kind === 'query' ? [{ text: t.text, params: t.params }] : []))).toEqual(template);
    });
  }
});

describe('the OAuth code flow and the token grant send the same statements through the transaction handle as through the SqlQuery', () => {
  // serve --http hands the grant transaction's engine handle to OAuthGrants (`fn(sql, tx)`): the client lock, the code
  // and the token INSERTs then run as members (a store with no raw SQL runs them in one write). A grant built without
  // the handle keeps the templates. Both routes must send the same text and params, in the same order.
  const NOW = 1_700_000_000_000;
  const VERIFIER = 'v'.repeat(43);
  const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
  const REDIRECT = 'https://client.example/callback';
  const CLIENT = { client_id: 'pin-code', client_name: 'pin', grant_types: ['authorization_code', 'client_credentials'], redirect_uris: [REDIRECT], scope: 'read write',
    client_secret_hash: hashToken('secret'), client_secret_expires_at: 0, deleted_at: null, grant_revision: 0, registered_via: 'manual', attest_actor: false };
  const CODE_ROW = { code_hash: 'x', client_id: 'pin-code', scopes: ['read'], code_challenge: CHALLENGE, code_challenge_method: 'S256', redirect_uri: REDIRECT,
    state: null, resource: null, expires_at: NOW / 1000 + 300, created_at: new Date(NOW) };
  const REFRESH_ROW = { token_hash: 'r', token_type: 'refresh', client_id: 'pin-code', scopes: ['read'], expires_at: NOW / 1000 + 3600, resource: null, created_at: new Date(NOW) };
  const sentBy = async (variant: string, run: (e: any) => Promise<unknown>) => {
    const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'issue', variant, run: async e => { await run(e); },
      rows: [[/FROM oauth_clients WHERE client_id = \$1/, [CLIENT]], [/FROM oauth_codes WHERE code_hash/, [CODE_ROW]], [/SELECT code_challenge FROM oauth_codes/, [{ code_challenge: CHALLENGE }]], [/FROM oauth_tokens WHERE token_hash = \$1 AND token_type = 'refresh'/, [REFRESH_ROW]]] }));
    expect(capture.error).toBeUndefined();
    // The random code and token hashes differ per run; every other parameter must match.
    return capture.trace.filter(s => s.kind === 'query').map(s => ({ text: s.text, params: (s.params as unknown[]).map(p => typeof p === 'string' && /^[a-f0-9]{64}$/.test(p) ? 'hash' : p) }));
  };
  const grants = (e: any, handle: boolean) => new OAuthGrants({ sql: sqlQueryForEngine(e), ...(handle ? { engine: e } : {}),
    transaction: fn => (handle ? fn(sqlQueryForEngine(e), e) : fn(sqlQueryForEngine(e))) as never, tokenTtl: 3600, refreshTtl: 86400, now: () => NOW });
  const flow = (handle: boolean) => async (e: any) => {
    const g = grants(e, handle);
    const id = await g.begin('pin-code', { redirectUri: REDIRECT, codeChallenge: CHALLENGE, scopes: ['read'], state: undefined } as never);
    const code = new URL(await g.decide(id, true)).searchParams.get('code')!;
    const issued = await g.exchangeCode('pin-code', code, VERIFIER, REDIRECT, undefined, hashToken('secret'));
    await g.refresh('pin-code', issued.refresh_token!, undefined, undefined, hashToken('secret'));
    await g.clientCredentials('pin-code', 'secret');
    await new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), ...(handle ? { engine: e } : {}) }).challengeForAuthorizationCode({ client_id: 'pin-code' } as never, code);
  };
  test('begin, decide, the code lookup, exchangeCode, refresh and clientCredentials', async () => {
    const template = await sentBy('flow-template', flow(false));
    const member = await sentBy('flow-member', flow(true));
    // exchangeCode (after the code delete) and refresh (after the client lock) ask whether the brain has refresh families
    // (master's to_regclass probe, ceaaca6fae #10485); the fake never answers ready, so nothing caches it.
    expect(template.map(s => s.text.trim().split(/\s+/).slice(0, 3).join(' '))).toEqual([
      'SELECT * FROM', 'SELECT * FROM', 'INSERT INTO oauth_codes', 'SELECT * FROM', 'SELECT * FROM',
      'DELETE FROM oauth_codes', "SELECT to_regclass('oauth_refresh_rotations') IS", 'INSERT INTO oauth_tokens', 'INSERT INTO oauth_tokens', 'SELECT * FROM', "SELECT to_regclass('oauth_refresh_rotations') IS", 'SELECT * FROM', 'DELETE FROM oauth_tokens',
      'INSERT INTO oauth_tokens', 'INSERT INTO oauth_tokens', 'SELECT * FROM', 'INSERT INTO oauth_tokens', 'SELECT code_challenge FROM']);
    expect(member).toEqual(template);
  });
  test('the member texts are the constants the templates were captured into', async () => {
    const sent = await sentBy('flow-constants', flow(true));
    const texts = new Set(sent.map(s => s.text));
    for (const text of [CLIENT_GRANT_SQL.client_for_update, OAUTH_CODE_SQL.insert, OAUTH_CODE_SQL.for_update, OAUTH_CODE_SQL.delete, OAUTH_CODE_SQL.challenge, OAUTH_TOKEN_SQL.insert_grant, OAUTH_REFRESH_SQL.for_update, OAUTH_REFRESH_SQL.delete]) {
      expect(texts.has(text)).toBe(true);
    }
  });
  test('the refresh-token read and delete members send their constants with the hash and client id', async () => {
    const read = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'readOauthRefreshTokenForUpdate', variant: 'member', run: e => e.readOauthRefreshTokenForUpdate('h', 'pin-code') }));
    const del = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'deleteOauthRefreshToken', variant: 'member', run: e => e.deleteOauthRefreshToken('h', 'pin-code') }));
    for (const [capture, text] of [[read, OAUTH_REFRESH_SQL.for_update], [del, OAUTH_REFRESH_SQL.delete]] as const) {
      expect(capture.error).toBeUndefined();
      expect(capture.trace.flatMap(t => (t.kind === 'query' ? [{ text: t.text, params: t.params }] : []))).toEqual([{ text, params: ['h', 'pin-code'] }]);
    }
  });
  test('the restore quarantine member sends the two expiry statements restore.ts sent, tokens first, with no params', async () => {
    const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'expireAllOauthCredentials', variant: 'member', run: e => e.expireAllOauthCredentials() }));
    expect(capture.error).toBeUndefined();
    expect(OAUTH_EXPIRE_ALL_SQL).toEqual({ tokens: 'UPDATE oauth_tokens SET expires_at=0', codes: 'UPDATE oauth_codes SET expires_at=0' });
    expect(capture.trace.flatMap(t => (t.kind === 'query' ? [t.text] : []))).toEqual([OAUTH_EXPIRE_ALL_SQL.tokens, OAUTH_EXPIRE_ALL_SQL.codes]);
  });
  test('the pending-write health member sends the two statements serve-http-admin-api.ts sent, in flight first, with no params', async () => {
    const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'readPendingWriteHealth', variant: 'member', run: e => e.readPendingWriteHealth() }));
    expect(capture.error).toBeUndefined();
    // The texts at 982540fd6e src/commands/serve-http-admin-api.ts:90-96, byte for byte.
    expect(PENDING_WRITE_HEALTH_SQL.pending).toBe(`SELECT count(*)::int AS count,
    COALESCE(floor(extract(epoch FROM now() - min(created_at))), 0)::int AS oldest_age_seconds
    FROM persistence_requests WHERE state IN ('queued', 'deferred', 'running', 'recovering')`);
    expect(PENDING_WRITE_HEALTH_SQL.later_failed).toBe(`SELECT count(DISTINCT r.id)::int AS count FROM mcp_request_log l
    JOIN persistence_requests r ON r.request_id::text = l.params->>'write_request_id'
    WHERE l.status = 'accepted_pending' AND l.created_at > now() - interval '24 hours'
      AND r.state IN ('conflict', 'failed', 'cancelled')`);
    expect(capture.trace.flatMap(t => (t.kind === 'query' ? [t.text] : []))).toEqual([PENDING_WRITE_HEALTH_SQL.pending, PENDING_WRITE_HEALTH_SQL.later_failed]);
  });
  test('the request-log page member sends the list and count serve-http-admin-api.ts sent, filters numbered in order', async () => {
    const queries = async (spec: Parameters<import('../src/core/engine.ts').BrainEngine['readMcpRequestLogPage']>[0]) => {
      const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'readMcpRequestLogPage', variant: 'member', run: e => e.readMcpRequestLogPage(spec) }));
      expect(capture.error).toBeUndefined();
      return capture.trace.flatMap(t => (t.kind === 'query' ? [{ text: t.text, params: t.params }] : []));
    };
    // The texts at 0b8fde313c src/commands/serve-http-admin-api.ts:509-519, byte for byte, with the filters built there.
    const list = (filterSql: string, limit: string, offset: string) => `SELECT id, token_name, COALESCE(agent_name, token_name) as agent_name,
                operation, latency_ms, status, params, error_message, created_at
         FROM mcp_request_log
         WHERE 1=1 ${filterSql}
         ORDER BY created_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`;
    const count = (filterSql: string) => `SELECT count(*)::int as total FROM mcp_request_log
         WHERE 1=1 ${filterSql}`;
    expect(await queries({ limit: 50, offset: 0 })).toEqual([{ text: list('', '$1', '$2'), params: [50, 0] }, { text: count(''), params: [] }]);
    expect(await queries({ tokenName: 'a', operation: null, status: 'error', limit: 50, offset: 100 })).toEqual([
      { text: list('AND token_name = $1 AND status = $2', '$3', '$4'), params: ['a', 'error', 50, 100] },
      { text: count('AND token_name = $1 AND status = $2'), params: ['a', 'error'] },
    ]);
    expect(await queries({ tokenName: 'a', operation: 'search', status: 'ok', limit: 50, offset: 0 })).toEqual([
      { text: list('AND token_name = $1 AND operation = $2 AND status = $3', '$4', '$5'), params: ['a', 'search', 'ok', 50, 0] },
      { text: count('AND token_name = $1 AND operation = $2 AND status = $3'), params: ['a', 'search', 'ok'] },
    ]);
  });
  test('the calibration take reads send the statements serve-http-admin-api.ts sent', async () => {
    // The texts at 0b8fde313c src/commands/serve-http-admin-api.ts:357-361 and 441-448, byte for byte.
    expect(TOP_RESOLVED_TAKES_SQL).toBe(`SELECT t.id::text AS id, p.slug AS page_slug, t.row_num, t.claim, t.weight, t.resolved_quality, t.since_date
           FROM takes t JOIN pages p ON p.id = t.page_id
           WHERE t.holder = $1 AND t.active = true AND t.resolved_at IS NOT NULL
           ORDER BY t.weight DESC, t.since_date DESC, t.id
           LIMIT 25`);
    expect(ABANDONED_TAKES_SQL).toBe(`SELECT t.id, p.slug AS page_slug, t.claim, t.weight, t.since_date
             FROM takes t JOIN pages p ON p.id = t.page_id
             WHERE t.active = true AND t.resolved_at IS NULL AND t.superseded_by IS NULL
               AND t.weight >= 0.7
               AND (t.since_date || CASE WHEN length(t.since_date) = 7 THEN '-01' ELSE '' END)::date
                   < (now() - INTERVAL '12 months')
             ORDER BY t.since_date ASC, t.id
             LIMIT 5`);
    const top = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'listTopResolvedTakesForHolder', variant: 'member', run: e => e.listTopResolvedTakesForHolder('alice-example') }));
    const abandoned = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'listAbandonedTakes', variant: 'member', run: e => e.listAbandonedTakes() }));
    const expected: Array<[typeof top, string, unknown[]]> = [[top, TOP_RESOLVED_TAKES_SQL, ['alice-example']], [abandoned, ABANDONED_TAKES_SQL, []]];
    for (const [capture, text, params] of expected) {
      expect(capture.error).toBeUndefined();
      expect(capture.trace.flatMap(t => (t.kind === 'query' ? [{ text: t.text, params: t.params }] : []))).toEqual([{ text, params }]);
    }
  });
  test('issueOauthTokens runs on the transaction handle, never on the pool', async () => {
    // The client row is locked by the grant's transaction: a token INSERT on another connection waits on its foreign key.
    const used: string[] = [];
    const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'issue', variant: 'handle', rows: [[/FROM oauth_clients WHERE client_id = \$1/, [CLIENT]]],
      run: async pool => {
        const names = ['readOauthClientForUpdate', 'issueOauthTokens'];
        const originals = Object.fromEntries(names.map(name => [name, (pool as any)[name].bind(pool)]));
        const tx = Object.create(pool);
        for (const name of names) {
          (pool as any)[name] = (...args: unknown[]) => { used.push(`pool.${name}`); return originals[name](...args); };
          tx[name] = (...args: unknown[]) => { used.push(`tx.${name}`); return originals[name](...args); };
        }
        const g = new OAuthGrants({ sql: sqlQueryForEngine(pool), engine: pool, transaction: fn => fn(sqlQueryForEngine(tx), tx) as never, tokenTtl: 3600, refreshTtl: 86400, now: () => NOW });
        await g.clientCredentials('pin-code', 'secret');
      } }));
    expect(capture.error).toBeUndefined();
    expect(used).toEqual(['tx.readOauthClientForUpdate', 'tx.issueOauthTokens']);
  });
});

describe('the typed job reads of the refusal-swallow fixes send the statement their callers sent, with the same parameters', () => {
  // Copied verbatim from the callers at b7b18e5ab3 (src/core/remediation/run.ts manualOnlySkips, src/commands/autopilot-fanout.ts
  // readRecentSourceFailures: the base text, then ` AND data->>'source_id' = $2` for one source, then ` GROUP BY ...`).
  const UNFINISHED = `SELECT id, name, status FROM minion_jobs
          WHERE name = ANY($1::text[]) AND status NOT IN ('completed', 'failed', 'dead', 'cancelled')
          ORDER BY id`;
  const FAILURES = `SELECT data->>'source_id' AS source_id,
              count(*)::int AS fail_count,
              max(finished_at) AS last_failed_at
         FROM minion_jobs
        WHERE name = 'autopilot-cycle'
          AND status IN ('dead','failed')
          AND (result->>'job_outcome' IS NULL OR result->>'job_outcome' <> 'phase_failed')
          AND data->>'source_id' IS NOT NULL
          AND finished_at IS NOT NULL
          AND finished_at > $1 GROUP BY data->>'source_id'`;
  const FAILURES_ONE_SOURCE = `SELECT data->>'source_id' AS source_id,
              count(*)::int AS fail_count,
              max(finished_at) AS last_failed_at
         FROM minion_jobs
        WHERE name = 'autopilot-cycle'
          AND status IN ('dead','failed')
          AND (result->>'job_outcome' IS NULL OR result->>'job_outcome' <> 'phase_failed')
          AND data->>'source_id' IS NOT NULL
          AND finished_at IS NOT NULL
          AND finished_at > $1 AND data->>'source_id' = $2 GROUP BY data->>'source_id'`;
  const sent = async (run: (e: any) => Promise<unknown>) => {
    const capture = await withPinnedSqlEnvironment(undefined, () => runCase({ method: 'pin', variant: 'default', run }));
    expect(capture.error).toBeUndefined();
    return capture.trace.filter(s => s.kind === 'query').map(s => ({ text: s.text, params: s.params }));
  };

  test('listUnfinishedJobsByName: the old text (one read, ordered by id) and the names as one array parameter', async () => {
    expect(await sent(e => e.listUnfinishedJobsByName(['unify-types', 'extract-takes-from-pages'])))
      .toEqual([{ text: UNFINISHED, params: [['unify-types', 'extract-takes-from-pages']] }]);
  });
});
