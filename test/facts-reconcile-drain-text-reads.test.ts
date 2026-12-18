/**
 * extract_facts settles the due pages that hold no Facts fence in one statement, on every cycle. Whether a page holds a
 * fence is a match against its text, so the statement must read the text of due pages only: it used to read the text
 * of every live page of the source, and probe `facts` for each, to find that nothing had changed.
 *
 * The bodies here are stored out of line, so reading one costs buffers that EXPLAIN (ANALYZE, BUFFERS) counts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { selectFactsReconcileDrain, type EngineRawRead } from '../src/core/engine-sql/facts-purge.ts';
import { FACTS_FENCE_BEGIN } from '../src/core/facts-fence.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SOURCE = 'drain-text-reads';
const PAGES = 150;
const slugOf = (n: number) => `notes/example-${n}`;

type Plan = { 'Shared Hit Blocks': number; 'Shared Read Blocks': number };

for (const backend of testBackends()) {
  describe(`facts reconcile drain (${backend})`, () => {
    let engine: BrainEngine;

    async function clear(): Promise<void> {
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [SOURCE]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [SOURCE]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [SOURCE]);
    }

    beforeAll(async () => {
      if (backend === 'postgres') {
        const postgres = new PostgresEngine();
        await postgres.connect({ database_url: requirePostgresTestDatabase(), poolSize: 3 });
        engine = postgres;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        engine = pglite;
      }
      await engine.initSchema();
    }, 180_000);

    afterAll(async () => { await engine.disconnect(); });

    beforeEach(async () => {
      await clear();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [SOURCE]);
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline)
         SELECT $1, 'notes/example-' || n, 'note', 'Example ' || n,
                (SELECT string_agg(md5(n::text || ':' || i::text), ' ') FROM generate_series(1, 2800) i), ''
           FROM generate_series(1, $2::int) n`,
        [SOURCE, PAGES]);
      await engine.executeRaw(
        `INSERT INTO page_facts_reconcile (page_id, reconciled_revision, reconciled_at, outcome, attempted_revision, attempted_at)
         SELECT id, knowledge_revision, now(), 'complete', knowledge_revision, now() FROM pages WHERE source_id = $1`,
        [SOURCE]);
      // With statistics the join that finds due pages costs a few buffers, so what the assertions count is text.
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE page_facts_reconcile');
    }, 120_000);

    afterEach(clear);

    const change = (n: number, column: 'compiled_truth' | 'timeline' = 'compiled_truth', text = 'Edited.') => engine.executeRaw(
      `UPDATE pages SET ${column} = ${column} || ' ' || $3, knowledge_revision = gen_random_uuid() WHERE source_id = $1 AND slug = $2`,
      [SOURCE, slugOf(n), text]);

    const buffersOf = async (text: string, params: unknown[]): Promise<number> => {
      const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, params);
      const raw = row!['QUERY PLAN'];
      const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: Plan }>;
      return plan[0]!.Plan['Shared Hit Blocks'] + plan[0]!.Plan['Shared Read Blocks'];
    };

    /** Runs the drain selection, its settling statement under EXPLAIN ANALYZE, and returns that statement's buffers and the slugs left to reconcile. */
    async function drain() {
      let settleBuffers = -1;
      const raw = (async (text: string, params: unknown[] = []) => {
        if (!text.startsWith('INSERT')) return engine.executeRaw(text, params);
        settleBuffers = await buffersOf(text, params);
        return [];
      }) as unknown as EngineRawRead;
      const slugs = await selectFactsReconcileDrain(raw, SOURCE, 250);
      return { slugs, settleBuffers };
    }

    /** Buffers it takes to match the fence marker against the text of every page. */
    const everyText = () => buffersOf(
      'SELECT count(*) FROM pages WHERE source_id = $1 AND compiled_truth NOT LIKE $2', [SOURCE, `%${FACTS_FENCE_BEGIN}%`]);

    test('nothing changed: no page text is read', async () => {
      const all = await everyText();
      expect(all).toBeGreaterThan(PAGES * 3);
      const { slugs, settleBuffers } = await drain();
      expect(slugs).toEqual([]);
      expect(settleBuffers).toBeGreaterThanOrEqual(0);
      expect(settleBuffers).toBeLessThan(all / 4);
    }, 120_000);

    test('three pages changed: only their text is read, and they are settled', async () => {
      for (const n of [7, 70, 140]) await change(n);
      const all = await everyText();
      const { slugs, settleBuffers } = await drain();
      expect(slugs).toEqual([]);
      expect(settleBuffers).toBeLessThan(all / 4);
      const settled = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM pages p JOIN page_facts_reconcile r ON r.page_id = p.id
          WHERE p.source_id = $1 AND r.outcome = 'complete' AND r.reconciled_revision = p.knowledge_revision`, [SOURCE]);
      expect(settled[0]!.n).toBe(PAGES);
    }, 120_000);

    test('changed pages that hold or own a fence are left for the reconcile', async () => {
      await change(1, 'compiled_truth', FACTS_FENCE_BEGIN);
      await change(2, 'timeline', FACTS_FENCE_BEGIN);
      await change(3);
      await engine.executeRaw(
        `INSERT INTO facts (source_id, fact, kind, source, source_markdown_slug, row_num) VALUES ($1, 'Example claim', 'fact', 'test', $2, 1)`,
        [SOURCE, slugOf(3)]);
      await change(4);
      expect((await drain()).slugs.sort()).toEqual([slugOf(1), slugOf(2), slugOf(3)]);
    }, 120_000);

    test('a page with no reconcile row is due', async () => {
      await engine.executeRaw(
        `DELETE FROM page_facts_reconcile WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]))`,
        [SOURCE, [slugOf(5), slugOf(6)]]);
      await engine.executeRaw(`UPDATE pages SET compiled_truth = $3 WHERE source_id = $1 AND slug = $2`, [SOURCE, slugOf(6), FACTS_FENCE_BEGIN]);
      expect((await drain()).slugs).toEqual([slugOf(6)]);
    }, 120_000);
  });
}
