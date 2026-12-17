/**
 * #7168: the `rank_entities` aggregate, one statement for both engines.
 *
 * Counting (the definition the op documents): an edge is a distinct
 * (from page, to page, link_type) triple over `links` rows whose both
 * endpoints are live (`deleted_at IS NULL`, get_health's liveness rule,
 * #6940) and inside the scope. Provenance duplicates (one triple written by
 * several `link_source` / `origin_page_id` rows) count once; self-links never
 * count; non-ranking link types (link-ranking-policy.ts) never count; mention
 * rows (`link_source = 'mentions'`) count only with `includeMentions`, the
 * backlink-count convention. `inbound` and `outbound` count edges, and
 * `neighbors` counts the distinct pages on the other end in either direction.
 *
 * Folding: a retired page (entities/resolve.ts `retiredPageSql`) whose
 * `superseded_by` (else `merged_into`) chain reaches a live, non-retired page
 * in the same source within MAX_RETIREMENT_HOPS hops hands its edges to that
 * page before counting: edges are deduplicated after folding and an edge that
 * folds into a self-link is dropped. Every page on the chain and the target
 * must pass the same endpoint predicate, so a hidden target or hop never
 * folds: the retired page keeps its own row (it is visible itself, and its
 * redirect field is its own content), and a hidden retired page contributes
 * nothing at all. The chain walks only retired pages and stops at the hop
 * cap, so a cycle terminates.
 *
 * Count once (duplicate people PR 2): a page that gbrain dedupe confirm linked into an identity group
 * (entity_identities.established_by 'dedupe:confirm', or 'dedupe:auto' for companies the sync linked) hands its edges, after the retirement fold, to its group's
 * canonical page when both are readable, so a person kept as one page per source ranks once. Hand-made groups
 * (entity_identity_link) do not fold. A caller who cannot read the canonical page sees the member unfolded.
 *
 * Visibility: with `remote` set, every endpoint, chain hop and fold target
 * must be in `sourceIds`, live, unquarantined, in an unarchived source and
 * (with `excludePrivate`) not private; a row's origin page, when set, must
 * pass the same predicate (the backlink-count origin rule in
 * search/read-enrichment.ts). Without `remote` (trusted local CLI) pages need
 * only be live and in scope. Every value binds as a parameter; only
 * code-constant aliases and predicates are spliced.
 *
 * Cost: the readable-page predicate runs once per page (the `readable` CTE),
 * never per link row. Because `readable` is a materialized CTE of unique
 * non-null `pages.id` values and Postgres 16 has no column statistics on CTE
 * outputs, bare `JOIN readable` inflated row estimates into multi-million-row
 * cross-product plans that triggered LLVM JIT compilation, while both
 * `IN (SELECT id FROM readable)` semi-joins and plain `JOIN`/`LEFT JOIN`
 * against `readable`, `fold`, `retired`, or `ident` can collapse into
 * quadratic `Nested Loop` rescans whenever a filtered side estimates ~1 row
 * (scoped remote queries, unanalyzed sources, or rare/unanalyzed `link_type` /
 * `entity_identities` rows). `retired` scans `pages` directly; `chain` and
 * `fold` resolve each hop and target through a two-stage `JOIN LATERAL` whose
 * inner `LIMIT 1` subquery predicates only on the unique `(source_id, slug)` key
 * before applying visibility and retirement filters, so stale or missing
 * `pages` statistics cannot invert join order into quadratic `Nested Loop`
 * rescans of `chain`. `ident` short-circuits on `EXISTS (SELECT 1 FROM
 * readable)`, fences `entity_identities` against `readable`, and resolves
 * canonical targets via a single `MAX(...) OVER (PARTITION BY entity_id)` window
 * pass (no self-join). `links_from`, `links_both`, remote `links_ok`,
 * `folded_from`, `folded`, `edges_from`, and `edges` stage every CTE join as a
 * `FULL JOIN` behind an `OFFSET 0` fence—against `(SELECT DISTINCT id FROM
 * readable)` for bounded PG 16 row estimates—restricting those stages to
 * symmetric, spill-capable `Hash Full Join` or `Merge Full Join` because
 * PostgreSQL has no `Nested Loop Full Join`. `links_from` also short-circuits
 * via an `EXISTS (SELECT 1 FROM readable)` InitPlan when no pages are readable.
 * Both the ranking statement and remote coverage check run with Postgres JIT
 * disabled.
 */
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { entityTypePredicateSql, type EntityTypeFilter } from '../schema-pack/entity-types.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { rankingLinkSql } from '../link-ranking-policy.ts';
import { MAX_RETIREMENT_HOPS, retiredPageSql } from '../entities/resolve.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { staleForExtractionSql } from './pages.ts';
import { ALIAS_DERIVATION_VERSION, MENTION_EXTRACTOR_VERSION } from '../mentions/versions.ts';

