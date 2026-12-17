/**
 * The search and query ops took `limit` as given. In match: "keyword" the page
 * read asks for limit + 1 rows, so limit 2.5 sent LIMIT 3.5 and the database
 * refused it (22P02): over MCP the call failed with internal_error, "not a
 * caller mistake". A limit between 0 and 1 returned no rows where 0 returns
 * the default. Both ops now floor the limit, and one under 1 reads as unset,
 * as 0 and negative limits already do (#9921).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { callSearch, federatedMcpOpts, seedPage, walkKeyword } from '../helpers/keyword-paging-fixture.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const PAGES = Array.from({ length: 7 }, (_, i) => `notes/lantern-${i}`);

for (const kind of testBackends()) {
  describe(`search with a fractional limit (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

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
      for (const [i, slug] of PAGES.entries()) await seedPage(engine, slug, `Lantern note ${i}: the lantern audit is due.`);
    }, 180_000);

    afterAll(async () => {
      await close?.();
      resetGateway();
    });

    test('match: "keyword" with limit 2.5 lists every match once, two rows a page', async () => {
      const { pages, slugs } = await walkKeyword(engine, { query: 'lantern', limit: 2.5 }, false);
      expect(pages[0]!.rows).toHaveLength(2);
      expect(slugs.length).toBe(new Set(slugs).size);
      expect([...slugs].sort()).toEqual([...PAGES].sort());
    }, 60_000);

    test('a limit between 0 and 1 reads as unset, as 0 does', async () => {
      for (const match of ['keyword', 'hybrid']) {
        const zero = await callSearch(engine, { query: 'lantern', limit: 0, match }, false);
        const half = await callSearch(engine, { query: 'lantern', limit: 0.5, match }, false);
        expect({ match, slugs: half.rows.map(r => r.slug) }).toEqual({ match, slugs: zero.rows.map(r => r.slug) });
        expect(half.rows).toHaveLength(PAGES.length);
      }
    }, 60_000);

    test('query floors the limit too: 0.5 reads as unset, 2.5 returns two rows', async () => {
      const ctx = { engine, remote: false, config: {}, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
      const run = async (limit: number) => (await operationsByName.query!.handler(ctx, { query: 'lantern', limit, expand: false }) as Array<{ slug: string }>).map(r => r.slug);
      expect(await run(0.5)).toEqual(await run(0));
      expect(await run(0.5)).toHaveLength(PAGES.length);
      expect(await run(2.5)).toHaveLength(2);
    }, 60_000);

    test('over MCP, limit 2.5 with match: "keyword" returns two rows instead of internal_error', async () => {
      const res = await dispatchToolCall(engine, 'search', { query: 'lantern', limit: 2.5, match: 'keyword' }, federatedMcpOpts());
      expect(res.isError ?? false).toBe(false);
      expect(JSON.parse(res.content[0]!.text)).toHaveLength(2);
    }, 60_000);
  });
}
