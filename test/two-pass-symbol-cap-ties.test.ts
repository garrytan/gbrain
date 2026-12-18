/**
 * Code-symbol expansion keeps at most 50 chunks that define a symbol; it keeps the 50 oldest, on
 * the --near-symbol lookup and on the walk over an unresolved edge, scoped to a source or not.
 * Fails when: a capped lookup has no ORDER BY and LIMIT keeps whichever chunks the scan reaches
 * first, so the same query expands to different code after an unrelated row update.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { expandAnchors } from '../src/core/search/two-pass.ts';
import type { SearchResult } from '../src/core/types.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SYMBOL = 'Acme.render';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: code-symbol expansion over more definitions than the cap`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let oldest: number[] = []; let caller = 0;
    const near = async (sourceId?: string) => (await expandAnchors(engine, [], { nearSymbol: SYMBOL, ...(sourceId ? { sourceId } : {}) })).map(c => c.chunk_id);
    const walked = async (sourceId?: string) => (await expandAnchors(engine, [{ chunk_id: caller, score: 1 } as SearchResult], { walkDepth: 1, ...(sourceId ? { sourceId } : {}) }))
      .filter(c => c.hop === 1).map(c => c.chunk_id);
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.putPage('code/acme', { type: 'code', title: 'acme', compiled_truth: 'synthetic', frontmatter: {} });
      const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'code/acme'`);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, symbol_name_qualified)
        SELECT $1::int, n, 'definition ' || n, 'compiled_truth', $2 FROM generate_series(1, 130) AS n`, [Number(page!.id), SYMBOL]);
      const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
        VALUES ($1::int, 500, 'caller', 'compiled_truth') RETURNING id`, [Number(page!.id)]);
      caller = Number(row!.id);
      await engine.addCodeEdges([{ from_chunk_id: caller, from_symbol_qualified: 'Example.main', to_symbol_qualified: SYMBOL, edge_type: 'calls' }]);
      oldest = (await engine.executeRaw<{ id: number }>(`SELECT id FROM content_chunks WHERE symbol_name_qualified = $1 ORDER BY id LIMIT 50`, [SYMBOL])).map(c => Number(c.id));
      // Move the oldest definitions to the end of the heap.
      await engine.executeRaw(`UPDATE content_chunks SET chunk_text = chunk_text WHERE id = ANY($1::int[])`, [oldest.slice(0, 30)]);
    }, 120_000);
    afterAll(async () => { await close(); });

    test('--near-symbol, every source', async () => {
      expect(await near()).toEqual(oldest);
    });

    test('--near-symbol, one source', async () => {
      expect(await near('default')).toEqual(oldest);
    });

    test('unresolved edge, every source', async () => {
      expect(await walked()).toEqual(oldest);
    });

    test('unresolved edge, one source', async () => {
      expect(await walked('default')).toEqual(oldest);
    });
  });
}
