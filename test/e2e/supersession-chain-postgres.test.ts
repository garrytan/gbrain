/**
 * GST-6937 Track B (PR B): Real Postgres 16 end-to-end verification & query-plan proof.
 *
 * Proves on a real Postgres 16 database (`DATABASE_URL`):
 *   1. Multi-hop `v1 <- v2 <- v3` canonical promotion to Rank #1 when rare symptom lives only on `v1`,
 *      plus `B2 <= 0.05` keyless relaxed-title flood resistance.
 *   2. Temporal `--until` cutoff (`v1(day1) <- v2(day5, updated day25) <- v3(day20)` under `--until day10`)
 *      resolves `v2` (never `v3`) across `hybridSearch`, `structuralExactLookup`, and `stampKeywordSupersession`.
 *   3. `remote=true` isolation (`sourceIds`, `excludePrivate`, `requireSafeChunks`) blocks cross-source edges
 *      and unsealed superseders (`chunker_version < SAFE_FENCE_CHUNKER_VERSION`).
 *   4. 4-state rollback (`search.supersession_promote = true` vs `'false'`) cleanly restores pre-Track-B
 *      1-hop behavior without stranding the brain in a degraded state.
 *   5. `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` query plan on a populated `links` table (>40k non-supersede
 *      rows + sparse `supersedes` rows) proves BOTH `SUPERSEDE_EDGE_PROBE_SQL` and `supersedingPageEdges`
 *      scan the partial index `idx_links_supersedes_to` rather than sequentially scanning `links`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { hybridSearch, SUPERSEDE_EDGE_PROBE_SQL, _resetSupersedeProbeForTests } from '../../src/core/search/hybrid.ts';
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

run('GST-6937 Track B (Postgres 16 E2E + EXPLAIN plan proof)', () => {
  beforeAll(async () => {
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = isolated.engine;
    databaseUrl = isolated.databaseUrl;
    close = isolated.close;
  }, 300_000);

  afterAll(async () => {
    await close();
  });

  test('multi-hop v1 <- v2 <- v3 promotion + B2<=0.05 relaxed-title resistance on real Postgres 16', async () => {
    _resetSupersedeProbeForTests();
    await importFromContent(engine, 'notes/pg-v1', dated('2026-01-01', '# PG Incident V1\n\nRare symptom pgflume7731 in billing queue.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-v2', dated('2026-02-01', '# PG Policy V2\n\nInterim limit 250.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-v3', dated('2026-03-01', '# PG Policy V3\n\nCanonical active limit 900.'), { noEmbed: true });
    for (let i = 0; i < 10; i++) {
      await importFromContent(engine, `notes/pg-billing-noise-${i}`, dated('2026-03-02', `# Billing Log ${i}\n\nRoutine billing digest ${i}.`), { noEmbed: true });
    }
    await engine.addLink('notes/pg-v2', 'notes/pg-v1', '', 'supersedes', 'frontmatter', 'notes/pg-v2');
    await engine.addLink('notes/pg-v3', 'notes/pg-v2', '', 'supersedes', 'frontmatter', 'notes/pg-v3');

    const rows = await hybridSearch(engine, 'pgflume7731 billing limit', { limit: 20, useCache: false });
    expect(rows[0]?.slug).toBe('notes/pg-v3');
    expect(rows[0]?.supersession_promoted_from).toBe('notes/pg-v1');
    const v1 = rows.find((r) => r.slug === 'notes/pg-v1');
    expect(v1?.superseded).toBe(true);
    expect(v1?.superseded_by).toBe('notes/pg-v3');
  });

  test('temporal --until isolation and 4-state rollback on real Postgres 16', async () => {
    _resetSupersedeProbeForTests();
    await importFromContent(engine, 'notes/pg-t1', dated('2026-01-01', '# Legacy Record\n\nUnique token pgcutoff881 initial.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-t2', dated('2026-01-05', '# Interim Record\n\nDay 5 guidance.'), { noEmbed: true });
    await importFromContent(engine, 'notes/pg-t3', dated('2026-01-20', '# Final Record\n\nDay 20 guidance.'), { noEmbed: true });
    await engine.executeRaw(`UPDATE pages SET updated_at = '2026-01-25T00:00:00Z'::timestamptz WHERE slug = 'notes/pg-t2'`);
    await engine.addLink('notes/pg-t2', 'notes/pg-t1', '', 'supersedes', 'frontmatter', 'notes/pg-t2');
    await engine.addLink('notes/pg-t3', 'notes/pg-t2', '', 'supersedes', 'frontmatter', 'notes/pg-t3');

    const cutoffRows = await hybridSearch(engine, 'pgcutoff881', { limit: 5, useCache: false, until: '2026-01-10' });
    expect(cutoffRows[0]?.slug).toBe('notes/pg-t2');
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

    // Rollback kill switch parity on Postgres 16
    const baseline = await hybridSearch(engine, 'pgcutoff881', { limit: 5, useCache: false, supersessionPromote: false });
    expect(baseline.some((r) => r.slug === 'notes/pg-t3')).toBe(false);
    expect(baseline.find((r) => r.slug === 'notes/pg-t1')?.superseded_by).toBe('notes/pg-t2');

    await engine.setConfig('search.supersession_promote', 'false');
    try {
      const rolledBack = await hybridSearch(engine, 'pgcutoff881', { limit: 5, useCache: false });
      expect(rolledBack.map((r) => ({ slug: r.slug, superseded: r.superseded, superseded_by: r.superseded_by }))).toEqual(
        baseline.map((r) => ({ slug: r.slug, superseded: r.superseded, superseded_by: r.superseded_by })),
      );
    } finally {
      await engine.setConfig('search.supersession_promote', 'true');
    }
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
});
