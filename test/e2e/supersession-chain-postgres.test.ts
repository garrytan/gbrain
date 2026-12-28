/**
 * Superseded marks on a real Postgres (`DATABASE_URL`):
 *   1. hybrid search names the page one hop on.
 *   2. `--until` never names a page written after it, in hybrid search, exact lookup or keyword rows.
 *   3. A remote caller sees no replacement from another source, and none that is unsealed.
 *   4. The edge probe and `supersedingPageEdges` read `idx_links_supersedes_to` on more than 40k links.
 *   5. A replacement the caller cannot read leaves the answer as it was; an anchored gather keeps its window.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { hybridSearch, SUPERSEDE_EDGE_PROBE_SQL, _resetSupersedeProbeForTests } from '../../src/core/search/hybrid.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { runGather } from '../../src/core/think/gather.ts';
import { structuralExactLookup } from '../../src/core/search/exact-lookup.ts';
import { stampKeywordSupersession } from '../../src/core/search/supersession-chain.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { seedPage } from '../helpers/keyword-paging-fixture.ts';

const run = process.env.DATABASE_URL ? describe : describe.skip;

let engine: PostgresEngine;
let databaseUrl = '';
let close: () => Promise<void> = async () => {};

interface PlanNode {
  'Node Type': string;
  'Index Name'?: string;
  'Relation Name'?: string;
  Plans?: PlanNode[];
}
const flattenPlan = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flattenPlan)];

const dated = (date: string, body: string) => `---\ndate: ${date}\n---\n${body}`;

run('superseded marks (Postgres)', () => {
  beforeAll(async () => {
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = isolated.engine;
    databaseUrl = isolated.databaseUrl;
    close = isolated.close;
  }, 300_000);

  afterAll(async () => {
    await close();
  });

  test('v1 <- v2 <- v3: hybrid search names the page one hop on', async () => {
    _resetSupersedeProbeForTests();
    await importFromContent(engine, 'notes/pg-v1', dated('2026-01-01', '# PG Incident V1\n\nRare symptom pgflume7731 in billing queue.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-v2', dated('2026-02-01', '# PG Policy V2\n\nInterim limit 250.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-v3', dated('2026-03-01', '# PG Policy V3\n\nCanonical active limit 900.'), { noEmbed: true });
    await engine.addLink('notes/pg-v2', 'notes/pg-v1', '', 'supersedes', 'frontmatter', 'notes/pg-v2');
    await engine.addLink('notes/pg-v3', 'notes/pg-v2', '', 'supersedes', 'frontmatter', 'notes/pg-v3');

    const rows = await hybridSearch(engine, 'pgflume7731', { limit: 20, useCache: false });
    expect(rows.some((r) => r.slug === 'notes/pg-v3')).toBe(false);
    expect(rows.find((r) => r.slug === 'notes/pg-v1')?.superseded_by).toBe('notes/pg-v2');
  });

  test('--until never names a later page', async () => {
    _resetSupersedeProbeForTests();
    await importFromContent(engine, 'notes/pg-t1', dated('2026-01-01', '# Legacy Record\n\nUnique token pgcutoff881 initial.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-t2', dated('2026-01-05', '# Interim Record\n\nDay 5 guidance.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-t3', dated('2026-01-20', '# Final Record\n\nDay 20 guidance.'), { noEmbed: true });
    await engine.executeRaw(`UPDATE pages SET updated_at = '2026-01-25T00:00:00Z'::timestamptz WHERE slug = 'notes/pg-t2'`);
    await engine.addLink('notes/pg-t2', 'notes/pg-t1', '', 'supersedes', 'frontmatter', 'notes/pg-t2');
    await engine.addLink('notes/pg-t3', 'notes/pg-t2', '', 'supersedes', 'frontmatter', 'notes/pg-t3');

    const cutoffRows = await hybridSearch(engine, 'pgcutoff881', { limit: 5, useCache: false, until: '2026-01-10' });
    expect(cutoffRows.some((r) => r.slug === 'notes/pg-t3')).toBe(false);
    expect(cutoffRows.find((r) => r.slug === 'notes/pg-t1')?.superseded_by).toBe('notes/pg-t2');

    const exactV2 = await structuralExactLookup(engine, 'notes/pg-t2', {
      sourceId: 'default',
      beforeDate: '2026-01-11T00:00:00.000Z',
      beforeDateInclusive: false,
    });
    expect(exactV2.map((h) => h.slug)).toEqual(['notes/pg-t2']);

    const kwRows = await engine.searchKeyword('pgcutoff881', { limit: 5 });
    await stampKeywordSupersession(engine, kwRows, {
      sourceId: 'default',
      beforeDate: '2026-01-11T00:00:00.000Z',
      beforeDateInclusive: false,
    });
    expect(kwRows[0]?.superseded).toBe(true);
    expect(kwRows[0]?.superseded_by).toBe('notes/pg-t2');
  });

  test('remote=true isolation blocks cross-source and unsealed superseders on real Postgres 16', async () => {
    _resetSupersedeProbeForTests();
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('pg_src_a', 'pg_src_a'), ('pg_src_b', 'pg_src_b') ON CONFLICT DO NOTHING`);
    await importFromContent(engine, 'notes/pg-iso-v1', '# Alpha Entry\n\nUnique token pgzircon441.', { sourceId: 'pg_src_a', noEmbed: true });
    await importFromContent(engine, 'notes/pg-iso-cross', '# Beta Entry\n\nOther source replacement.', { sourceId: 'pg_src_b', noEmbed: true });
    await importFromContent(engine, 'notes/pg-iso-unsealed', '# Gamma Entry\n\nUnsealed replacement.', { sourceId: 'pg_src_a', noEmbed: true });
    await engine.executeRaw(`UPDATE pages SET chunker_version = 0 WHERE slug = 'notes/pg-iso-unsealed' AND source_id = 'pg_src_a'`);
    await engine.addLink('notes/pg-iso-cross', 'notes/pg-iso-v1', '', 'supersedes', 'frontmatter', 'notes/pg-iso-cross', undefined, { fromSourceId: 'pg_src_b', toSourceId: 'pg_src_a' });
    await engine.addLink('notes/pg-iso-unsealed', 'notes/pg-iso-v1', '', 'supersedes', 'frontmatter', 'notes/pg-iso-unsealed', undefined, { fromSourceId: 'pg_src_a', toSourceId: 'pg_src_a' });

    const rows = await hybridSearch(engine, 'pgzircon441', {
      limit: 5,
      useCache: false,
      sourceIds: ['pg_src_a', 'pg_src_b'],
      excludePrivate: true,
      requireSafeChunks: true,
    });
    expect(rows.map((r) => r.slug)).toEqual(['notes/pg-iso-v1']);
    expect(rows[0]?.superseded).toBeUndefined();
  });

  test('EXPLAIN (ANALYZE, BUFFERS) proves idx_links_supersedes_to partial index scan on >40k links rows', async () => {
    for (let i = 0; i < 40; i++) await seedPage(engine, `notes/plan-ledger-${i}`, `Plan ledger ${i}.`);
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
      SELECT f.id, t.id, ty, 'p' || s FROM pages f, pages t, unnest(ARRAY['mentions', 'relates_to', 'works_at']) AS ty, generate_series(1, 10) AS s
       WHERE f.slug LIKE 'notes/plan-ledger-%' AND t.slug LIKE 'notes/plan-ledger-%' AND f.id <> t.id`);
    await engine.executeRaw('ANALYZE links');
    await engine.executeRaw('ANALYZE pages');

    const sql = postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
    try {
      const [{ n }] = await sql.unsafe('SELECT count(*)::int AS n FROM links') as Array<{ n: number }>;
      expect(Number(n)).toBeGreaterThan(40_000);

      const probePlan = await sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${SUPERSEDE_EDGE_PROBE_SQL}`) as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
      const probeNodes = flattenPlan(probePlan[0]!['QUERY PLAN'][0]!.Plan);
      expect(probeNodes.some((node) => /^Index (Only )?Scan$/.test(node['Node Type']) && node['Index Name'] === 'idx_links_supersedes_to')).toBe(true);

      const [{ id: targetId }] = await sql.unsafe(`SELECT id FROM pages WHERE slug = 'notes/pg-v1' LIMIT 1`) as Array<{ id: number }>;
      const edgeSql = `SELECT DISTINCT l.to_page_id, l.from_page_id, pf.slug AS by_slug, pf.source_id,
           l.link_source, l.origin_page_id, pf.effective_date, pf.updated_at, pf.created_at,
           pf.trust_tier AS from_trust_tier, pt.trust_tier AS to_trust_tier
         FROM links l
         JOIN pages pf ON pf.id = l.from_page_id
         JOIN pages pt ON pt.id = l.to_page_id
        WHERE l.link_type = 'supersedes'
          AND l.from_page_id <> l.to_page_id
          AND pf.deleted_at IS NULL
          AND pf.source_id = pt.source_id
          AND l.to_page_id = ANY(ARRAY[${Number(targetId)}]::bigint[])
        ORDER BY l.to_page_id, pf.slug, l.from_page_id`;
      const edgePlan = await sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${edgeSql}`) as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
      const edgeNodes = flattenPlan(edgePlan[0]!['QUERY PLAN'][0]!.Plan);
      expect(edgeNodes.some((node) => /Index/.test(node['Node Type']) && node['Index Name'] === 'idx_links_supersedes_to')).toBe(true);
      expect(edgeNodes.some((node) => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'links')).toBe(false);
    } finally {
      await sql.end();
    }
  });

  test('a replacement the caller cannot read changes nothing in the answer', async () => {
    _resetSupersedeProbeForTests();
    await importFromContent(engine, 'notes/pg-acl-orig', dated('2026-01-01', '# Public PG Rule\n\nToken pgacl909 timeout is 15s.'), { noEmbed: true });
    const pgPrePriv = await withCallerAccess({ identity: ['member:bob'] }, () =>
      hybridSearch(engine, 'pgacl909 timeout', { limit: 5, excludePrivate: true, requireSafeChunks: true, useCache: false, _embeddingOptedOut: true }),
    );
    await importFromContent(engine, 'notes/pg-acl-priv', '---\ndate: 2026-01-10\nreadable_by:\n  - member:alice\n---\n# Secret PG Override\n\nTimeout is 999s.', { noEmbed: true });
    await engine.addLink('notes/pg-acl-priv', 'notes/pg-acl-orig', '', 'supersedes', 'frontmatter', 'notes/pg-acl-priv');
    _resetSupersedeProbeForTests();
    const pgPostPriv = await withCallerAccess({ identity: ['member:bob'] }, () =>
      hybridSearch(engine, 'pgacl909 timeout', { limit: 5, excludePrivate: true, requireSafeChunks: true, useCache: false, _embeddingOptedOut: true }),
    );
    expect(pgPostPriv).toEqual(pgPrePriv);
    expect(JSON.stringify(pgPostPriv)).not.toContain('pg-acl-priv');
  });

  test('gather with an anchor older than --since still reaches the pages inside the window', async () => {
    await importFromContent(engine, 'people/pg-anchor-lead', dated('2025-01-10', '# PG Lead\n\nCreated in 2025.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-old-2025', dated('2025-02-01', '# Old 2025\n\nOld note.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-win-2026', dated('2026-06-15', '# June 2026\n\nIn-window update.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-fut-2026', dated('2026-08-20', '# Aug 2026\n\nPost-cutoff future update.'), { noEmbed: true });
    await engine.addLink('people/pg-anchor-lead', 'notes/pg-old-2025', '', 'related', 'markdown', 'notes/pg-old-2025');
    await engine.addLink('people/pg-anchor-lead', 'notes/pg-win-2026', '', 'related', 'markdown', 'notes/pg-win-2026');
    await engine.addLink('people/pg-anchor-lead', 'notes/pg-fut-2026', '', 'related', 'markdown', 'notes/pg-fut-2026');

    const pgGather = await runGather(engine, {
      question: 'PG Lead updates',
      anchor: 'people/pg-anchor-lead',
      since: '2026-06-01',
      until: '2026-06-30',
      windowSource: 'caller',
      remote: false,
    });
    expect(pgGather.warnings).not.toContain('ANCHOR_PAGE_NOT_FOUND');
    expect(pgGather.graphSlugs).toContain('people/pg-anchor-lead');
    expect(pgGather.graphSlugs).toContain('notes/pg-win-2026');
    expect(pgGather.graphSlugs).not.toContain('notes/pg-old-2025');
    expect(pgGather.graphSlugs).not.toContain('notes/pg-fut-2026');
  });
});
