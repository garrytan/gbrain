/**
 * C1 carry parity: the fact pool that query and recall build (search/fact-relevance.ts collectFactCandidates and
 * matchUnbackedKey), on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: for one question, every arm pools the same facts in the same order with the same columns (the slot
 *    `value` included), finds the same unbacked name key under the same filters, pools a fact holding every searched
 *    word ahead of a partial match that ranks higher, reads the named entity page's facts, reads under a grep filter,
 *    and gives the same word stems.
 *  - Regression: the pool read its keyword arm, its unbacked-key read and its word stems through `executeRaw`, which the
 *    Rust engine refuses, so `gbrain query` and `gbrain recall` stopped there with `engine_capability_missing` on a Rust
 *    brain.
 *  - Why existing coverage misses it: test/engine-parity/fact-relevance-direct.test.ts calls the typed member, not the
 *    pool; the pool's own tests run on PGLite only.
 *  - Seam: none. Real engines and the typed members.
 *
 * Strict: a typed `engine_capability_missing` in a case is a failure, and the completion check below proves every
 * selected arm reached each member.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { collectFactCandidates, matchUnbackedKey, type FactPool } from '../../src/core/search/fact-relevance.ts';
import type { FactPoolScope } from '../../src/core/engine-sql/facts-trust.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listFactsForRelevance', 'listPoolUnbackedKeys', 'wordLexemes'] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure. */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(engine, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const SCOPE: FactPoolScope = { sourceIds: ['default'], worldOnly: false, excludePrivate: false };
const DEPTH = { keyword: 20, cosine: 20, entity: 20 };
const day = (d: string) => new Date(`${d}T12:00:00Z`);

async function seed(raw: BrainEngine): Promise<void> {
  const fact = (text: string, entity: string | null, d: string) =>
    raw.insertFact({ fact: text, source: 'fixture', entity_slug: entity, valid_from: day(d) }, { source_id: 'default' });
  await raw.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example bakes.', timeline: '', frontmatter: {} } as Parameters<BrainEngine['putPage']>[1]);
  await fact('Oil the bike chain every month with light oil', 'bike-chain', '2026-03-01');
  await fact('The bike chain squeaks after rain', 'bike-chain', '2026-04-01');
  await fact('The bike shop closes at six', 'bike-shop', '2026-05-01');
  await fact('Bike bike bike: the bike rack holds a bike', null, '2026-06-01');
  await fact('Alice Example feeds the sourdough starter with rye flour', 'people/alice-example', '2026-02-01');
  await fact('Alice Example moved to a new flat', 'people/alice-example', '2026-07-01');
}

const shape = (pool: FactPool) => ({
  candidates: pool.candidates.map(c => ({
    fact: c.fact, entity_slug: c.entity_slug, entity: c.entity, similarity: c.similarity ?? null,
    value: 'value' in c ? c.value ?? null : 'absent',
  })),
  terms: pool.terms,
  stems: pool.stems ? [...pool.stems.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : null,
  cosine: pool.cosine, column: pool.column, literal: pool.literal,
});

describe('C1 carry: fact pool', () => {
  parityTest('collectFactCandidates pools the keyword and unbacked-key facts the same way on every arm', {
    methods: ['putPage', 'insertFact', 'listPagesTitledIn', 'listFactsForRelevance', 'listPoolUnbackedKeys', 'wordLexemes'],
  }, async (raw, backend) => {
    await seed(raw);
    const e = strict(raw, backend);
    const pool = shape(await collectFactCandidates(e, 'when should I oil my bike chain', SCOPE, null, { depth: DEPTH }));
    expect(pool.candidates.map(c => [c.fact, c.entity])).toEqual([
      ['Oil the bike chain every month with light oil', true],
      ['Bike bike bike: the bike rack holds a bike', false],
      ['The bike chain squeaks after rain', true],
      ['The bike shop closes at six', false],
    ]);
    expect(pool.candidates.every(c => c.value === null)).toBe(true);
    return pool;
  });

  parityTest('a fact holding every searched word is pooled ahead of a partial match that ranks higher', {
    methods: ['putPage', 'insertFact', 'listPagesTitledIn', 'listFactsForRelevance', 'listPoolUnbackedKeys', 'wordLexemes'],
  }, async (raw, backend) => {
    await seed(raw);
    const e = strict(raw, backend);
    const pool = shape(await collectFactCandidates(e, 'bike rain', SCOPE, null, { depth: { ...DEPTH, keyword: 1 } }));
    expect(pool.candidates.map(c => c.fact)).toEqual(['The bike chain squeaks after rain']);
    return pool;
  });

  parityTest('collectFactCandidates reads the named entity page facts the same way on every arm', {
    methods: ['putPage', 'insertFact', 'listPagesTitledIn', 'listFactsForRelevance', 'wordLexemes'],
  }, async (raw, backend) => {
    await seed(raw);
    const e = strict(raw, backend);
    const pool = shape(await collectFactCandidates(e, 'what does Alice Example feed the starter', SCOPE, null, { depth: DEPTH }));
    expect(pool.candidates.filter(c => c.entity).map(c => c.fact)).toEqual([
      'Alice Example feeds the sourdough starter with rye flour',
      'Alice Example moved to a new flat',
    ]);
    return pool;
  });

  parityTest('the pool carries the slot value and reads under the grep filter on every arm', {
    methods: ['putPage', 'insertFact', 'insertFacts', 'listPagesTitledIn', 'listFactsForRelevance', 'listPoolUnbackedKeys', 'wordLexemes'],
  }, async (raw, backend) => {
    await seed(raw);
    // A slot row (the batch write keeps `value`); the pool must return it for the slot readers.
    await raw.insertFacts([{ fact: 'The bike shop hours are nine to six', kind: 'fact', visibility: 'world', source: 'fixture', entity_slug: 'bike-shop',
      valid_from: day('2026-08-01'), dimension: 'hours', value: 'nine to six', row_num: 1, source_markdown_slug: 'bike-shop' }], { source_id: 'default' });
    const e = strict(raw, backend);
    const pool = shape(await collectFactCandidates(e, 'bike shop hours', SCOPE, null, { depth: DEPTH, filters: { grep: 'hours' } }));
    expect(pool.candidates.map(c => [c.fact, c.entity, c.value])).toEqual([
      ['The bike shop hours are nine to six', true, 'nine to six'],
    ]);
    return pool;
  });

  parityTest('matchUnbackedKey finds the one unbacked name key under the pool filters on every arm', {
    methods: ['putPage', 'insertFact', 'listPoolUnbackedKeys'],
  }, async (raw, backend) => {
    await seed(raw);
    const e = strict(raw, backend);
    const answers = {
      plain: await matchUnbackedKey(e, 'when should I oil my bike chain', SCOPE),
      grepIn: await matchUnbackedKey(e, 'when should I oil my bike chain', SCOPE, { grep: 'squeaks' }),
      grepOut: await matchUnbackedKey(e, 'when should I oil my bike chain', SCOPE, { grep: 'no such words' }),
      otherSource: await matchUnbackedKey(e, 'when should I oil my bike chain', { ...SCOPE, sourceIds: ['other-source'] }),
      twoKeys: await matchUnbackedKey(e, 'bike chain or bike shop', SCOPE),
      pageBacked: await matchUnbackedKey(e, 'where is Alice Example', SCOPE),
    };
    const key = { source_id: 'default', entity_slug: 'bike-chain' };
    expect(answers).toEqual({ plain: key, grepIn: key, grepOut: null, otherSource: null, twoKeys: null, pageBacked: null });
    return answers;
  });
});

// Every case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-fact-relevance.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 5, refused: 0, diverged: 0 });
});
