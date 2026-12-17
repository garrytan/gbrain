/**
 * #11743: rank_entities authorizes links against the materialized `readable` CTE
 * via staged FULL JOIN + OFFSET 0 fences (eliminating both Postgres 16 CTE
 * cross-product row-estimate blowup and quadratic Nested Loop / HashAggregate
 * rescans) and disables Postgres JIT compilation (`jitOff: true`) while
 * preserving exact ranking and ACL parity across PGLite and PostgreSQL 16.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { RANK_ENTITIES_STATEMENT_MS } from '../src/core/ops/graph-rank.ts';
import {
  rankEntitiesStatement,
  type RankDirection,
  type RankEntitiesStatementOpts,
  type RankEntityRow,
} from '../src/core/engine-sql/graph-rank.ts';
import { renderFragment, sqlFragment, trustedSql } from '../src/core/engine-sql/fragment.ts';
import { entityTypePredicateSql } from '../src/core/schema-pack/entity-types.ts';
import { privatePagesFilterForCaller, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { quarantineFilterFragment } from '../src/core/quarantine.ts';
import { rankingLinkSql } from '../src/core/link-ranking-policy.ts';
import { MAX_RETIREMENT_HOPS, retiredPageSql } from '../src/core/entities/resolve.ts';
import { rederiveHiddenSql } from '../src/core/eligibility/sql.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const rankEntitiesOp = operations.find(o => o.name === 'rank_entities')!;

const RANK_KEYS = { in: 'd.inbound', out: 'd.outbound', both: '(d.inbound + d.outbound)' } as const;
const REDIRECT_TARGET_SQL = "regexp_replace(regexp_replace(btrim(split_part(regexp_replace(regexp_replace("
  + "COALESCE(NULLIF(btrim(rp.frontmatter->>'superseded_by'), ''), NULLIF(btrim(rp.frontmatter->>'merged_into'), ''), ''),"
  + " '^\\[\\[', ''), '\\]\\]$', ''), '|', 1)), '\\.md$', '', 'i'), '^/+', '')";
const FOLD_REASON_SQL = "CASE WHEN btrim(COALESCE(rp.frontmatter->>'superseded_by', '')) <> '' THEN 'superseded_by' ELSE 'merged_into' END";

/** Pre-#11743 join + correlated-EXISTS shape for exact row-level parity comparison. */
function legacyRankEntitiesStatement(opts: RankEntitiesStatementOpts): { text: string; params: unknown[] } {
  const scope = opts.sourceIds ? sqlFragment` AND vp.source_id = ANY(${opts.sourceIds}::text[])` : sqlFragment``;
  const live = sqlFragment`vp.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'vp'))}${scope}`;
  const readablePred = opts.remote
    ? sqlFragment`${live} AND ${trustedSql(quarantineFilterFragment('vp'))}${opts.remote.excludePrivate ? trustedSql(` AND ${privatePagesFilterForCaller('vp')}`) : sqlFragment``}
      AND EXISTS (SELECT 1 FROM sources rank_source WHERE rank_source.id = vp.source_id AND NOT rank_source.archived)`
    : live;
  const mentions = opts.includeMentions ? sqlFragment`` : sqlFragment` AND l.link_source IS DISTINCT FROM 'mentions'`;
  const linkType = opts.linkType !== undefined ? sqlFragment` AND l.link_type = ${opts.linkType}` : sqlFragment``;
  const origin = opts.remote
    ? sqlFragment` AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM readable og WHERE og.id = l.origin_page_id))`
    : sqlFragment` AND NOT EXISTS (SELECT 1 FROM pages og WHERE og.id = l.origin_page_id AND NOT ${trustedSql(rederiveHiddenSql('pages', 'og'))})`;
  const key = trustedSql(RANK_KEYS[opts.direction]);
  return renderFragment(sqlFragment`
    WITH RECURSIVE readable AS MATERIALIZED (
      SELECT vp.id FROM pages vp WHERE ${readablePred}
    ),
    retired AS MATERIALIZED (
      SELECT rp.id, rp.source_id, ${trustedSql(REDIRECT_TARGET_SQL)} AS target_slug
        FROM pages rp
        JOIN readable rv ON rv.id = rp.id
       WHERE ${trustedSql(retiredPageSql('rp'))}
    ),
    chain AS (
      SELECT r.id AS start_id, r.source_id, r.target_slug, 1 AS hop FROM retired r WHERE r.target_slug <> ''
      UNION ALL
      SELECT c.start_id, c.source_id, r2.target_slug, c.hop + 1
        FROM chain c
        JOIN pages nx ON nx.source_id = c.source_id AND nx.slug = c.target_slug
        JOIN retired r2 ON r2.id = nx.id
       WHERE c.hop < ${MAX_RETIREMENT_HOPS}::int AND r2.target_slug <> ''
    ),
    fold AS MATERIALIZED (
      SELECT DISTINCT ON (c.start_id) c.start_id AS retired_id, t.id AS target_id
        FROM chain c
        JOIN pages t ON t.source_id = c.source_id AND t.slug = c.target_slug
        JOIN readable tv ON tv.id = t.id
       WHERE t.id <> c.start_id AND NOT ${trustedSql(retiredPageSql('t'))}
       ORDER BY c.start_id, c.hop
    ),
    ident AS MATERIALIZED (
      SELECT ei.page_id AS member_id, c.page_id AS target_id
        FROM entity_identities ei
        JOIN entity_identities c ON c.entity_id = ei.entity_id AND c.canonical
        JOIN readable mv ON mv.id = ei.page_id
        JOIN readable cv ON cv.id = c.page_id
       WHERE ei.established_by IN ('dedupe:confirm', 'dedupe:auto') AND ei.page_id <> c.page_id
    ),
    folded AS (
      SELECT COALESCE(ff.target_id, l.from_page_id) AS src, COALESCE(ft.target_id, l.to_page_id) AS dst, l.link_type
        FROM links l
        JOIN readable a ON a.id = l.from_page_id
        JOIN readable b ON b.id = l.to_page_id
        LEFT JOIN fold ff ON ff.retired_id = l.from_page_id
        LEFT JOIN fold ft ON ft.retired_id = l.to_page_id
       WHERE l.from_page_id <> l.to_page_id
         AND ${trustedSql(rankingLinkSql('l'))}${mentions}${linkType}${origin}
    ),
    edges AS MATERIALIZED (
      SELECT DISTINCT COALESCE(is_.target_id, f.src) AS src, COALESCE(id_.target_id, f.dst) AS dst, f.link_type
        FROM folded f
        LEFT JOIN ident is_ ON is_.member_id = f.src
        LEFT JOIN ident id_ ON id_.member_id = f.dst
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

interface PlanNode {
  'Node Type'?: string;
  'Join Type'?: string;
  'CTE Name'?: string;
  'Relation Name'?: string;
  'Sort Key'?: string[];
  'Plan Rows'?: number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

function parseExplain(raw: unknown): Array<{ Plan: PlanNode; JIT?: unknown }> {
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode; JIT?: unknown }>;
}

function maxPlanRows(node: PlanNode): number {
  let best = node['Plan Rows'] ?? 0;
  for (const child of node.Plans ?? []) best = Math.max(best, maxPlanRows(child));
  return best;
}

function readsCte(node: PlanNode, names: ReadonlySet<string>): boolean {
  const isCte = node['Node Type'] === 'CTE Scan' && typeof node['CTE Name'] === 'string' && names.has(node['CTE Name']);
  const isWorkTable = node['Node Type'] === 'WorkTable Scan' && typeof node['CTE Name'] === 'string' && names.has(node['CTE Name']);
  return isCte || isWorkTable || (node.Plans ?? []).some(child => readsCte(child, names));
}

const READABLE_CTES = new Set(['readable']);
const GRAPH_AUX_CTES = new Set(['readable', 'retired', 'retired_lookup', 'hop1', 'hop2', 'hop3', 'hop4', 'hop5', 'chain', 'fold', 'fold_summary', 'ident', 'edges', 'd', 'top_d']);

function readableScanWork(node: PlanNode): number {
  const isWorkNode = (node['Node Type'] === 'CTE Scan' && node['CTE Name'] === 'readable')
    || ((node['Node Type'] === 'Materialize' || node['Node Type'] === 'Aggregate') && readsCte(node, READABLE_CTES));
  const own = isWorkNode
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 1)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + readableScanWork(child), 0);
}

function nestedLoopOverReadableCount(node: PlanNode): number {
  const inner = node.Plans?.[1];
  const own = node['Node Type'] === 'Nested Loop' && inner && readsCte(inner, GRAPH_AUX_CTES) ? 1 : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + nestedLoopOverReadableCount(child), 0);
}

function normalizeRows(rows: RankEntityRow[]) {
  return rows.map(r => ({
    slug: r.slug,
    title: r.title,
    type: r.type,
    source_id: r.source_id,
    inbound: Number(r.inbound),
    outbound: Number(r.outbound),
    neighbors: Number(r.neighbors),
    folded_total: Number(r.folded_total),
    folded: typeof r.folded === 'string' ? JSON.parse(r.folded) : (r.folded ?? null),
  }));
}

const PLAN_SRC = 'plan-src-a';
const PLAN_SCOPED_SRC = 'plan-src-scoped';
const PLAN_PAGES = 6_000;
const PLAN_SCOPED_PAGES = 600;
const PLAN_LINKS = 12_000;
const PLAN_SCOPED_LINKS = 3_000;

const PARITY_MAIN = 'parity-src-main';
const PARITY_OTHER = 'parity-src-other';
const PARITY_ARCHIVED = 'parity-src-archived';

async function seedPlanFixture(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name, archived) VALUES ($1, $1, false) ON CONFLICT (id) DO NOTHING`,
    [PLAN_SRC],
  );
  // Seed 6,000 synthetic pages: 200 people, 200 companies, 200 retired stubs targeting 200 late-inserted live people
  // (worst-case placement for Nested Loop Semi Join in CTE fold), plus notes, 100 private and 50 quarantined pages.
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
     SELECT
       $1,
       CASE
         WHEN g <= 200 THEN 'people/p-' || lpad(g::text, 4, '0')
         WHEN g <= 400 THEN 'companies/c-' || lpad((g - 200)::text, 4, '0')
         WHEN g <= 600 THEN 'people/retired-stub-' || lpad((g - 400)::text, 4, '0')
         WHEN g BETWEEN 5651 AND 5850 THEN 'people/fold-target-' || lpad((g - 5650)::text, 4, '0')
         ELSE 'notes/n-' || lpad((g - 600)::text, 4, '0')
       END,
       CASE
         WHEN g <= 200 OR (g > 400 AND g <= 600) OR (g BETWEEN 5651 AND 5850) THEN 'person'
         WHEN g <= 400 THEN 'company'
         ELSE 'note'
       END,
       'Synthetic ' || g::text,
       'Body ' || g::text,
       CASE
         WHEN g BETWEEN 401 AND 600 THEN jsonb_build_object('canonical', false, 'superseded_by', 'people/fold-target-' || lpad((g - 400)::text, 4, '0'))
         WHEN g BETWEEN 5851 AND 5950 THEN '{"visibility":"private"}'::jsonb
         WHEN g BETWEEN 5951 AND 6000 THEN '{"quarantine":"synthetic"}'::jsonb
         ELSE '{}'::jsonb
       END
     FROM generate_series(1, $2::int) g`,
    [PLAN_SRC, PLAN_PAGES],
  );
  // Seed 12,000 links: 2 in 3 carry a readable origin_page_id; people/p-0001 gets a clear lead (600 distinct inbound notes).
  await engine.executeRaw(
    `WITH numbered AS (
       SELECT id, row_number() OVER (ORDER BY slug COLLATE "C") AS rn
         FROM pages
        WHERE source_id = $1
     ),
     by_slug AS (
       SELECT slug, id FROM pages WHERE source_id = $1
     ),
     star AS (
       SELECT
         n.id AS from_id,
         (SELECT id FROM by_slug WHERE slug = 'people/p-0001') AS to_id,
         'references'::text AS link_type,
         'markdown'::text AS link_source,
         CASE WHEN g % 3 <> 0 THEN n.id ELSE NULL END AS origin_id
       FROM generate_series(1, 600) g
       JOIN by_slug n ON n.slug = 'notes/n-' || lpad(g::text, 4, '0')
     ),
     bulk AS (
       SELECT
         f.id AS from_id,
         t.id AS to_id,
         'references'::text AS link_type,
         'markdown'::text AS link_source,
         CASE WHEN g % 3 <> 0 THEN o.id ELSE NULL END AS origin_id
       FROM generate_series(1, $2::int - 600) g
       JOIN numbered f ON f.rn = ((g * 7) % $3::int) + 1
       JOIN numbered t ON t.rn = ((g * 13 + 31) % 400) + 1
       JOIN numbered o ON o.rn = ((g * 17 + 7) % 5800) + 1
      WHERE f.id <> t.id
        AND NOT (t.id = (SELECT id FROM by_slug WHERE slug = 'people/p-0001') AND f.id IN (SELECT from_id FROM star))
     )
     INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id)
     SELECT from_id, to_id, link_type, link_source, origin_id FROM star
     UNION ALL
     SELECT from_id, to_id, link_type, link_source, origin_id FROM bulk
     ON CONFLICT DO NOTHING`,
    [PLAN_SRC, PLAN_LINKS, PLAN_PAGES],
  );
  // Seed a smaller scoped source with a distinct link_type to exercise scoped source_id + link_type planning.
  await engine.executeRaw(
    `INSERT INTO sources (id, name, archived) VALUES ($1, $1, false) ON CONFLICT (id) DO NOTHING`,
    [PLAN_SCOPED_SRC],
  );
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
     SELECT
       $1,
       CASE WHEN g <= 60 THEN 'people/scoped-' || lpad(g::text, 4, '0') ELSE 'notes/scoped-' || lpad(g::text, 4, '0') END,
       CASE WHEN g <= 60 THEN 'person' ELSE 'note' END,
       'Scoped ' || g::text,
       'Scoped body ' || g::text,
       '{}'::jsonb
     FROM generate_series(1, $2::int) g`,
    [PLAN_SCOPED_SRC, PLAN_SCOPED_PAGES],
  );
  await engine.executeRaw(
    `WITH scoped AS (
       SELECT id, row_number() OVER (ORDER BY id) AS rn FROM pages WHERE source_id = $1
     )
     INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id)
     SELECT
       f.id,
       t.id,
       'works_at',
       'markdown',
       CASE WHEN g % 3 = 0 THEN NULL WHEN g % 3 = 1 THEN f.id ELSE o.id END
     FROM generate_series(1, $2::int) g
     JOIN scoped f ON f.rn = ((g * 7) % 540) + 61
     JOIN scoped t ON t.rn = ((g * 13) % 60) + 1
     JOIN scoped o ON o.rn = ((g * 17 + 11) % 540) + 61
     WHERE f.id <> t.id
     ON CONFLICT DO NOTHING`,
    [PLAN_SCOPED_SRC, PLAN_SCOPED_LINKS],
  );
  await engine.executeRaw('ANALYZE pages');
  await engine.executeRaw('ANALYZE links');
  await engine.executeRaw('ANALYZE entity_identities');
  await engine.executeRaw('ANALYZE sources');
}