export type RankDirection = 'in' | 'out' | 'both';

export interface RankEntitiesStatementOpts {
  direction: RankDirection;
  /** The ranked page's type must match; an empty filter matches nothing. */
  types: EntityTypeFilter;
  /** Both endpoints of every counted edge; undefined is brain-wide (trusted local only). */
  sourceIds?: string[];
  linkType?: string;
  includeMentions: boolean;
  limit: number;
  /** Folded slugs returned per row; folded_total counts them all. */
  foldedCap: number;
  /** Untrusted caller: authorize endpoints, chain hops, fold targets and link origins. */
  remote?: { excludePrivate: boolean };
}

export interface RankEntityRow {
  slug: string;
  title: string | null;
  type: string | null;
  source_id: string;
  inbound: number;
  outbound: number;
  neighbors: number;
  folded_total: number;
  folded: unknown;
}

const RANK_KEYS = { in: 'd.inbound', out: 'd.outbound', both: '(d.inbound + d.outbound)' } as const;
const PAGE_ALIASES = { vp: 'vp', rp: 'rp', nx: 'nx', t: 't' } as const;
type PageAlias = keyof typeof PAGE_ALIASES;

/** The redirect field of `rp` or `nx` as a slug: [[people/x|X]], people/x.md and /people/x read people/x (resolve.ts redirectSlug). */
const REDIRECT_TARGET_SQL = {
  rp: "regexp_replace(regexp_replace(btrim(split_part(regexp_replace(regexp_replace("
    + "COALESCE(NULLIF(btrim(rp.frontmatter->>'superseded_by'), ''), NULLIF(btrim(rp.frontmatter->>'merged_into'), ''), ''),"
    + " '^\\[\\[', ''), '\\]\\]$', ''), '|', 1)), '\\.md$', '', 'i'), '^/+', '')",
  nx: "regexp_replace(regexp_replace(btrim(split_part(regexp_replace(regexp_replace("
    + "COALESCE(NULLIF(btrim(nx.frontmatter->>'superseded_by'), ''), NULLIF(btrim(nx.frontmatter->>'merged_into'), ''), ''),"
    + " '^\\[\\[', ''), '\\]\\]$', ''), '|', 1)), '\\.md$', '', 'i'), '^/+', '')",
} as const;

const FOLD_REASON_SQL = "CASE WHEN btrim(COALESCE(rp.frontmatter->>'superseded_by', '')) <> '' THEN 'superseded_by' ELSE 'merged_into' END";

/** Per-page visibility predicate (liveness, rederive-hide, quarantine, privacy) for a page already known to be in a readable source. */
function pageVisibilitySql(alias: PageAlias, opts: Pick<RankEntitiesStatementOpts, 'remote'>): SqlFragment {
  const col = trustedSql(PAGE_ALIASES[alias]);
  const live = sqlFragment`${col}.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', alias))}`;
  if (!opts.remote) return live;
  const privacy = opts.remote.excludePrivate ? trustedSql(` AND ${privatePagesFilterForCaller(alias)}`) : sqlFragment``;
  return sqlFragment`${live} AND ${trustedSql(quarantineFilterFragment(alias))}${privacy}`;
}

