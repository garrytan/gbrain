/**
 * The chunk-driven keyword statements (the Postgres keyword arm, the
 * `keyword_total` count and the `match: "keyword"` page query) check each
 * matching chunk's page in a LATERAL probe by primary key. Two parts of that
 * check do not depend on the page: which sources are live, and, on a brain
 * with no page awaiting re-derivation, that `needs_rederive` marks nothing.
 * Both ran inside the probe, so a word matching many chunks joined the same
 * `sources` row and probed the same empty table once per match: 4 of the probe's
 * 7 buffers per match.
 *
 * Pinned on the executed plans: with many matching pages, `sources` and
 * `needs_rederive` are read a fixed number of times. The rows are pinned too:
 * a page of an archived source stays out, and a page marked in
 * `needs_rederive` leaves and comes back with its mark.
 *
 * The once-per-statement reads need an index path too: these statements run
 * with `enable_seqscan = off`, where a read that can only scan sequentially
 * costs 1e10 and puts a rare word's count over `jit_above_cost`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { buildKeywordCountStatement, buildKeywordPagesStatement } from '../../src/core/search/keyword-statement.ts';
import type { SearchOpts } from '../../src/core/types.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

type PlanNode = { 'Node Type': string; 'Relation Name'?: string; 'Actual Loops'?: number; Plans?: PlanNode[] };
const scansSequentially = (node: PlanNode, relation: string) => planNodes(node).some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === relation);
const planNodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(planNodes)];

const TERM = 'zorvantik';
const PAGES = 300;
const CHUNKS_PER_PAGE = 2;
/** More than any uncorrelated read of the table in one statement, far below one read per matching page. */
const FIXED_READS = 8;
const callers: Array<[string, SearchOpts]> = [
  ['owner', {}],
  ['remote', { excludePrivate: true, requireSafeChunks: true }],
];
type Statement = { sql: string; params: unknown[] };

for (const kind of testBackends()) {
  describe(`keyword page probes read sources and needs_rederive once per statement (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('probe-archived', 'Probe archived', true)`);
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        SELECT 'probe/p-' || i, 'default', 'note', 'p' || i, 'x', '00000000-0000-4000-8000-000000000001'::uuid,
          '00000000-0000-4000-8000-000000000001'::uuid, 99 FROM generate_series(1, ${PAGES}) i`);
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        VALUES ('probe/archived', 'probe-archived', 'note', 'archived', 'x', '00000000-0000-4000-8000-000000000001'::uuid,
          '00000000-0000-4000-8000-000000000001'::uuid, 99)`);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
        SELECT p.id, c, '${TERM} planning review ' || p.id || '-' || c, 'compiled_truth'
        FROM pages p CROSS JOIN generate_series(0, ${CHUNKS_PER_PAGE - 1}) c WHERE p.slug LIKE 'probe/%'`);
      await engine.executeRaw('ANALYZE sources');
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE content_chunks');
      await engine.executeRaw('ANALYZE needs_rederive');
    }, 180_000);
    afterAll(async () => { await close?.(); });

    async function loopsByRelation(statement: Statement): Promise<Record<string, number>> {
      const rows = await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL enable_seqscan = off');
        return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.sql}`, statement.params);
      });
      const loops: Record<string, number> = {};
      for (const node of planNodes(rows[0]!['QUERY PLAN'][0]!.Plan)) {
        const relation = node['Relation Name'];
        if (relation) loops[relation] = (loops[relation] ?? 0) + (node['Actual Loops'] ?? 0);
      }
      return loops;
    }

    async function armStatement(opts: SearchOpts): Promise<Statement> {
      const target = engine as unknown as Record<string, any>;
      const original = target.withScopedReadTransaction;
      let captured: Statement | undefined;
      target.withScopedReadTransaction = function (ids: unknown, id: unknown, callback: (tx: any) => unknown, txOpts: any) {
        return original.call(this, ids, id, (tx: any) => callback(new Proxy(tx, {
          get(t, prop, receiver) {
            if (prop !== 'unsafe') return Reflect.get(t, prop, receiver);
            return (sql: string, params: unknown[]) => {
              if (!captured && sql.includes('WITH ranked_chunks AS')) captured = { sql, params: [...params] };
              return t.unsafe(sql, params);
            };
          },
        })), txOpts);
      };
      try {
        await (engine as PostgresEngine).searchKeyword(TERM, { limit: 10, ...opts });
      } finally {
        target.withScopedReadTransaction = original;
      }
      return captured!;
    }

    function expectFixedReads(loops: Record<string, number>): void {
      expect(loops.pages ?? 0).toBeGreaterThanOrEqual(PAGES);
      expect(loops.sources ?? 0).toBeLessThanOrEqual(FIXED_READS);
      expect(loops.needs_rederive ?? 0).toBeLessThanOrEqual(FIXED_READS);
    }

    if (kind === 'postgres') {
      test('the live source ids and the re-derivation check are read through an index', async () => {
        for (const statement of [buildKeywordCountStatement(TERM, {})!, buildKeywordPagesStatement(TERM, {}, { limit: 10 })!]) {
          const rows = await engine.transaction(async tx => {
            await tx.executeRaw('SET LOCAL enable_seqscan = off');
            return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (FORMAT JSON) ${statement.sql}`, statement.params);
          });
          const plan = rows[0]!['QUERY PLAN'][0]!.Plan;
          expect(scansSequentially(plan, 'sources')).toBe(false);
          expect(scansSequentially(plan, 'needs_rederive')).toBe(false);
        }
      });
    }

    for (const [caller, opts] of callers) {
      test(`keyword_total count (${caller})`, async () => {
        expectFixedReads(await loopsByRelation(buildKeywordCountStatement(TERM, opts)!));
      });

      test(`match: keyword page query (${caller})`, async () => {
        expectFixedReads(await loopsByRelation(buildKeywordPagesStatement(TERM, opts, { limit: 10 })!));
      });

      if (kind === 'postgres') {
        test(`keyword arm (${caller})`, async () => {
          expectFixedReads(await loopsByRelation(await armStatement(opts)));
        });
      }

      test(`archived and re-derivation-marked pages stay out (${caller})`, async () => {
        const read = async () => ({
          total: await engine.countKeywordPages(TERM, opts),
          pages: (await engine.searchKeywordPages(TERM, opts, { limit: PAGES + 10 })).map(r => r.slug).sort(),
        });
        const all = await read();
        expect(all.total).toBe(PAGES);
        expect(all.pages.length).toBe(PAGES);
        expect(all.pages).not.toContain('probe/archived');

        await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason)
          SELECT 'pages', id::text, 'default', 'test' FROM pages WHERE slug = 'probe/p-7'`);
        try {
          const marked = await read();
          expect(marked.total).toBe(PAGES - 1);
          expect(marked.pages).toEqual(all.pages.filter(slug => slug !== 'probe/p-7'));
          if (kind === 'postgres') {
            const arm = await engine.searchKeyword(TERM, { limit: 100, ...opts });
            expect(arm.length).toBeGreaterThan(0);
            expect(arm.map(r => r.slug)).not.toContain('probe/p-7');
            expect(arm.map(r => r.slug)).not.toContain('probe/archived');
          }
        } finally {
          await engine.executeRaw(`DELETE FROM needs_rederive WHERE reason = 'test'`);
        }
        expect(await read()).toEqual(all);
      });
    }
  });
}
