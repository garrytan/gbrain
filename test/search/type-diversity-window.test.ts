/**
 * Dedup layer 3 (no page type over 60% of the results) ran on the whole
 * candidate pool, where every row of the other types is already kept. When the
 * pool fits in the rows the caller shows, a dropped row lets no other type in:
 * it is simply missing. 11 pages match "kubernetes", 10 of them meetings;
 * search and recall returned 8 at limit 20 and offset 8 returned none, so three
 * matching meetings were on no page. With search.mcp_keyword_only the cap ran
 * on each engine page, and the meeting it dropped was skipped by the next offset.
 *
 * dedupResults now takes the caller's window (offset + limit) and drops at most
 * `pool - window` over-cap rows, the lowest-scored first.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { dedupResults } from '../../src/core/search/dedup.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

function row(slug: string, type: string, score: number, id: number): SearchResult {
  return {
    slug, page_id: id, title: slug, type: type as SearchResult['type'], source_id: 'default',
    chunk_text: `${slug} distinct words ${id}`, chunk_source: 'compiled_truth', chunk_id: id, chunk_index: 0, score, stale: false,
  };
}

describe('dedupResults type layer with the caller window', () => {
  // 10 meetings and one person, all matching; the person ranks fifth.
  const pool = (): SearchResult[] => [
    ...Array.from({ length: 4 }, (_, i) => row(`meetings/m${i}`, 'meeting', 1 - i * 0.01, i + 1)),
    row('people/alice-example', 'person', 0.955, 100),
    ...Array.from({ length: 6 }, (_, i) => row(`meetings/m${i + 4}`, 'meeting', 0.95 - i * 0.01, i + 5)),
  ];

  test('a pool that fits in the window keeps every match', () => {
    expect(dedupResults(pool(), { window: 20 }).map(r => r.slug).sort()).toEqual(pool().map(r => r.slug).sort());
    expect(dedupResults(pool(), { window: 11 })).toHaveLength(11);
  });

  test('a pool larger than the window drops only the lowest over-cap rows down to the window', () => {
    // 11 rows, cap ceil(11 * 0.6) = 7 meetings: 3 over the cap, room for 1 drop above a window of 10.
    const out = dedupResults(pool(), { window: 10 }).map(r => r.slug);
    expect(out).toHaveLength(10);
    expect(out).toContain('people/alice-example');
    expect(out).not.toContain('meetings/m9');
    expect(out).toContain('meetings/m8');
  });

  test('with room for every over-cap row, the cap applies as before', () => {
    expect(dedupResults(pool(), { window: 5 }).map(r => r.slug)).toEqual(dedupResults(pool()).map(r => r.slug));
    expect(dedupResults(pool())).toHaveLength(8);
  });
});

for (const kind of testBackends()) {
  describe(`type cap never shortens a search page (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let ctx: OperationContext;
    const MEETINGS = Array.from({ length: 10 }, (_, i) => `meetings/sync-${i}`);
    const PERSON = 'people/alice-example';
    const ALL = [PERSON, ...MEETINGS].sort();

    beforeAll(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      // The person page is written first, so in keyword order it shares the first engine page with meetings.
      const seed = async (slug: string, type: string, title: string, text: string) => {
        await engine.putPage(slug, { type, title, compiled_truth: text });
        await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' }]);
      };
      await seed(PERSON, 'person', 'Alice Example', 'Alice Example owns the kubernetes upgrade plan.');
      for (const [i, slug] of MEETINGS.entries()) {
        await seed(slug, 'meeting', `Weekly sync ${i}`, `Weekly sync ${i}: the kubernetes upgrade plan moved forward.`);
      }
      ctx = { engine, remote: false, config: { engine: kind }, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    }, 180_000);

    afterAll(async () => {
      await close?.();
      resetGateway();
    });

    const slugs = (rows: unknown) => ((Array.isArray(rows) ? rows : (rows as { results?: unknown[] })?.results ?? []) as SearchResult[]).map(r => r.slug);

    test('keyless hybrid search returns all 11 matching pages at limit 20', async () => {
      const rows = await hybridSearch(engine, 'kubernetes', { limit: 20, expansion: false, useCache: false });
      expect([...new Set(slugs(rows))].sort()).toEqual(ALL);
    }, 60_000);

    test('keyless hybrid search pages of 5 list every match once', async () => {
      const seen: string[] = [];
      for (const offset of [0, 5, 10]) seen.push(...slugs(await hybridSearch(engine, 'kubernetes', { limit: 5, offset, expansion: false, useCache: false })));
      expect(seen.length).toBe(new Set(seen).size);
      expect([...seen].sort()).toEqual(ALL);
    }, 60_000);

    test('the search operation returns all 11 at limit 20', async () => {
      expect([...new Set(slugs(await operationsByName.search!.handler(ctx, { query: 'kubernetes', limit: 20 })))].sort()).toEqual(ALL);
    }, 60_000);

    test('keyless recall returns all 11 matching pages', async () => {
      const res = await operationsByName.recall!.handler(ctx, { query: 'kubernetes', budget_tokens: 4000 }) as { results?: SearchResult[] };
      expect([...new Set(slugs(res.results))].sort()).toEqual(ALL);
    }, 60_000);

    test('with search.mcp_keyword_only, offset pages of 5 list every match once', async () => {
      await engine.setConfig('search.mcp_keyword_only', 'true');
      try {
        const seen: string[] = [];
        for (const offset of [0, 5, 10]) seen.push(...slugs(await operationsByName.search!.handler(ctx, { query: 'kubernetes', limit: 5, offset })));
        expect(seen.length).toBe(new Set(seen).size);
        expect([...seen].sort()).toEqual(ALL);
      } finally {
        await engine.setConfig('search.mcp_keyword_only', 'false');
      }
    }, 60_000);
  });
}