/** Full readable-page predicate (visibility + source scope + unarchived source when remote) on `alias`. */
function readablePageSql(opts: Pick<RankEntitiesStatementOpts, 'sourceIds' | 'remote'>, alias: 'vp' | 'rp' = 'vp'): SqlFragment {
  const col = trustedSql(PAGE_ALIASES[alias]);
  const scope = opts.sourceIds ? sqlFragment` AND ${col}.source_id = ANY(${opts.sourceIds}::text[])` : sqlFragment``;
  const vis = sqlFragment`${pageVisibilitySql(alias, opts)}${scope}`;
  if (!opts.remote) return vis;
  return sqlFragment`${vis}
      AND EXISTS (SELECT 1 FROM sources rank_source WHERE rank_source.id = ${col}.source_id AND NOT rank_source.archived)`;
}

/**
 * A remote caller's coverage for one source, over the pages it may read (the
 * same readable predicate as the ranking): does any readable page still owe
 * link extraction, and (with mentionTypes) a mention pass? Pages the caller
 * cannot read never move the state.
 */
export function rankCoverageStatement(opts: { sourceId: string; excludePrivate: boolean; versionTs: string; mentionTypes?: string[] }): { text: string; params: unknown[] } {
  const readable = readablePageSql({ sourceIds: [opts.sourceId], remote: { excludePrivate: opts.excludePrivate } });
  const mentionDue = opts.mentionTypes
    ? sqlFragment`EXISTS (SELECT 1 FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.id IN (SELECT id FROM readable) AND (s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision
          OR s.mention_version IS DISTINCT FROM ${MENTION_EXTRACTOR_VERSION}
          OR (p.type = ANY(${opts.mentionTypes}::text[]) AND (s.alias_revision IS DISTINCT FROM p.knowledge_revision OR s.alias_version IS DISTINCT FROM ${ALIAS_DERIVATION_VERSION}))))`
    : sqlFragment`false`;
  return renderFragment(sqlFragment`
    WITH readable AS MATERIALIZED (SELECT vp.id FROM pages vp WHERE ${readable})
    SELECT EXISTS (SELECT 1 FROM pages WHERE id IN (SELECT id FROM readable) AND ${staleForExtractionSql(opts.versionTs)}) AS link_behind,
           ${mentionDue} AS mention_due`);
}