async function seedParityFixture(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name, archived) VALUES
       ($1, $1, false),
       ($2, $2, false),
       ($3, $3, true)
     ON CONFLICT (id) DO NOTHING`,
    [PARITY_MAIN, PARITY_OTHER, PARITY_ARCHIVED],
  );

  const insertPage = async (
    sourceId: string,
    slug: string,
    type: string,
    frontmatter: Record<string, unknown> = {},
    deleted = false,
  ): Promise<number> => {
    const [row] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter, deleted_at)
       VALUES ($1, $2, $3, $4, 'Synthetic parity page.', $5::text::jsonb, CASE WHEN $6 THEN now() ELSE NULL END)
       RETURNING id`,
      [sourceId, slug, type, slug, JSON.stringify(frontmatter), deleted],
    );
    return Number(row!.id);
  };

  const alice = await insertPage(PARITY_MAIN, 'people/alice-example', 'person');
  const bob = await insertPage(PARITY_MAIN, 'people/bob-example', 'person');
  const acme = await insertPage(PARITY_MAIN, 'companies/acme-example', 'company');
  const widget = await insertPage(PARITY_MAIN, 'companies/widget-co', 'company');
  const notePub = await insertPage(PARITY_MAIN, 'notes/public-meeting', 'note');
  const notePriv = await insertPage(PARITY_MAIN, 'notes/private-meeting', 'note', { visibility: 'private' });
  const noteQuar = await insertPage(PARITY_MAIN, 'notes/quarantined-note', 'note', { quarantine: 'synthetic' });
  const noteDel = await insertPage(PARITY_MAIN, 'notes/deleted-note', 'note', {}, true);

  // Redirect chains: 1-hop superseded_by, 2-hop merged_into -> superseded_by, hidden target, hidden hop, and a cycle.
  const stub1 = await insertPage(PARITY_MAIN, 'people/al-stub', 'person', { canonical: false, superseded_by: '[[people/alice-example|Alice]]' });
  const stub2a = await insertPage(PARITY_MAIN, 'people/al-hop-1', 'person', { canonical: false, merged_into: 'people/al-hop-2.md' });
  const stub2b = await insertPage(PARITY_MAIN, 'people/al-hop-2', 'person', { canonical: false, superseded_by: '/people/alice-example' });
  const privTarget = await insertPage(PARITY_MAIN, 'people/private-target', 'person', { visibility: 'private' });
  const stubToPriv = await insertPage(PARITY_MAIN, 'people/stub-to-private', 'person', { canonical: false, superseded_by: 'people/private-target' });
  const privHop = await insertPage(PARITY_MAIN, 'people/private-hop', 'person', { canonical: false, visibility: 'private', superseded_by: 'people/bob-example' });
  const stubViaPrivHop = await insertPage(PARITY_MAIN, 'people/stub-via-hidden-hop', 'person', { canonical: false, merged_into: 'people/private-hop' });
  const cycA = await insertPage(PARITY_MAIN, 'people/cycle-a', 'person', { canonical: false, superseded_by: 'people/cycle-b' });
  const cycB = await insertPage(PARITY_MAIN, 'people/cycle-b', 'person', { canonical: false, superseded_by: 'people/cycle-a' });
  const privPerson = await insertPage(PARITY_MAIN, 'people/secret-person', 'person', { visibility: 'private' });
  const quarPerson = await insertPage(PARITY_MAIN, 'people/quarantined-person', 'person', { quarantine: 'synthetic' });

  // Second source + archived source.
  const aliceOther = await insertPage(PARITY_OTHER, 'people/alice-example', 'person');
  const noteOther = await insertPage(PARITY_OTHER, 'notes/other-meeting', 'note');
  const widgetOther = await insertPage(PARITY_OTHER, 'companies/widget-co', 'company');
  const manualMember = await insertPage(PARITY_OTHER, 'people/bob-manual', 'person');
  const privCanon = await insertPage(PARITY_OTHER, 'people/private-canon', 'person', { visibility: 'private' });
  const memberOfPrivCanon = await insertPage(PARITY_MAIN, 'people/member-of-priv-canon', 'person');
  const mixedCanon = await insertPage(PARITY_MAIN, 'people/mixed-canon', 'person');
  const mixedMember = await insertPage(PARITY_OTHER, 'people/mixed-member', 'person');
  const archivedPerson = await insertPage(PARITY_ARCHIVED, 'people/archived-person', 'person');
  const archivedNote = await insertPage(PARITY_ARCHIVED, 'notes/archived-note', 'note');

  // Identity groups: dedupe:confirm, dedupe:auto, manual (must not fold), mixed manual-canonical + dedupe:confirm member, and hidden canonical.
  await engine.executeRaw(
    `INSERT INTO entity_identities (entity_id, source_id, page_id, established_by, canonical) VALUES
       ('ent-alice', $1, $2, 'dedupe:confirm', true),
       ('ent-alice', $3, $4, 'dedupe:confirm', false),
       ('ent-widget', $1, $5, 'dedupe:auto', true),
       ('ent-widget', $3, $6, 'dedupe:auto', false),
       ('ent-bob-manual', $1, $7, 'manual', true),
       ('ent-bob-manual', $3, $8, 'manual', false),
       ('ent-priv-canon', $3, $9, 'dedupe:confirm', true),
       ('ent-priv-canon', $1, $10, 'dedupe:confirm', false),
       ('ent-mixed', $1, $11, 'manual', true),
       ('ent-mixed', $3, $12, 'dedupe:confirm', false)`,
    [
      PARITY_MAIN, alice,
      PARITY_OTHER, aliceOther,
      widget, widgetOther,
      bob, manualMember,
      privCanon, memberOfPrivCanon,
      mixedCanon, mixedMember,
    ],
  );

  const addLink = async (
    fromId: number,
    toId: number,
    linkType = 'references',
    linkSource: string | null = 'markdown',
    originId: number | null = null,
  ) => {
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [fromId, toId, linkType, linkSource, originId],
    );
  };

  // Standard links, NULL vs readable vs unreadable origins, provenance duplicates, mentions, non-ranking, self-links.
  await addLink(notePub, alice, 'references', 'markdown', null);
  await addLink(notePub, alice, 'references', 'manual', notePriv);
  await addLink(notePub, alice, 'works_at', 'markdown', notePub);
  await addLink(notePub, bob, 'references', 'markdown', notePriv);       // private origin only -> hidden remotely
  await addLink(notePub, bob, 'works_at', 'markdown', noteQuar);         // quarantined origin -> hidden remotely
  await addLink(notePub, bob, 'reports_to', 'markdown', archivedNote);   // archived origin -> hidden remotely
  await addLink(notePub, bob, 'advises', 'markdown', noteDel);           // deleted origin -> hidden remotely
  await addLink(notePub, bob, 'collaborates', 'mentions', notePub);      // mention link -> only with includeMentions
  await addLink(notePub, bob, 'amends', 'markdown', notePub);            // non-ranking link type -> never counts
  await addLink(alice, alice, 'references', 'markdown', notePub);        // self-link -> never counts
  await addLink(alice, stub1, 'references', 'markdown', notePub);        // folds into self-link -> dropped
  await addLink(acme, stub1, 'employs', 'markdown', notePub);            // 1-hop fold into alice
  await addLink(acme, stub2a, 'partner', 'markdown', notePub);           // 2-hop fold into alice
  await addLink(notePub, stubToPriv, 'references', 'markdown', notePub); // hidden target -> stays on stub remotely, folds locally
  await addLink(notePub, stubViaPrivHop, 'references', 'markdown', notePub); // hidden hop -> stays on stub remotely, folds locally
  await addLink(notePub, cycA, 'references', 'markdown', notePub);       // cycle terminates safely
  await addLink(notePriv, acme, 'references', 'markdown', notePub);      // private endpoint
  await addLink(noteQuar, acme, 'references', 'markdown', notePub);      // quarantined endpoint
  await addLink(noteDel, acme, 'references', 'markdown', notePub);       // deleted endpoint
  await addLink(notePub, privPerson, 'references', 'markdown', notePub); // private person
  await addLink(notePub, quarPerson, 'references', 'markdown', notePub); // quarantined person
  await addLink(alice, acme, 'works_at', 'markdown', notePub);           // outbound from alice
  await addLink(notePub, acme, 'mentions_target', 'markdown', acme);     // origin_page_id = to_page_id (same-endpoint bypass)
  await addLink(notePub, bob, 'cross_origin', 'markdown', noteOther);    // public origin outside PARITY_MAIN scope (hidden when scoped to PARITY_MAIN, visible when both sources in scope)

  // Cross-source / identity links.
  await addLink(noteOther, aliceOther, 'references', 'markdown', noteOther);
  await addLink(noteOther, widgetOther, 'references', 'markdown', noteOther);
  await addLink(noteOther, manualMember, 'references', 'markdown', noteOther);
  await addLink(noteOther, mixedMember, 'references', 'markdown', noteOther);
  await addLink(notePub, memberOfPrivCanon, 'references', 'markdown', notePub);
  await addLink(archivedNote, archivedPerson, 'references', 'markdown', archivedNote);
}

