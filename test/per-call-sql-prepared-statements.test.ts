/**
 * #12211 / #12516 / #12161: a statement whose text carries a per-call value is a new prepared statement on every call, and the
 * driver and the Postgres backend keep each one for the connection's life. Fact writes carried their embedding that way
 * and dated link reads their day, and two search reads their page ids, so a serving process grew with every `remember`,
 * every new `as_of` and every new result set.
 *
 * A one-connection pool makes `pg_prepared_statements` the count. PGLite, whose own statement cache is
 * bounded, runs the same calls for their answers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { EdgeTemporalOpts } from '../src/core/link-validity.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const CALLS = 12;
const day = (i: number) => new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);

for (const kind of testBackends()) describe(`statements whose values change per call [${kind}]`, () => {
  let engine: BrainEngine;
  let close: () => Promise<unknown>;
  let dims = 0;
  let ids: number[] = [];
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 1));
    else {
      engine = new PGLiteEngine();
      await engine.connect({}); await engine.initSchema();
      close = () => engine.disconnect();
    }
    const [column] = await engine.executeRaw<{ dims: number }>("SELECT atttypmod::int AS dims FROM pg_attribute WHERE attrelid='facts'::regclass AND attname='embedding'");
    dims = column!.dims;
    ids = (await engine.executeRaw<{ id: number }>(`INSERT INTO pages (source_id, slug, type, title, compiled_truth)
      SELECT 'default', 'notes/dated-' || g, 'note', 'Status report ' || g, 'Project plan ' || g FROM generate_series(1, 3) g RETURNING id`)).map(r => Number(r.id)).sort((a, b) => a - b);
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
      VALUES ($1, $2, 'works_at', 'manual'), ($1, $3, 'works_at', 'manual'), ($2, $3, 'works_at', 'manual')`, ids);
    // The first edge's relationship ended on day 5: a read before it matches, a read from it on does not.
    await engine.executeRaw(`INSERT INTO link_relationships (source_id, from_page_id, to_page_id, link_type, scope, semantics, valid_ranges, first_start, status_now, evidence_hash)
      VALUES ('default', $1, $2, 'works_at', 'all', 'state', datemultirange(daterange('2019-01-01', $3::text::date)), '2019-01-01', 'ended', 'synthetic')
      ON CONFLICT (from_page_id, to_page_id, link_type, scope) DO UPDATE SET valid_ranges=EXCLUDED.valid_ranges, first_start=EXCLUDED.first_start`, [ids[0], ids[1], day(5)]);
  }, 120_000);
  afterAll(async () => { await close?.(); });

  const prepared = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pg_prepared_statements'))[0]!.n);
  /** CALLS calls with values not seen before leave no prepared statement behind, once a first call has prepared the constant texts. */
  async function keepsNoStatements(call: (i: number) => Promise<unknown>): Promise<void> {
    await call(0);
    await prepared();
    const before = await prepared();
    for (let i = 1; i <= CALLS; i++) await call(i);
    if (kind === 'postgres') expect(await prepared() - before).toBe(0);
  }
  const embedding = (i: number) => { const v = new Float32Array(dims); v[0] = 1; v[1] = (i + 1) / 64; return v; };
  const model = 'test:model';
  const fact = (i: number) => ({ fact: `Example fact ${i}`, entity_slug: 'people/alice-example', source: 'test', embedding: embedding(i), embedding_model: model });

  test('fact inserts, supersessions and duplicate lookups keep no statement per embedding', async () => {
    const ids: number[] = [];
    await keepsNoStatements(async i => { ids.push((await engine.insertFact(fact(i), { source_id: 'default' })).id); });
    await keepsNoStatements(async i => {
      expect((await engine.insertFact(fact(100 + i), { source_id: 'default', supersedeId: ids[i]! })).status).toBe('superseded');
    });
    await keepsNoStatements(async i => {
      const [nearest] = await engine.findCandidateDuplicates('default', 'people/alice-example', 'Example', { k: 1, embedding: embedding(100 + i), embeddingModel: model });
      expect(nearest!.fact).toBe(`Example fact ${100 + i}`);
    });
    const [stored] = await engine.executeRaw<{ same: boolean }>('SELECT embedding::text = $2::text AS same FROM facts WHERE id=$1', [ids[3], `[${Array.from(embedding(3)).join(',')}]`]);
    expect(stored!.same).toBe(true);
  }, 120_000);

  // What get_links and get_backlinks send (ops/links.ts readLinkEdges): a page of the rows the policy keeps and a count of the rows it hides.
  const links = (direction: 'getLinks' | 'getBacklinks', slug: string) => async (policy: EdgeTemporalOpts) => {
    const rows = await engine[direction](slug, { sourceId: 'default', page: { limit: 21, relationship: { policy, keep: 'match' } } });
    await engine[direction](slug, { sourceId: 'default', page: { relationship: { policy, keep: 'hidden' }, count: true } });
    return rows.length;
  };
  for (const [name, policy] of [
    ['as_of', (i: number): EdgeTemporalOpts => ({ asOf: day(i) })],
    ['ended as_of', (i: number): EdgeTemporalOpts => ({ asOf: day(i), status: 'ended' })],
    ['during', (i: number): EdgeTemporalOpts => ({ during: { from: day(i), until: day(i + 1) } })],
  ] as const) {
    test(`link pages with ${name} filter by the day and keep no statement per day`, async () => {
      const out = links('getLinks', 'notes/dated-1');
      const [before, after] = name === 'ended as_of' ? [0, 1] : [2, 1];
      expect(await out(policy(4))).toBe(before);
      expect(await out(policy(5))).toBe(after);
      await keepsNoStatements(i => out(policy(i)));
      await keepsNoStatements(i => links('getBacklinks', 'notes/dated-3')(policy(i)));
    }, 120_000);
  }

  test('graph walks with a day follow the edges live on it and keep no statement per day', async () => {
    const paths = async (i: number) => (await engine.traversePathsDetailed('notes/dated-1', { sourceId: 'default', depth: 1, temporal: { asOf: day(i) } })).paths.length;
    expect([await paths(4), await paths(5)]).toEqual([2, 1]);
    await keepsNoStatements(paths);
    await keepsNoStatements(i => engine.traverseGraph('notes/dated-1', 1, { sourceId: 'default', temporal: { asOf: day(i) } }));
  }, 120_000);

  test('search reads with their page ids in the text answer and keep no statement per set of ids', async () => {
    const unseen = (i: number) => [...ids, 1_000_000_000 + i];
    const boosts = (pageIds: number[]) => engine.getAdjacencyBoosts(pageIds, { sourceIds: ['default'] });
    expect((await boosts(ids)).get(ids[2]!)?.hits).toBe(2);
    await keepsNoStatements(i => boosts(unseen(i)));
    const hop = (frontier: number[]) => engine.relationalChainHop(frontier, { sourceIds: ['default'], linkTypes: ['works_at'], toward: 'object',
      subjectTypes: ['note'], objectTypes: ['note'], degreeLinkTypes: ['works_at'], neighborCap: 10 });
    expect((await hop([ids[0]!])).map(edge => edge.to_page_id).sort((a, b) => a - b)).toEqual([ids[1]!, ids[2]!]);
    await keepsNoStatements(i => hop(unseen(i)));
  }, 120_000);
});
