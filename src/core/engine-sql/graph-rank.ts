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
 * Cost: the readable-page predicate, retirement check, redirect target, fold
 * reason, and entity-type predicate run once per page in the materialized
 * `readable` CTE—never per link row and never rescanned on `pages` in
 * `retired`, `chain`, `fold`, `d`, or the final `SELECT`. Because Postgres 16
 * has no column statistics on CTE outputs, bare `JOIN readable` inflated row
 * estimates into multi-million-row cross-product plans that triggered LLVM JIT
 * compilation, while both `IN (SELECT id FROM readable)` semi-joins and plain
 * `JOIN`/`LEFT JOIN` against `readable`, `retired`, `chain`, `fold`, `ident`,
 * or `edges` can collapse into quadratic `Nested Loop` rescans whenever a
 * filtered or unanalyzed side estimates ~1 row. Every CTE join (`hop2`..`hop5`,
 * `fold`, `ident`, `links_from`, `links_both`, remote `links_ok`, `folded_from`,
 * `folded`, `edges_from`, `edges`, `d`, and the final `fold_summary` join) is
 * staged as a `FULL JOIN` behind an `OFFSET 0` fence against a `DISTINCT` /
 * `DISTINCT ON` key projection—bounding PG 16 row estimates and restricting
 * every stage to symmetric, spill-capable `Hash Full Join` or `Merge Full Join`
 * because PostgreSQL has no `Nested Loop Full Join`. InitPlan `EXISTS` guards
 * short-circuit `links_from`, `ident`, `fold`, `d`, and `fold_summary` when
 * their driving CTE is empty. Both the ranking statement and remote coverage
 * check run with Postgres JIT disabled.
 */
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { entityTypePredicateSql, type EntityTypeFilter } from '../schema-pack/entity-types.ts';
import { everyLinkFilterForCaller, everyLinkSourceForCaller, privatePagesFilterForCaller } from '../search/private-visibility.ts';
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
const FINAL_RANK_KEYS = { in: 's.inbound', out: 's.outbound', both: '(s.inbound + s.outbound)' } as const;
const _ASSERT_FIVE_RETIREMENT_HOPS: 5 = MAX_RETIREMENT_HOPS;
void _ASSERT_FIVE_RETIREMENT_HOPS;

/** The redirect field of `vp` as a slug: [[people/x|X]], people/x.md and /people/x read people/x (resolve.ts redirectSlug). */
const REDIRECT_TARGET_SQL = "regexp_replace(regexp_replace(btrim(split_part(regexp_replace(regexp_replace("
  + "COALESCE(NULLIF(btrim(vp.frontmatter->>'superseded_by'), ''), NULLIF(btrim(vp.frontmatter->>'merged_into'), ''), ''),"
  + " '^\\[\\[', ''), '\\]\\]$', ''), '|', 1)), '\\.md$', '', 'i'), '^/+', '')";

const FOLD_REASON_SQL = "CASE WHEN btrim(COALESCE(vp.frontmatter->>'superseded_by', '')) <> '' THEN 'superseded_by' ELSE 'merged_into' END";