export function rankEntitiesStatement(opts: RankEntitiesStatementOpts): { text: string; params: unknown[] } {
  const mentions = opts.includeMentions ? sqlFragment`` : sqlFragment` AND l.link_source IS DISTINCT FROM 'mentions'`;
  const linkType = opts.linkType !== undefined ? sqlFragment` AND l.link_type = ${opts.linkType}` : sqlFragment``;
  const linksOkCte = opts.remote
    ? sqlFragment`links_ok AS (
      SELECT s.from_page_id, s.to_page_id, s.link_type
        FROM (
          SELECT l.from_page_id, l.to_page_id, l.link_type, l.origin_page_id, og.id AS og_id
            FROM links_both l
            FULL JOIN (SELECT DISTINCT id FROM readable) og ON og.id = l.origin_page_id
           OFFSET 0
        ) s
       WHERE s.from_page_id IS NOT NULL
         AND (s.origin_page_id IS NULL OR s.og_id IS NOT NULL)
    )`
    : sqlFragment`links_ok AS (
      SELECT l.from_page_id, l.to_page_id, l.link_type
        FROM links_both l
       WHERE NOT EXISTS (SELECT 1 FROM pages og WHERE og.id = l.origin_page_id AND NOT ${trustedSql(rederiveHiddenSql('pages', 'og'))})
    )`;
  const key = trustedSql(RANK_KEYS[opts.direction]);
  return renderFragment(sqlFragment`
    WITH RECURSIVE readable AS MATERIALIZED (
      SELECT vp.id FROM pages vp WHERE ${readablePageSql(opts)}
    ),
    retired AS MATERIALIZED (
      SELECT rp.id, rp.source_id, ${trustedSql(REDIRECT_TARGET_SQL.rp)} AS target_slug
        FROM pages rp
       WHERE ${readablePageSql(opts, 'rp')}
         AND ${trustedSql(retiredPageSql('rp'))}
    ),
    chain AS (
      SELECT r.id AS start_id, r.source_id, r.target_slug, 1 AS hop FROM retired r WHERE r.target_slug <> ''
      UNION ALL
      SELECT c.start_id, c.source_id, nx.target_slug, c.hop + 1
        FROM chain c
        JOIN LATERAL (
          SELECT nx.source_id, nx.slug, ${trustedSql(REDIRECT_TARGET_SQL.nx)} AS target_slug
            FROM (
              SELECT p.id, p.source_id, p.slug, p.type, p.deleted_at, p.frontmatter, p.page_readers, p.folder_rule_ids
                FROM pages p
               WHERE p.source_id = c.source_id AND p.slug = c.target_slug
               LIMIT 1
            ) nx
           WHERE ${pageVisibilitySql('nx', opts)}
             AND ${trustedSql(retiredPageSql('nx'))}
             AND ${trustedSql(REDIRECT_TARGET_SQL.nx)} <> ''
        ) nx ON nx.source_id = c.source_id AND nx.slug = c.target_slug
       WHERE c.hop < ${MAX_RETIREMENT_HOPS}::int
    ),
    fold AS MATERIALIZED (
      SELECT DISTINCT ON (c.start_id) c.start_id AS retired_id, t.id AS target_id
        FROM chain c
        JOIN LATERAL (
          SELECT t.id, t.source_id, t.slug
            FROM (
              SELECT p.id, p.source_id, p.slug, p.type, p.deleted_at, p.frontmatter, p.page_readers, p.folder_rule_ids
                FROM pages p
               WHERE p.source_id = c.source_id AND p.slug = c.target_slug
               LIMIT 1
            ) t
           WHERE t.id <> c.start_id
             AND ${pageVisibilitySql('t', opts)}
             AND NOT ${trustedSql(retiredPageSql('t'))}
        ) t ON t.source_id = c.source_id AND t.slug = c.target_slug
       ORDER BY c.start_id, c.hop
    ),
    ident AS MATERIALIZED (
      SELECT w.page_id AS member_id, w.target_id
        FROM (
          SELECT s.page_id, s.established_by,
                 max(CASE WHEN s.canonical THEN s.page_id END) OVER (PARTITION BY s.entity_id) AS target_id
            FROM (
              SELECT ei.entity_id, ei.page_id, ei.established_by, ei.canonical, ev.id AS ev_id
                FROM (
                  SELECT ei.entity_id, ei.page_id, ei.established_by, ei.canonical
                    FROM entity_identities ei
                   WHERE EXISTS (SELECT 1 FROM readable)
                     AND (ei.canonical OR ei.established_by IN ('dedupe:confirm', 'dedupe:auto'))
                   OFFSET 0
                ) ei
                FULL JOIN (SELECT DISTINCT id FROM readable) ev ON ev.id = ei.page_id
               OFFSET 0
            ) s
           WHERE s.page_id IS NOT NULL AND s.ev_id IS NOT NULL
        ) w
       WHERE w.established_by IN ('dedupe:confirm', 'dedupe:auto')
         AND w.target_id IS NOT NULL
         AND w.page_id <> w.target_id
    ),
    links_from AS (
      SELECT s.from_page_id, s.to_page_id, s.link_type, s.origin_page_id
        FROM (
          SELECT l.from_page_id, l.to_page_id, l.link_type, l.origin_page_id, a.id AS a_id
            FROM (
              SELECT l.from_page_id, l.to_page_id, l.link_type, l.origin_page_id
                FROM links l
               WHERE EXISTS (SELECT 1 FROM readable)
                 AND l.from_page_id <> l.to_page_id
                 AND ${trustedSql(rankingLinkSql('l'))}${mentions}${linkType}
               OFFSET 0
            ) l
            FULL JOIN (SELECT DISTINCT id FROM readable) a ON a.id = l.from_page_id
           OFFSET 0
        ) s
       WHERE s.from_page_id IS NOT NULL AND s.a_id IS NOT NULL
    ),
    links_both AS (
      SELECT s.from_page_id, s.to_page_id, s.link_type, s.origin_page_id
        FROM (
          SELECT l.from_page_id, l.to_page_id, l.link_type, l.origin_page_id, b.id AS b_id
            FROM links_from l
            FULL JOIN (SELECT DISTINCT id FROM readable) b ON b.id = l.to_page_id
           OFFSET 0
        ) s
       WHERE s.from_page_id IS NOT NULL AND s.b_id IS NOT NULL
    ),
    ${linksOkCte},
    folded_from AS (
      SELECT COALESCE(s.target_id, s.from_page_id) AS src, s.to_page_id, s.link_type
        FROM (
          SELECT l.from_page_id, l.to_page_id, l.link_type, ff.target_id
            FROM links_ok l
            FULL JOIN fold ff ON ff.retired_id = l.from_page_id
           OFFSET 0
        ) s
       WHERE s.from_page_id IS NOT NULL
    ),
    folded AS (
      SELECT s.src, COALESCE(s.target_id, s.to_page_id) AS dst, s.link_type
        FROM (
          SELECT l.src, l.to_page_id, l.link_type, ft.target_id
            FROM folded_from l
            FULL JOIN fold ft ON ft.retired_id = l.to_page_id
           OFFSET 0
        ) s
       WHERE s.src IS NOT NULL
    ),
    edges_from AS (
      SELECT COALESCE(s.target_id, s.src) AS src, s.dst, s.link_type
        FROM (
          SELECT f.src, f.dst, f.link_type, is_.target_id
            FROM folded f
            FULL JOIN ident is_ ON is_.member_id = f.src
           OFFSET 0
        ) s
       WHERE s.src IS NOT NULL
    ),
    edges AS MATERIALIZED (
      SELECT DISTINCT s.src, COALESCE(s.target_id, s.dst) AS dst, s.link_type
        FROM (
          SELECT f.src, f.dst, f.link_type, id_.target_id
            FROM edges_from f
            FULL JOIN ident id_ ON id_.member_id = f.dst
           OFFSET 0
        ) s
       WHERE s.src IS NOT NULL
    ),
    ends AS (
      SELECT e.dst AS node, e.src AS other, 1 AS inb, 0 AS outb FROM edges e WHERE e.src <> e.dst
      UNION ALL
      SELECT e.src AS node, e.dst AS other, 0 AS inb, 1 AS outb FROM edges e WHERE e.src <> e.dst
    ),
    d AS (
      SELECT x.node, sum(x.inb)::int AS inbound, sum(x.outb)::int AS outbound, count(DISTINCT x.other)::int AS neighbors
        FROM ends x
        JOIN pages p ON p.id = x.node
       WHERE ${entityTypePredicateSql('p', opts.types)}
       GROUP BY x.node
    )
    SELECT p.slug, p.title, p.type, p.source_id, d.inbound, d.outbound, d.neighbors,
           (SELECT count(*)::int FROM fold f WHERE f.target_id = p.id) AS folded_total,
           (SELECT jsonb_agg(jsonb_build_object('slug', fx.slug, 'reason', fx.reason) ORDER BY fx.slug COLLATE "C")
              FROM (SELECT rp.slug, ${trustedSql(FOLD_REASON_SQL)} AS reason
                      FROM fold f JOIN pages rp ON rp.id = f.retired_id
                     WHERE f.target_id = p.id
                     ORDER BY rp.slug COLLATE "C"
                     LIMIT ${opts.foldedCap}::int) fx) AS folded
      FROM d
      JOIN pages p ON p.id = d.node
     WHERE ${key} > 0
     ORDER BY ${key} DESC, p.slug COLLATE "C", p.source_id COLLATE "C"
     LIMIT ${opts.limit}::int
  `);
}
