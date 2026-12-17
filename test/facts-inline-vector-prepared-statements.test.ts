/**
 * The statements that carry a fact's embedding as an inlined vector literal have a new text for every embedding. Run
 * as prepared statements, each call left one more ~20 KB statement cached on the connection, in the client and in the
 * Postgres backend, for the life of the pool: a `gbrain serve` taking `remember` calls kept growing.
 *
 * On Postgres a one-connection pool makes the backend's own `pg_prepared_statements` the count. Both backends check that
 * the inserts and the nearest-facts lookup answer as before.
 *
 * Regression that fails it on the base branch: the Postgres arm finds one prepared statement per embedding.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

describe.each(testBackends())('fact statements with an inlined embedding (%s)', backend => {
  let engine: BrainEngine;
  let close: () => Promise<unknown>;
  let dims = 0;
  const source = 'default';
  const entity = 'people/alice-example';
  const model = 'synthetic-model';
  const embedding = (i: number) => {
    const v = new Float32Array(dims);
    v[0] = 1;
    v[1] = (i + 1) / 16;
    return v;
  };
  const fact = (i: number) => ({ fact: `synthetic fact ${i}`, entity_slug: entity, source: 'test', embedding: embedding(i), embedding_model: model });
  const prepared = async (like: string) => {
    const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pg_prepared_statements WHERE statement LIKE $1', [like]);
    return row!.n;
  };

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 1));
    } else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    const [column] = await engine.executeRaw<{ t: string }>(
      "SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute WHERE attrelid = 'facts'::regclass AND attname = 'embedding'");
    dims = Number(/\((\d+)\)/.exec(column!.t)?.[1] ?? 8);
  }, 120_000);

  afterAll(async () => { await close?.(); });

  test('inserts, supersessions and nearest-fact lookups leave no prepared statement per embedding', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push((await engine.insertFact(fact(i), { source_id: source })).id);
    for (let i = 6; i < 9; i++) {
      const out = await engine.insertFact(fact(i), { source_id: source, supersedeId: ids[i - 6]! });
      expect(out.status).toBe('superseded');
    }
    for (let i = 0; i < 6; i++) {
      const nearest = await engine.findCandidateDuplicates(source, entity, 'synthetic fact', { k: 1, embedding: embedding(8), embeddingModel: model });
      expect(nearest.map(f => f.fact)).toEqual(['synthetic fact 8']);
      await engine.findCandidateDuplicates(source, entity, 'synthetic fact', { k: 3, embedding: embedding(20 + i), embeddingModel: model });
    }
    if (backend !== 'postgres') return;
    expect(await prepared('%INSERT INTO facts (%')).toBe(0);
    expect(await prepared('%FROM facts%ORDER BY embedding <=>%')).toBe(0);
  }, 60_000);
});