/** Full readable-page predicate (visibility + source scope + unarchived source when remote) on `vp`. */
function readablePageSql(opts: Pick<RankEntitiesStatementOpts, 'sourceIds' | 'remote'>): SqlFragment {
  const scope = opts.sourceIds ? sqlFragment` AND vp.source_id = ANY(${opts.sourceIds}::text[])` : sqlFragment``;
  const live = sqlFragment`vp.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'vp'))}${scope}`;
  if (!opts.remote) return live;
  const privacy = opts.remote.excludePrivate ? trustedSql(` AND ${privatePagesFilterForCaller('vp')}`) : sqlFragment``;
  return sqlFragment`${live} AND ${trustedSql(quarantineFilterFragment('vp'))}${privacy}
      AND EXISTS (SELECT 1 FROM sources rank_source WHERE rank_source.id = vp.source_id AND NOT rank_source.archived)`;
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
  const linkSource = opts.remote?.excludePrivate ? everyLinkSourceForCaller() : 'links';
  const linkOpen = opts.remote?.excludePrivate ? everyLinkFilterForCaller('l') : 'TRUE';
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
  const finalKey = trustedSql(FINAL_RANK_KEYS[opts.direction]);
  return renderFragment(sqlFragment`
    WITH readable AS MATERIALIZED (
      SELECT vp.id, vp.source_id, vp.slug, vp.title, vp.type,
             (${trustedSql(retiredPageSql('vp'))}) AS is_retired,
             CASE WHEN COALESCE(vp.frontmatter, '{}'::jsonb) ?| ARRAY['superseded_by', 'merged_into']
                  THEN ${trustedSql(REDIRECT_TARGET_SQL)} ELSE '' END AS target_slug,
             CASE WHEN COALESCE(vp.frontmatter, '{}'::jsonb) ?| ARRAY['superseded_by', 'merged_into']
                  THEN ${trustedSql(FOLD_REASON_SQL)} ELSE '' END AS fold_reason,
             (${entityTypePredicateSql('vp', opts.types)}) AS matches_type
        FROM pages vp
       WHERE ${readablePageSql(opts)}
    ),
    retired AS MATERIALIZED (
      SELECT r.id, r.source_id, r.slug, r.target_slug, r.fold_reason
        FROM readable r
       WHERE r.is_retired AND r.target_slug <> ''
    ),
    retired_lookup AS (
      SELECT DISTINCT ON (r.source_id, r.slug) r.source_id, r.slug, r.target_slug
        FROM retired r
       ORDER BY r.source_id, r.slug
    ),
    hop1 AS (
      SELECT r.id AS start_id, r.source_id, r.slug AS retired_slug, r.fold_reason, r.target_slug, 1 AS hop
        FROM retired r
    ),
    hop2 AS (
      SELECT s.start_id, s.source_id, s.retired_slug, s.fold_reason, s.target_slug, 2 AS hop
        FROM (
          SELECT h.start_id, h.source_id, h.retired_slug, h.fold_reason, r.target_slug
            FROM hop1 h
            FULL JOIN retired_lookup r ON r.source_id = h.source_id AND r.slug = h.target_slug
           OFFSET 0
        ) s
       WHERE s.start_id IS NOT NULL AND s.target_slug IS NOT NULL
    ),
    hop3 AS (
      SELECT s.start_id, s.source_id, s.retired_slug, s.fold_reason, s.target_slug, 3 AS hop
        FROM (
          SELECT h.start_id, h.source_id, h.retired_slug, h.fold_reason, r.target_slug
            FROM hop2 h
            FULL JOIN retired_lookup r ON r.source_id = h.source_id AND r.slug = h.target_slug
           OFFSET 0
        ) s
       WHERE s.start_id IS NOT NULL AND s.target_slug IS NOT NULL
    ),
    hop4 AS (
      SELECT s.start_id, s.source_id, s.retired_slug, s.fold_reason, s.target_slug, 4 AS hop
        FROM (
          SELECT h.start_id, h.source_id, h.retired_slug, h.fold_reason, r.target_slug
            FROM hop3 h
            FULL JOIN retired_lookup r ON r.source_id = h.source_id AND r.slug = h.target_slug
           OFFSET 0
        ) s
       WHERE s.start_id IS NOT NULL AND s.target_slug IS NOT NULL
    ),
    hop5 AS (
      SELECT s.start_id, s.source_id, s.retired_slug, s.fold_reason, s.target_slug, 5 AS hop
        FROM (
          SELECT h.start_id, h.source_id, h.retired_slug, h.fold_reason, r.target_slug
            FROM hop4 h
            FULL JOIN retired_lookup r ON r.source_id = h.source_id AND r.slug = h.target_slug
           OFFSET 0
        ) s
       WHERE s.start_id IS NOT NULL AND s.target_slug IS NOT NULL
    ),
    chain AS (
      SELECT start_id, source_id, retired_slug, fold_reason, target_slug, hop FROM hop1
      UNION ALL
      SELECT start_id, source_id, retired_slug, fold_reason, target_slug, hop FROM hop2
      UNION ALL
      SELECT start_id, source_id, retired_slug, fold_reason, target_slug, hop FROM hop3
      UNION ALL
      SELECT start_id, source_id, retired_slug, fold_reason, target_slug, hop FROM hop4
      UNION ALL
      SELECT start_id, source_id, retired_slug, fold_reason, target_slug, hop FROM hop5
    ),
    fold AS MATERIALIZED (
      SELECT DISTINCT ON (s.start_id) s.start_id AS retired_id, s.target_id, s.retired_slug, s.fold_reason
        FROM (
          SELECT c.start_id, c.retired_slug, c.fold_reason, c.hop, t.id AS target_id
            FROM chain c
            FULL JOIN (
              SELECT DISTINCT ON (r.source_id, r.slug) r.id, r.source_id, r.slug
                FROM readable r
               WHERE EXISTS (SELECT 1 FROM retired)
                 AND NOT r.is_retired
               ORDER BY r.source_id, r.slug
            ) t ON t.source_id = c.source_id AND t.slug = c.target_slug
           OFFSET 0
        ) s
       WHERE s.start_id IS NOT NULL AND s.target_id IS NOT NULL AND s.target_id <> s.start_id
       ORDER BY s.start_id, s.hop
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
                FROM ${trustedSql(linkSource)} l
               WHERE EXISTS (SELECT 1 FROM readable)
                 AND l.from_page_id <> l.to_page_id
                 AND ${trustedSql(rankingLinkSql('l'))}${mentions}${linkType}
                 AND ${trustedSql(linkOpen)}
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
      SELECT s.node,
             sum(s.inb)::int AS inbound, sum(s.outb)::int AS outbound, count(DISTINCT s.other)::int AS neighbors
        FROM (
          SELECT x.node, x.other, x.inb, x.outb, p.id AS p_id
            FROM ends x
            FULL JOIN (
              SELECT DISTINCT r.id
                FROM readable r
               WHERE EXISTS (SELECT 1 FROM edges)
                 AND r.matches_type
            ) p ON p.id = x.node
           OFFSET 0
        ) s
       WHERE s.node IS NOT NULL AND s.p_id IS NOT NULL
       GROUP BY s.node
    ),
    top_d AS MATERIALIZED (
      SELECT s.node, s.slug, s.title, s.type, s.source_id, s.inbound, s.outbound, s.neighbors
        FROM (
          SELECT d.node, p.slug, p.title, p.type, p.source_id, d.inbound, d.outbound, d.neighbors, p.id AS p_id
            FROM (
              SELECT d.node, d.inbound, d.outbound, d.neighbors
                FROM d
               WHERE ${key} > 0
               OFFSET 0
            ) d
            FULL JOIN (
              SELECT DISTINCT ON (r.id) r.id, r.slug, r.title, r.type, r.source_id
                FROM readable r
               WHERE EXISTS (SELECT 1 FROM edges)
                 AND r.matches_type
               ORDER BY r.id
            ) p ON p.id = d.node
           OFFSET 0
        ) s
       WHERE s.node IS NOT NULL AND s.p_id IS NOT NULL
       ORDER BY ${finalKey} DESC, s.slug COLLATE "C", s.source_id COLLATE "C"
       LIMIT ${opts.limit}::int
    ),
    fold_summary AS (
      SELECT f.target_id,
             count(*)::int AS folded_total,
             jsonb_agg(jsonb_build_object('slug', f.retired_slug, 'reason', f.fold_reason) ORDER BY f.retired_slug COLLATE "C")
               FILTER (WHERE f.rn <= ${opts.foldedCap}::int) AS folded
        FROM (
          SELECT s.target_id, s.retired_slug, s.fold_reason,
                 row_number() OVER (PARTITION BY s.target_id ORDER BY s.retired_slug COLLATE "C") AS rn
            FROM (
              SELECT fl.target_id, fl.retired_slug, fl.fold_reason, td.node AS td_node
                FROM (
                  SELECT fl.target_id, fl.retired_slug, fl.fold_reason
                    FROM fold fl
                   WHERE EXISTS (SELECT 1 FROM top_d)
                   OFFSET 0
                ) fl
                FULL JOIN (SELECT DISTINCT node FROM top_d) td ON td.node = fl.target_id
               OFFSET 0
            ) s
           WHERE s.target_id IS NOT NULL AND s.td_node IS NOT NULL
        ) f
       GROUP BY f.target_id
    )
    SELECT s.slug, s.title, s.type, s.source_id, s.inbound, s.outbound, s.neighbors,
           COALESCE(s.folded_total, 0)::int AS folded_total,
           s.folded
      FROM (
        SELECT td.node, td.slug, td.title, td.type, td.source_id, td.inbound, td.outbound, td.neighbors,
               fs.folded_total, fs.folded
          FROM top_d td
          FULL JOIN fold_summary fs ON fs.target_id = td.node
         OFFSET 0
      ) s
     WHERE s.node IS NOT NULL
     ORDER BY ${finalKey} DESC, s.slug COLLATE "C", s.source_id COLLATE "C"
  `);
}
