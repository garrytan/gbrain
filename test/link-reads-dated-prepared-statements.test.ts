/**
 * get_links and get_backlinks with `as_of` or `during`, and graph walks under a dated temporal policy, carry the day as
 * a date literal in their SQL text (link-validity.ts `relationshipFilterSql`). On Postgres a prepared statement is
 * cached per text, per connection, for the connection's life, so every distinct day left two more ~19 KB statements
 * behind (the page read and its count of hidden rows). They must keep no statement per day. PGLite runs unnamed
 * statements and pins the same contract.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { EdgeTemporalOpts } from '../src/core/link-validity.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PREFIX = 'notes/dated-link-reads-';
const CALLS = 40;
const day = (i: number) => new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);

for (const backend of testBackends()) {
  describe(`link reads with a day in their temporal policy (${backend})`, () => {
    let engine: BrainEngine;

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
      const ids = (await engine.executeRaw<{ id: number }>(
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
    /** Statements the session gained over CALLS reads, each with a day not seen before. */
    async function statementsGainedBy(read: (policy: EdgeTemporalOpts) => Promise<unknown>, policy: (i: number) => EdgeTemporalOpts): Promise<number> {
      await read(policy(0));
      await preparedStatements();
      const before = await preparedStatements();
      for (let i = 1; i <= CALLS; i++) await read(policy(i));
      return await preparedStatements() - before;
    }

    // What get_links and get_backlinks send (ops/links.ts readLinkEdges): a page keeping the rows the policy matches,
    // and a count of the rows it hides.
    const linkPage = (slug: string, direction: 'out' | 'in') => async (policy: EdgeTemporalOpts) => {
      const read = direction === 'out' ? engine.getLinks.bind(engine) : engine.getBacklinks.bind(engine);
      const rows = await read(slug, { sourceId: 'default', page: { limit: 21, relationship: { policy, keep: 'match' } } });
      await read(slug, { sourceId: 'default', page: { relationship: { policy, keep: 'hidden' }, count: true } });
      return rows;
    };

    test('get_links pages with as_of answer and keep no statement per day', async () => {
      const read = linkPage(`${PREFIX}1`, 'out');
      expect(await read({ asOf: day(0) })).toHaveLength(2);
      expect(await statementsGainedBy(read, i => ({ asOf: day(i) }))).toBeLessThan(5);
    }, 120_000);

    test('get_backlinks pages with during answer and keep no statement per window', async () => {
      const read = linkPage(`${PREFIX}3`, 'in');
      expect(await read({ during: { from: day(0), until: day(1) } })).toHaveLength(2);
      expect(await statementsGainedBy(read, i => ({ during: { from: day(i), until: day(i + 1) } }))).toBeLessThan(5);
    }, 120_000);

    test('a graph walk with as_of answers and keeps no statement per day', async () => {
      const read = (policy: EdgeTemporalOpts) => engine.traversePathsDetailed(`${PREFIX}1`, { sourceId: 'default', depth: 2, temporal: policy });
      expect((await read({ asOf: day(0) })).paths.length).toBeGreaterThan(0);
      expect(await statementsGainedBy(read, i => ({ asOf: day(i) }))).toBeLessThan(5);
    }, 120_000);
  });
}
