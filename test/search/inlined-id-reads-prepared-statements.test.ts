/**
 * getAdjacencyBoosts and relationalChainHop write their page ids into the SQL text. On
 * Postgres a prepared statement is cached per text, per connection, for the connection's
 * life, so running them prepared kept one statement for every distinct result set a
 * long-running server had ever searched, in the client and in the backend. They must
 * leave no statement behind. PGLite runs unnamed statements and pins the same contract.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

const PREFIX = 'notes/inlined-id-reads-';
const CALLS = 40;

for (const backend of testBackends()) {
  describe(`reads with page ids in their SQL text (${backend})`, () => {
    let engine: BrainEngine;
    let ids: number[] = [];

    beforeAll(async () => {
      if (backend === 'postgres') {
        const postgres = new PostgresEngine();
        // One connection: pg_prepared_statements answers for the session that asks.
        await postgres.connect({ database_url: requirePostgresTestDatabase(), poolSize: 1 });
        engine = postgres;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        engine = pglite;
      }
      await engine.initSchema();
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE $1`, [`${PREFIX}%`]);
      ids = (await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth)
         SELECT 'default', $1::text || g, 'note', 'Status report ' || g, 'Project plan ' || g FROM generate_series(1, 3) g
         RETURNING id`, [PREFIX])).map(row => Number(row.id)).sort((a, b) => a - b);
      await engine.executeRaw(
        `INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
         VALUES ($1, $2, 'relates_to', 'manual'), ($1, $3, 'relates_to', 'manual'), ($2, $3, 'relates_to', 'manual')`, ids);
    }, 180_000);

    afterAll(async () => {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE $1`, [`${PREFIX}%`]);
      await engine.disconnect();
    });

    const preparedStatements = async () =>
      Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pg_prepared_statements'))[0]!.n);
    /** Statements the session gained over CALLS reads, each with a set of page ids not seen before. */
    async function statementsGainedBy(read: (ids: number[]) => Promise<unknown>): Promise<number> {
      await read(ids);
      await preparedStatements();
      const before = await preparedStatements();
      for (let i = 1; i <= CALLS; i++) await read([...ids, 1_000_000_000 + i]);
      return await preparedStatements() - before;
    }

    test('getAdjacencyBoosts answers and keeps no statement per set of page ids', async () => {
      const read = (pageIds: number[]) => engine.getAdjacencyBoosts(pageIds, { sourceIds: ['default'] });
      expect((await read(ids)).get(ids[2]!)?.hits).toBe(2);
      expect(await statementsGainedBy(read)).toBeLessThan(5);
    }, 120_000);

    test('relationalChainHop answers and keeps no statement per frontier', async () => {
      const read = (frontier: number[]) => engine.relationalChainHop(frontier, {
        sourceIds: ['default'], linkTypes: ['relates_to'], toward: 'object',
        subjectTypes: ['note'], objectTypes: ['note'], degreeLinkTypes: ['relates_to'], neighborCap: 10,
      });
      expect((await read([ids[0]!])).map(edge => edge.to_page_id).sort((a, b) => a - b)).toEqual([ids[1]!, ids[2]!]);
      expect(await statementsGainedBy(read)).toBeLessThan(5);
    }, 120_000);
  });
}