for (const backend of testBackends()) {
  describe(`rank_entities bounded hash-join plan, JIT, and parity (${backend})`, () => {
    let engine: BrainEngine;
    let pgUrl: string | undefined;
    let close: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      __resetPrivateVisibilityCacheForTests();
      if (backend === 'postgres') {
        const iso = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = iso.engine;
        pgUrl = iso.databaseUrl;
        close = iso.close;
      } else {
        const pg = new PGLiteEngine();
        await pg.connect({});
        await pg.initSchema();
        engine = pg;
        close = () => pg.disconnect();
      }
      await seedPlanFixture(engine);
      await seedParityFixture(engine);
    }, 180_000);

    afterAll(async () => {
      await close?.();
    });

    test('local plan keeps every node row estimate bounded without cross-product blowup', async () => {
      const stmt = rankEntitiesStatement({
        direction: 'in',
        types: { types: ['person', 'company'], per_source: [] },
        sourceIds: [PLAN_SRC],
        includeMentions: false,
        limit: 20,
        foldedCap: 10,
      });
      const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (FORMAT JSON) ${stmt.text}`,
        stmt.params,
      );
      const parsed = parseExplain(row!['QUERY PLAN']);
      const plan = parsed[0]!.Plan;
      const maxEst = maxPlanRows(plan);
      // Pre-fix PG16 joins against materialized `readable` inflated row estimates to >3,000,000 on 12,000 links.
      expect(maxEst).toBeLessThanOrEqual(PLAN_LINKS * 10);
      // d's count(DISTINCT other) GroupAggregate must sort narrow integer keys only, never duplicating slug/title text across ends.
      const hasWideGroupSort = (node: PlanNode): boolean => {
        const keys = node['Sort Key'] ?? [];
        const wide = node['Node Type'] === 'Sort' && keys.some(k => k.includes('other')) && keys.some(k => k.includes('title') || k.includes('slug'));
        return wide || (node.Plans ?? []).some(hasWideGroupSort);
      };
      expect(hasWideGroupSort(plan)).toBe(false);
    }, 60_000);

    test('remote origin check hashes readable instead of rescanning it per link row', async () => {
      const stmt = rankEntitiesStatement({
        direction: 'in',
        types: { types: ['person', 'company'], per_source: [] },
        sourceIds: [PLAN_SRC],
        includeMentions: false,
        limit: 20,
        foldedCap: 10,
        remote: { excludePrivate: true },
      });
      const [planRow] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`,
        stmt.params,
        { jitOff: true },
      );
      const parsed = parseExplain(planRow!['QUERY PLAN']);
      const plan = parsed[0]!.Plan;
      expect(nestedLoopOverReadableCount(plan)).toBe(0);
      // Pre-fix PG16 correlated EXISTS scanned readable (~6,000 rows) once per origin-bearing link (~23,000,000+ rows).
      expect(readableScanWork(plan)).toBeLessThanOrEqual(PLAN_PAGES * 25);

      const rows = await engine.executeRaw<RankEntityRow>(stmt.text, stmt.params, { jitOff: true });
      expect(rows[0]?.slug).toBe('people/p-0001');
      expect(Number(rows[0]?.inbound)).toBeGreaterThanOrEqual(600);
    }, 60_000);

    test('remote origin check stays spillable past hash_mem and CTE fold avoids nested-loop readable rescans', async () => {
      const localStmt = rankEntitiesStatement({
        direction: 'in',
        types: { types: ['person', 'company'], per_source: [] },
        sourceIds: [PLAN_SRC],
        includeMentions: false,
        limit: 20,
        foldedCap: 10,
      });
      const remoteStmt = rankEntitiesStatement({
        direction: 'in',
        types: { types: ['person', 'company'], per_source: [] },
        sourceIds: [PLAN_SRC],
        includeMentions: false,
        limit: 20,
        foldedCap: 10,
        remote: { excludePrivate: true },
      });

      const scanCountUnderTightMem = async (stmt: { text: string; params: unknown[] }) => {
        let scanned = 0;
        await engine.transaction(async tx => {
          // Force readable (~6,000 rows) past in-memory SubPlan hash_mem so non-spillable SubPlans degrade.
          await tx.executeRaw("SET LOCAL work_mem = '64kB'");
          await tx.executeRaw('SET LOCAL hash_mem_multiplier = 1');
          if (backend === 'postgres') await tx.executeRaw('SET LOCAL jit = off');
          const [planRow] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`,
            stmt.params,
          );
          const plan = parseExplain(planRow!['QUERY PLAN'])[0]!.Plan;
          expect(nestedLoopOverReadableCount(plan)).toBe(0);
          scanned = readableScanWork(plan);
        });
        return scanned;
      };

      // Spill-capable Hash/Merge Full Join stays linear past hash_mem with zero nested-loop rescans.
      expect(await scanCountUnderTightMem(localStmt)).toBeLessThanOrEqual(PLAN_PAGES * 25);
      expect(await scanCountUnderTightMem(remoteStmt)).toBeLessThanOrEqual(PLAN_PAGES * 25);
    }, 60_000);

    test('scoped source_id remote queries (with and without link_type) avoid nested-loop readable rescans', async () => {
      for (const linkType of [undefined, 'works_at'] as const) {
        const opts: RankEntitiesStatementOpts = {
          direction: 'in',
          types: { types: ['person', 'company'], per_source: [] },
          sourceIds: [PLAN_SCOPED_SRC],
          ...(linkType ? { linkType } : {}),
          includeMentions: false,
          limit: 20,
          foldedCap: 10,
          remote: { excludePrivate: true },
        };
        const stmt = rankEntitiesStatement(opts);
        const [planRow] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`,
          stmt.params,
          { jitOff: true },
        );
        const plan = parseExplain(planRow!['QUERY PLAN'])[0]!.Plan;
        expect(nestedLoopOverReadableCount(plan)).toBe(0);
        expect(readableScanWork(plan)).toBeLessThanOrEqual(PLAN_SCOPED_PAGES * 20);

        const legacy = legacyRankEntitiesStatement(opts);
        const [curRows, legRows] = await Promise.all([
          engine.executeRaw<RankEntityRow>(stmt.text, stmt.params, { jitOff: true }),
          engine.executeRaw<RankEntityRow>(legacy.text, legacy.params, { jitOff: true }),
        ]);
        expect(normalizeRows(curRows)).toEqual(normalizeRows(legRows));
        expect(curRows.length).toBeGreaterThan(0);
      }
    }, 60_000);

    test('unanalyzed link_type with mixed third-party origins avoids nested-loop readable rescans and keeps parity', async () => {
      // Insert 1,000 links of a new link_type after ANALYZE links (below autovacuum's 10% analyze threshold),
      // mixing NULL, endpoint, and third-party (including private/quarantined) origins.
      await engine.executeRaw(
        `WITH n AS (
           SELECT id, row_number() OVER (ORDER BY id) AS rn FROM pages WHERE source_id = $1
         )
         INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id)
         SELECT
           f.id,
           t.id,
           'unana_rel',
           'markdown',
           CASE WHEN g % 3 = 0 THEN NULL WHEN g % 3 = 1 THEN f.id ELSE o.id END
           FROM generate_series(1, 1000) g
           JOIN n f ON f.rn = ((g * 7) % 5000) + 601
           JOIN n t ON t.rn = ((g * 13) % 200) + 5651
           JOIN n o ON o.rn = ((g * 17 + 5) % $2::int) + 1
          WHERE f.id <> t.id
         ON CONFLICT DO NOTHING`,
        [PLAN_SRC, PLAN_PAGES],
      );
      try {
        for (const remote of [undefined, { excludePrivate: true }] as const) {
          const opts: RankEntitiesStatementOpts = {
            direction: 'in',
            types: { types: ['person', 'company'], per_source: [] },
            sourceIds: [PLAN_SRC],
            linkType: 'unana_rel',
            includeMentions: false,
            limit: 20,
            foldedCap: 10,
            ...(remote ? { remote } : {}),
          };
          const stmt = rankEntitiesStatement(opts);
          const [planRow] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`,
            stmt.params,
            { jitOff: true },
          );
          const plan = parseExplain(planRow!['QUERY PLAN'])[0]!.Plan;
          expect(nestedLoopOverReadableCount(plan)).toBe(0);
          expect(readableScanWork(plan)).toBeLessThanOrEqual(PLAN_PAGES * 25);

          const legacy = legacyRankEntitiesStatement(opts);
          const [curRows, legRows] = await Promise.all([
            engine.executeRaw<RankEntityRow>(stmt.text, stmt.params, { jitOff: true }),
            engine.executeRaw<RankEntityRow>(legacy.text, legacy.params, { jitOff: true }),
          ]);
          expect(normalizeRows(curRows)).toEqual(normalizeRows(legRows));
        }
      } finally {
        await engine.executeRaw(`DELETE FROM links WHERE link_type = 'unana_rel'`);
      }
    }, 60_000);

    test('skewed entity_identities and unanalyzed multi-hop retired source avoid nested-loop CTE rescans', async () => {
      const unanaSrc = 'plan-src-unana';
      // 1. Seed analyzed manual non-canonical identity rows so ANALYZE records mostly manual rows,
      //    then insert post-ANALYZE dedupe:confirm pairs (forcing rows=1 estimates on dedupe filters).
      await engine.executeRaw(
        `WITH notes AS (
           SELECT id, row_number() OVER (ORDER BY id) AS rn
             FROM pages
            WHERE source_id = $1 AND type = 'note'
            ORDER BY id
            LIMIT 400
         )
         INSERT INTO entity_identities (entity_id, source_id, page_id, established_by, canonical)
         SELECT 'skew-man-' || rn::text, $1, id, 'manual', false FROM notes
         ON CONFLICT DO NOTHING`,
        [PLAN_SRC],
      );
      await engine.executeRaw('ANALYZE entity_identities');

      // 2. Insert post-ANALYZE dedupe:confirm pairs and an unanalyzed source with 2-hop retired redirect chains.
      await engine.executeRaw(
        `WITH targets AS (
           SELECT id, row_number() OVER (ORDER BY slug COLLATE "C") AS rn
             FROM pages
            WHERE source_id = $1 AND type = 'person' AND slug LIKE 'people/p-%'
            ORDER BY slug COLLATE "C"
            LIMIT 200
         )
         INSERT INTO entity_identities (entity_id, source_id, page_id, established_by, canonical)
         SELECT 'unana-ent-' || ((rn - 1) / 2)::text, $1, id, 'dedupe:confirm', (rn % 2 = 1)
           FROM targets
         ON CONFLICT DO NOTHING`,
        [PLAN_SRC],
      );
      await engine.executeRaw(
        `INSERT INTO sources (id, name, archived) VALUES ($1, $1, false) ON CONFLICT (id) DO NOTHING`,
        [unanaSrc],
      );
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
         SELECT
           $1,
           CASE
             WHEN g <= 100 THEN 'people/u-hop1-' || lpad(g::text, 4, '0')
             WHEN g <= 200 THEN 'people/u-hop2-' || lpad((g - 100)::text, 4, '0')
             WHEN g <= 300 THEN 'people/u-live-' || lpad((g - 200)::text, 4, '0')
             ELSE 'notes/u-n-' || lpad((g - 300)::text, 4, '0')
           END,
           CASE WHEN g <= 300 THEN 'person' ELSE 'note' END,
           'Unana ' || g::text,
           'Unana body ' || g::text,
           CASE
             WHEN g <= 100 THEN jsonb_build_object('canonical', false, 'merged_into', 'people/u-hop2-' || lpad(g::text, 4, '0'))
             WHEN g <= 200 THEN jsonb_build_object('canonical', false, 'superseded_by', 'people/u-live-' || lpad((g - 100)::text, 4, '0'))
             ELSE '{}'::jsonb
           END
         FROM generate_series(1, 600) g`,
        [unanaSrc],
      );
      await engine.executeRaw(
        `WITH u AS (SELECT id, slug FROM pages WHERE source_id = $1)
         INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id)
         SELECT n.id, h.id, 'references', 'markdown', n.id
           FROM generate_series(1, 100) g
           JOIN u n ON n.slug = 'notes/u-n-' || lpad(g::text, 4, '0')
           JOIN u h ON h.slug = 'people/u-hop1-' || lpad(g::text, 4, '0')
         ON CONFLICT DO NOTHING`,
        [unanaSrc],
      );
      try {
        for (const [sourceIds, remote] of [
          [undefined, undefined],
          [undefined, { excludePrivate: true }],
          [[unanaSrc], { excludePrivate: true }],
        ] as const) {
          const opts: RankEntitiesStatementOpts = {
            direction: 'in',
            types: { types: ['person', 'company'], per_source: [] },
            ...(sourceIds ? { sourceIds: [...sourceIds] } : {}),
            includeMentions: false,
            limit: 20,
            foldedCap: 10,
            ...(remote ? { remote } : {}),
          };
          const stmt = rankEntitiesStatement(opts);
          const [planRow] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`,
            stmt.params,
            { jitOff: true },
          );
          const plan = parseExplain(planRow!['QUERY PLAN'])[0]!.Plan;
          expect(nestedLoopOverReadableCount(plan)).toBe(0);
          if (sourceIds) {
            const legacy = legacyRankEntitiesStatement(opts);
            const [curRows, legRows] = await Promise.all([
              engine.executeRaw<RankEntityRow>(stmt.text, stmt.params, { jitOff: true }),
              engine.executeRaw<RankEntityRow>(legacy.text, legacy.params, { jitOff: true }),
            ]);
            expect(normalizeRows(curRows)).toEqual(normalizeRows(legRows));
            expect(curRows.length).toBeGreaterThan(0);
          }
        }
      } finally {
        await engine.executeRaw(`DELETE FROM links WHERE from_page_id IN (SELECT id FROM pages WHERE source_id = $1) OR to_page_id IN (SELECT id FROM pages WHERE source_id = $1)`, [unanaSrc]);
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [unanaSrc]);
        await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [unanaSrc]);
        await engine.executeRaw(`DELETE FROM entity_identities WHERE entity_id LIKE 'unana-ent-%' OR entity_id LIKE 'skew-man-%'`);
        await engine.executeRaw('ANALYZE entity_identities');
      }
    }, 60_000);

    describe('stale-empty pages statistics', () => {
      let freshEngine: BrainEngine;
      let freshClose: (() => Promise<void>) | undefined;
      const staleSrc = 'stale-src';

      beforeAll(async () => {
        if (backend === 'pglite') {
          const pgLite = new PGLiteEngine();
          await pgLite.connect({});
          await pgLite.initSchema();
          freshEngine = pgLite;
          freshClose = () => pgLite.disconnect();
        } else {
          const iso = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
          freshEngine = iso.engine;
          freshClose = iso.close;
        }
        // Analyze pages while empty so reltuples = 0 (reproduces pre-autovacuum bulk sync and PGLite brains).
        await freshEngine.executeRaw('ANALYZE pages');
        await freshEngine.executeRaw('ANALYZE links');
        await freshEngine.executeRaw('ANALYZE entity_identities');

        await freshEngine.executeRaw(
          `INSERT INTO sources (id, name, archived) VALUES ($1, $1, false) ON CONFLICT (id) DO NOTHING`,
          [staleSrc],
        );
        // 1,200 live pages + 120 two-hop retired stubs + 120 live links + 100 entity_identities rows, never ANALYZEd.
        await freshEngine.executeRaw(
          `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
           SELECT $1, 'people/live-' || i, 'person', 'Live ' || i, 'body', '{}'::jsonb
             FROM generate_series(1, 1200) AS i`,
          [staleSrc],
        );
        await freshEngine.executeRaw(
          `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
           SELECT $1, 'people/hop-' || i, 'person', 'Hop ' || i, 'body',
                  jsonb_build_object('canonical', false, 'superseded_by', 'people/live-' || i)
             FROM generate_series(1, 120) AS i`,
          [staleSrc],
        );
        await freshEngine.executeRaw(
          `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
           SELECT $1, 'people/stub-' || i, 'person', 'Stub ' || i, 'body',
                  jsonb_build_object('canonical', false, 'superseded_by', 'people/hop-' || i)
             FROM generate_series(1, 120) AS i`,
          [staleSrc],
        );
        // Dangling retired stubs whose targets do not exist (repro for btree-height source_id-only index scan under stale stats).
        await freshEngine.executeRaw(
          `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
           SELECT $1, 'people/dangling-stub-' || i, 'person', 'Dangling ' || i, 'body',
                  jsonb_build_object('canonical', false, 'superseded_by', 'people/does-not-exist-' || i)
             FROM generate_series(1, 120) AS i`,
          [staleSrc],
        );
        await freshEngine.executeRaw(
          `INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
           SELECT a.id, b.id, 'references', 'markdown'
             FROM generate_series(1, 120) AS i
             JOIN pages a ON a.source_id = $1 AND a.slug = 'people/live-' || (i + 200)
             JOIN pages b ON b.source_id = $1 AND b.slug = 'people/stub-' || i
           ON CONFLICT DO NOTHING`,
          [staleSrc],
        );
        await freshEngine.executeRaw(
          `INSERT INTO entity_identities (entity_id, source_id, page_id, canonical, established_by)
           SELECT 'stale-ent-' || i, $1, p.id, (i % 2 = 0), CASE WHEN i % 2 = 0 THEN 'manual' ELSE 'dedupe:confirm' END
             FROM generate_series(1, 100) AS i
             JOIN pages p ON p.source_id = $1 AND p.slug = 'people/live-' || i
           ON CONFLICT DO NOTHING`,
          [staleSrc],
        );
      }, 60_000);

      afterAll(async () => {
        await freshClose?.();
      });

      test('never flips chain/fold into Nested Loop CTE rescans and empty scopes short-circuit', async () => {
        const totalScans = (node: PlanNode, rel: string): number => {
          const own = node['Relation Name'] === rel ? (node['Actual Loops'] ?? 0) : 0;
          return own + (node.Plans ?? []).reduce((sum, c) => sum + totalScans(c, rel), 0);
        };

        for (const [sourceIds, linkType, remote] of [
          [undefined, undefined, undefined],
          [undefined, undefined, { excludePrivate: true }],
          [[staleSrc], undefined, { excludePrivate: true }],
          [[staleSrc], 'references', undefined],
          [[staleSrc], 'references', { excludePrivate: true }],
          [['no-such-source'], undefined, { excludePrivate: true }],
        ] as const) {
          const opts: RankEntitiesStatementOpts = {
            direction: 'in',
            types: { types: ['person', 'company'], per_source: [] },
            ...(sourceIds ? { sourceIds: [...sourceIds] } : {}),
            ...(linkType ? { linkType } : {}),
            includeMentions: false,
            limit: 20,
            foldedCap: 10,
            ...(remote ? { remote } : {}),
          };
          const stmt = rankEntitiesStatement(opts);
          const [planRow] = await freshEngine.executeRaw<{ 'QUERY PLAN': unknown }>(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`,
            stmt.params,
            { jitOff: true },
          );
          const plan = parseExplain(planRow!['QUERY PLAN'])[0]!.Plan;
          expect(nestedLoopOverReadableCount(plan)).toBe(0);
          if (remote) {
            // Remote queries evaluate readablePageSql once: pages is scanned at most once (zero extra scans in retired/chain/fold/d).
            expect(totalScans(plan, 'pages')).toBeLessThanOrEqual(1);
          }

          if (sourceIds?.[0] === 'no-such-source') {
            // Empty scope must short-circuit links and entity_identities scans (0 loops / never executed).
            expect(totalScans(plan, 'links')).toBe(0);
            expect(totalScans(plan, 'entity_identities')).toBe(0);
          } else if (sourceIds?.[0] === staleSrc && !linkType) {
            const legacy = legacyRankEntitiesStatement(opts);
            const [curRows, legRows] = await Promise.all([
              freshEngine.executeRaw<RankEntityRow>(stmt.text, stmt.params, { jitOff: true }),
              freshEngine.executeRaw<RankEntityRow>(legacy.text, legacy.params, { jitOff: true }),
            ]);
            expect(normalizeRows(curRows)).toEqual(normalizeRows(legRows));
            expect(curRows.length).toBeGreaterThan(0);
          }
        }
      }, 60_000);
    });

    test('rank_entities passes jitOff: true alongside timeoutMs for both local and remote callers', async () => {
      const calls: Array<{ remote: boolean; kind: 'rank' | 'coverage'; opts?: { timeoutMs?: number; jitOff?: boolean } }> = [];
      const captureFor = async (remote: boolean) => {
        const execute = engine.executeRaw.bind(engine);
        const spy = Object.assign(Object.create(engine), {
          executeRaw: <T>(sql: string, params?: unknown[], opts?: { timeoutMs?: number; jitOff?: boolean }) => {
            if (sql.includes('AS folded_total')) {
              calls.push({ remote, kind: 'rank', opts });
            } else if (sql.includes('AS link_behind')) {
              calls.push({ remote, kind: 'coverage', opts });
            }
            return execute<T>(sql, params, opts);
          },
        }) as BrainEngine;
        const ctx: OperationContext = {
          engine: spy,
          config: {} as OperationContext['config'],
          logger: { info: () => {}, warn: () => {}, error: () => {} } as unknown as OperationContext['logger'],
          dryRun: false,
          remote,
          sourceId: PARITY_MAIN,
          ...(remote ? { transport: 'stdio' as const, auth: { allowedSources: [PARITY_MAIN] } as OperationContext['auth'] } : {}),
        };
        const res = await rankEntitiesOp.handler(ctx, { types: ['person', 'company'], limit: 5 }) as { entities: Array<{ slug: string }> };
        expect(res.entities.length).toBeGreaterThan(0);
      };

      await captureFor(false);
      await captureFor(true);

      const rankCalls = calls.filter(c => c.kind === 'rank');
      const coverageCalls = calls.filter(c => c.kind === 'coverage');
      expect(rankCalls).toHaveLength(2);
      for (const call of rankCalls) {
        expect(call.opts?.timeoutMs).toBe(RANK_ENTITIES_STATEMENT_MS);
        expect(call.opts?.jitOff).toBe(true);
      }
      expect(coverageCalls.length).toBeGreaterThanOrEqual(1);
      for (const call of coverageCalls) {
        expect(call.opts?.jitOff).toBe(true);
      }

      if (backend === 'postgres' && pgUrl) {
        const reader = new PostgresEngine();
        await reader.connect({ engine: 'postgres', database_url: pgUrl, poolSize: 1 });
        try {
          await reader.executeRaw('SET jit = on');
          await reader.executeRaw('SET jit_above_cost = 0');
          const stmt = rankEntitiesStatement({
            direction: 'in',
            types: { types: ['person', 'company'], per_source: [] },
            sourceIds: [PARITY_MAIN],
            includeMentions: false,
            limit: 10,
            foldedCap: 10,
          });
          // Control: on LLVM-enabled Postgres builds, omitting jitOff emits a JIT block when jit_above_cost = 0.
          const [jitAvail] = await reader.executeRaw<{ avail: boolean }>('SELECT pg_jit_available() AS avail');
          if (jitAvail?.avail) {
            const [withJit] = await reader.executeRaw<{ 'QUERY PLAN': unknown }>(
              `EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`,
              stmt.params,
            );
            expect(parseExplain(withJit!['QUERY PLAN'])[0]?.JIT).toBeDefined();
          }

          // Under the exact options rank_entities passes, SET LOCAL jit = off suppresses JIT compilation.
          const [withoutJit] = await reader.executeRaw<{ 'QUERY PLAN': unknown }>(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`,
            stmt.params,
            { timeoutMs: RANK_ENTITIES_STATEMENT_MS, jitOff: true },
          );
          expect(parseExplain(withoutJit!['QUERY PLAN'])[0]?.JIT).toBeUndefined();
          expect(await reader.executeRaw<{ jit: string }>(`SELECT current_setting('jit') AS jit`)).toEqual([{ jit: 'on' }]);
        } finally {
          await reader.disconnect();
        }
      }
    }, 60_000);

    test('rewritten statement matches pre-fix join/EXISTS semantics exactly across ACL, folding, and dedupe cases', async () => {
      const directions: RankDirection[] = ['in', 'out', 'both'];
      const modes: Array<{ label: string; sourceIds?: string[]; remote?: { excludePrivate: boolean } }> = [
        { label: 'local-main', sourceIds: [PARITY_MAIN] },
        { label: 'local-all-parity', sourceIds: [PARITY_MAIN, PARITY_OTHER, PARITY_ARCHIVED] },
        { label: 'remote-main-excl-priv', sourceIds: [PARITY_MAIN], remote: { excludePrivate: true } },
        { label: 'remote-main-incl-priv', sourceIds: [PARITY_MAIN], remote: { excludePrivate: false } },
        { label: 'remote-multi-excl-priv', sourceIds: [PARITY_MAIN, PARITY_OTHER, PARITY_ARCHIVED], remote: { excludePrivate: true } },
      ];

      for (const direction of directions) {
        for (const mode of modes) {
          for (const includeMentions of [false, true]) {
            const opts: RankEntitiesStatementOpts = {
              direction,
              types: { types: ['person', 'company'], per_source: [] },
              ...(mode.sourceIds ? { sourceIds: mode.sourceIds } : {}),
              includeMentions,
              limit: 50,
              foldedCap: 10,
              ...(mode.remote ? { remote: mode.remote } : {}),
            };
            const current = rankEntitiesStatement(opts);
            const legacy = legacyRankEntitiesStatement(opts);
            const [curRows, legRows] = await Promise.all([
              engine.executeRaw<RankEntityRow>(current.text, current.params),
              engine.executeRaw<RankEntityRow>(legacy.text, legacy.params),
            ]);
            expect({ direction, mode: mode.label, includeMentions, rows: normalizeRows(curRows) })
              .toEqual({ direction, mode: mode.label, includeMentions, rows: normalizeRows(legRows) });
          }
        }
      }

      // Explicit ACL invariants on remote excludePrivate: true across all three parity sources.
      const remoteMulti = rankEntitiesStatement({
        direction: 'both',
        types: { types: ['person', 'company'], per_source: [] },
        sourceIds: [PARITY_MAIN, PARITY_OTHER, PARITY_ARCHIVED],
        includeMentions: false,
        limit: 50,
        foldedCap: 10,
        remote: { excludePrivate: true },
      });
      const remoteRows = normalizeRows(await engine.executeRaw<RankEntityRow>(remoteMulti.text, remoteMulti.params));
      const serialized = JSON.stringify(remoteRows);
      // Zero leakage of private, quarantined, archived, or deleted targets/hops.
      for (const forbidden of ['private-target', 'private-hop', 'secret-person', 'quarantined-person', 'private-canon', 'archived-person']) {
        expect(serialized).not.toContain(forbidden);
      }
      // When scoped to PARITY_MAIN alone, Bob's cross_origin link (origin=noteOther in PARITY_OTHER) is hidden alongside private/quarantined/archived/deleted origins.
      const remoteMain = rankEntitiesStatement({
        direction: 'both',
        types: { types: ['person', 'company'], per_source: [] },
        sourceIds: [PARITY_MAIN],
        includeMentions: false,
        limit: 50,
        foldedCap: 10,
        remote: { excludePrivate: true },
      });
      const remoteMainRows = normalizeRows(await engine.executeRaw<RankEntityRow>(remoteMain.text, remoteMain.params));
      expect(remoteMainRows.find(r => r.slug === 'people/bob-example')).toBeUndefined();
      // When PARITY_OTHER is also in scope, noteOther is readable so Bob gets that single cross_origin inbound edge (and none of the private/quarantined/archived/deleted ones).
      expect(remoteRows.find(r => r.slug === 'people/bob-example')?.inbound).toBe(1);
      // Mixed identity group (manual canonical + dedupe:confirm member) folds mixedMember into mixedCanon.
      expect(remoteRows.find(r => r.slug === 'people/mixed-canon' && r.source_id === PARITY_MAIN)?.inbound).toBe(1);
      expect(remoteRows.find(r => r.slug === 'people/mixed-member' && r.source_id === PARITY_OTHER)).toBeUndefined();
      // Stubs whose target or hop is hidden stay unfolded remotely.
      expect(remoteRows.find(r => r.slug === 'people/stub-to-private')?.inbound).toBe(1);
      expect(remoteRows.find(r => r.slug === 'people/stub-via-hidden-hop')?.inbound).toBe(1);
      // Member whose canonical is private stays unfolded remotely.
      expect(remoteRows.find(r => r.slug === 'people/member-of-priv-canon')?.inbound).toBe(1);
      // Confirmed dedupe folds aliceOther into alice; dedupe:auto folds widgetOther into widget; manual does not fold.
      const aliceRow = remoteRows.find(r => r.slug === 'people/alice-example' && r.source_id === PARITY_MAIN);
      expect(aliceRow).toBeDefined();
      expect(remoteRows.find(r => r.slug === 'people/alice-example' && r.source_id === PARITY_OTHER)).toBeUndefined();
      expect(remoteRows.find(r => r.slug === 'companies/widget-co' && r.source_id === PARITY_MAIN)?.inbound).toBe(1);
      expect(remoteRows.find(r => r.slug === 'companies/widget-co' && r.source_id === PARITY_OTHER)).toBeUndefined();
      expect(remoteRows.find(r => r.slug === 'people/bob-manual' && r.source_id === PARITY_OTHER)?.inbound).toBe(1);

      // Verify foldedCap truncation (cap=2) and zero cap (cap=0) preserve folded_total and match legacy semantics exactly.
      for (const foldedCap of [2, 0]) {
        const capOpts: RankEntitiesStatementOpts = {
          direction: 'in',
          types: { types: ['person', 'company'], per_source: [] },
          sourceIds: [PARITY_MAIN],
          includeMentions: false,
          limit: 50,
          foldedCap,
          remote: { excludePrivate: true },
        };
        const curStmt = rankEntitiesStatement(capOpts);
        const legStmt = legacyRankEntitiesStatement(capOpts);
        const [curCap, legCap] = await Promise.all([
          engine.executeRaw<RankEntityRow>(curStmt.text, curStmt.params),
          engine.executeRaw<RankEntityRow>(legStmt.text, legStmt.params),
        ]);
        expect(normalizeRows(curCap)).toEqual(normalizeRows(legCap));
      }

      // Verify exact 5-hop fold (MAX_RETIREMENT_HOPS) vs 6-hop cutoff parity against legacy recursive CTE.
      const hopSrc = 'parity-hop-src';
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ($1, $1, false) ON CONFLICT (id) DO NOTHING`, [hopSrc]);
      try {
        const insHop = async (slug: string, supersededBy?: string): Promise<number> => {
          const fm = supersededBy ? JSON.stringify({ canonical: false, superseded_by: supersededBy }) : '{}';
          const [r] = await engine.executeRaw<{ id: number }>(
            `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
             VALUES ($1, $2, 'person', $2, 'body', $3::text::jsonb) RETURNING id`,
            [hopSrc, slug, fm],
          );
          return Number(r!.id);
        };
        const srcNote = await insHop('notes/hop-driver');
        const live5 = await insHop('people/live-5hop');
        const h5 = await insHop('people/h5', 'people/live-5hop');
        const h4 = await insHop('people/h4', 'people/h5');
        const h3 = await insHop('people/h3', 'people/h4');
        const h2 = await insHop('people/h2', 'people/h3');
        const h1 = await insHop('people/h1', 'people/h2');
        void [live5, h5, h4, h3, h2];
        const live6 = await insHop('people/live-6hop');
        const g6 = await insHop('people/g6', 'people/live-6hop');
        const g5 = await insHop('people/g5', 'people/g6');
        const g4 = await insHop('people/g4', 'people/g5');
        const g3 = await insHop('people/g3', 'people/g4');
        const g2 = await insHop('people/g2', 'people/g3');
        const g1 = await insHop('people/g1', 'people/g2');
        void [live6, g6, g5, g4, g3, g2];
        await engine.executeRaw(
          `INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'references', 'markdown'), ($1, $3, 'references', 'markdown')`,
          [srcNote, h1, g1],
        );
        const hopOpts: RankEntitiesStatementOpts = {
          direction: 'in',
          types: { types: ['person'], per_source: [] },
          sourceIds: [hopSrc],
          includeMentions: false,
          limit: 20,
          foldedCap: 2,
          remote: { excludePrivate: true },
        };
        const curHop = rankEntitiesStatement(hopOpts);
        const legHop = legacyRankEntitiesStatement(hopOpts);
        const [curHopRows, legHopRows] = await Promise.all([
          engine.executeRaw<RankEntityRow>(curHop.text, curHop.params),
          engine.executeRaw<RankEntityRow>(legHop.text, legHop.params),
        ]);
        const normHop = normalizeRows(curHopRows);
        expect(normHop).toEqual(normalizeRows(legHopRows));
        // 5-hop chain folds h1..h5 into live-5hop (folded_total=5, capped at 2); 6-hop g1 stays unfolded.
        const row5 = normHop.find(r => r.slug === 'people/live-5hop');
        expect(row5?.inbound).toBe(1);
        expect(row5?.folded_total).toBe(5);
        expect((row5?.folded as unknown[])?.length).toBe(2);
        expect(normHop.find(r => r.slug === 'people/g1')?.inbound).toBe(1);
        expect(normHop.find(r => r.slug === 'people/live-6hop')).toBeUndefined();
      } finally {
        await engine.executeRaw(`DELETE FROM links WHERE from_page_id IN (SELECT id FROM pages WHERE source_id = $1) OR to_page_id IN (SELECT id FROM pages WHERE source_id = $1)`, [hopSrc]);
        await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [hopSrc]);
        await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [hopSrc]);
      }
    }, 60_000);
  });
}
