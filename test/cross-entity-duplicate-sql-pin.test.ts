/**
 * `remember`'s cross-entity duplicate lookup (src/core/facts/cross-entity-duplicate.ts) reads its exact candidates
 * through the typed member `findCrossEntityExactCandidates`, and its semantic stage through `readFactEmbeddingForDuplicate`
 * and `findCrossEntitySemanticCandidates` (src/core/engine-sql/cross-entity-duplicate.ts), so a Rust brain can answer
 * them. On PGLite and Postgres those members send the statements and binds the lookup sent through `executeRaw` before
 * they were members. A drift here changes a query plan or a result on one engine alone, which parity cannot see.
 *
 * Protects: for every lookup shape (world, private, member page, slug prefixes, an empty prefix list, trust floor and
 * flag suppression, remote callers) the exact and semantic statements and binds equal the ones rendered before the
 * member existed (test/fixtures/cross-entity-duplicate-master-sql.json), the saved row's embedding read is the old
 * statement (EMBEDDING_READ, copied from facts/cross-entity-duplicate.ts at c337cedde6), and PGLite sends the same exact
 * statement.
 * Fails when the member reorders a clause, renumbers a placeholder, drops a filter, stops trimming the claim, or binds
 * a value differently. Postgres runs on the recording fake (no database); PGLite runs a real engine with `executeRaw`
 * recorded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { findCrossEntityDuplicates } from '../src/core/facts/cross-entity-duplicate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

type Statement = { text: string; params: unknown[] };
const MASTER = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/cross-entity-duplicate-master-sql.json'), 'utf8')) as {
  shapes: Record<string, { exact: Statement; semantic: Statement }>;
};
const SURVIVOR = 'AS withdrawal_covers_survivor';
/** The saved row's embedding read, as facts/cross-entity-duplicate.ts sent it through `executeRaw` (c337cedde6:132-137). */
const EMBEDDING_READ = `SELECT embedding, embedding_model FROM facts
       WHERE id = $1 AND source_id = $2
         AND expired_at IS NULL AND superseded_by IS NULL AND (valid_until IS NULL OR valid_until > now())`;

const SHAPES = [
  { name: 'local world', opts: { sourceId: 'src-a', savedId: 41, fact: '  Prefers tea  ', entitySlug: 'people/alice-example', visibility: 'world', remote: false } },
  { name: 'local private with a floor', opts: { sourceId: 'src-a', savedId: 41, fact: 'Prefers tea', entitySlug: 'people/alice-example', visibility: 'private', remote: false, eligibility: { floor: 'agent_written' } } },
  { name: 'local member page with slug prefixes', opts: { sourceId: 'src-a', savedId: 41, fact: 'Prefers tea', entitySlug: 'people/alice-example', visibility: 'world', remote: false, memberPageSlug: 'memory/members/alice-example', slugPrefixes: ['people/', 'Notes/*', 'x'] } },
  { name: 'local empty slug prefixes', opts: { sourceId: 'src-a', savedId: 41, fact: 'Prefers tea', entitySlug: 'people/alice-example', visibility: 'world', remote: false, slugPrefixes: [] } },
  { name: 'local private no entity, floor and flag suppression', opts: { sourceId: 'src-a', savedId: 41, fact: 'Prefers tea', entitySlug: null, visibility: 'private', remote: false, eligibility: { floor: 'operator_curated', suppressFlagged: true } } },
  { name: 'remote world', opts: { sourceId: 'src-a', savedId: 41, fact: 'Prefers tea', entitySlug: 'people/alice-example', visibility: 'world', remote: true } },
  { name: 'remote member page', opts: { sourceId: 'src-a', savedId: 41, fact: 'Prefers tea', entitySlug: 'people/alice-example', visibility: 'private', remote: true, memberPageSlug: 'memory/members/alice-example', slugPrefixes: ['people/'] } },
] as const;

test('the fixture covers every shape', () => {
  expect(Object.keys(MASTER.shapes).sort()).toEqual(SHAPES.map(s => s.name).sort());
});

for (const shape of SHAPES) {
  test(`Postgres: ${shape.name} sends the old exact and semantic statements`, async () => {
    // The saved row has an embedding, so the semantic stage renders its statement too.
    const fake = makeFakeSql(stmt => stmt.text.startsWith('SELECT embedding, embedding_model FROM facts')
      ? [{ embedding: '[0.5,0.25]', embedding_model: 'model-a' }] : undefined);
    const engine = new PostgresEngine();
    (engine as unknown as { _sql: unknown })._sql = fake.sql;
    await findCrossEntityDuplicates(engine, shape.opts as never);
    const sent = fake.statements().filter(s => s.text.includes(SURVIVOR)).map(s => ({ text: s.text, params: s.params }));
    expect(sent).toEqual([MASTER.shapes[shape.name]!.exact, MASTER.shapes[shape.name]!.semantic]);
    const reads = fake.statements().filter(s => s.text.startsWith('SELECT embedding, embedding_model FROM facts')).map(s => ({ text: s.text, params: s.params }));
    expect(reads).toEqual([{ text: EMBEDDING_READ, params: [41, 'src-a'] }]);
  });
}

let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 120_000);
afterAll(async () => { await pglite.disconnect(); });

/** The engine with every `executeRaw` recorded; members run with the proxy as `this`. */
function recorded(engine: BrainEngine, sent: Statement[]): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      if (prop === 'executeRaw') return (text: string, params: unknown[] = []) => { sent.push({ text, params }); return next.executeRaw(text, params); };
      const value = Reflect.get(next, prop, receiver);
      return typeof value === 'function' ? (...args: unknown[]) => value.apply(receiver, args) : value;
    },
  });
}

for (const name of ['local world', 'local member page with slug prefixes', 'remote member page'] as const) {
  test(`PGLite: ${name} sends the old exact statement`, async () => {
    const shape = SHAPES.find(s => s.name === name)!;
    const sent: Statement[] = [];
    // The saved id names no row here, so the lookup answers nothing; only the statement it sends is pinned.
    expect(await findCrossEntityDuplicates(recorded(pglite, sent), shape.opts as never)).toEqual([]);
    expect(sent.filter(s => s.text.includes(SURVIVOR))).toEqual([MASTER.shapes[name]!.exact]);
  }, 60_000);
}
