/**
 * C1 carry parity: the named-entity read that query and recall run through fact relevance (search/fact-relevance.ts
 * collectFactCandidates -> search/entity-anchor.ts namedEntity), on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `namedEntity` gives the same answer on every arm for one entity named in the query, a shorter title
 *    inside a longer named title, two entities (no answer), a titled page that is not an entity (no answer), a
 *    private entity page under `excludePrivate` (no answer) and without it, and a query that names nothing. The typed
 *    read under it, `listPagesTitledIn`, returns the same rows in the same order on every arm.
 *  - Regression: namedEntity read the titled pages through `executeRaw`, which the Rust engine refuses, so `gbrain query`
 *    and `gbrain recall` stopped there with `engine_capability_missing` on a Rust brain.
 *  - Why existing coverage misses it: test/entity-anchor*.test.ts run on PGLite only; no test drove namedEntity
 *    through a Rust arm.
 *  - Seam: none. Real engines and the typed member. The SQL text is pinned in test/entity-anchor-sql-pin.test.ts.
 *
 * Strict: a typed `engine_capability_missing` in a case is a failure, and the completion check below proves every
 * selected arm reached the member.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { namedEntity } from '../../src/core/search/entity-anchor.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listPagesTitledIn'] as const;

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

const page = (type: string, title: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type, title, compiled_truth: `${title} body.`, timeline: '', frontmatter }) as Parameters<BrainEngine['putPage']>[1];

async function seed(raw: BrainEngine): Promise<void> {
  await raw.putPage('companies/acme-example', page('company', 'Acme'));
  await raw.putPage('companies/acme-labs-example', page('company', 'Acme Labs'));
  await raw.putPage('people/alice-example', page('person', 'Alice Example'));
  await raw.putPage('people/erin-example', page('person', 'Erin Example', { visibility: 'private' }));
  await raw.putPage('notes/standup-example', page('note', 'Standup'));
}

const QUERIES = [
  ['longer title', 'what is Acme Labs working on now', false],
  ['shorter title', 'who runs Acme now', false],
  ['two entities', 'Alice Example and Acme Labs today', false],
  ['not an entity', 'what did the Standup decide now', false],
  ['private, excluded', 'where is Erin Example now', true],
  ['private, readable', 'where is Erin Example now', false],
  ['names nothing', 'what is the weather now', false],
] as const;

describe('C1 carry: entity anchor named entity', () => {
  parityTest('namedEntity finds the same entity page for each query shape on every arm', {
    methods: ['putPage', 'listPagesTitledIn'],
  }, async (raw, backend) => {
    await seed(raw);
    const e = strict(raw, backend);
    const answers: Record<string, unknown> = {};
    for (const [name, query, excludePrivate] of QUERIES) {
      const found = await namedEntity(e, query, { sourceIds: ['default'], excludePrivate });
      answers[name] = found ? { slug: found.slug, title: found.title, type: found.type, source_id: found.source_id } : null;
    }
    expect(answers).toEqual({
      'longer title': { slug: 'companies/acme-labs-example', title: 'Acme Labs', type: 'company', source_id: 'default' },
      'shorter title': { slug: 'companies/acme-example', title: 'Acme', type: 'company', source_id: 'default' },
      'two entities': null,
      'not an entity': null,
      'private, excluded': null,
      'private, readable': { slug: 'people/erin-example', title: 'Erin Example', type: 'person', source_id: 'default' },
      'names nothing': null,
    });
    return answers;
  });

  parityTest('listPagesTitledIn returns the same titled pages in source and slug order on every arm', {
    methods: ['putPage', 'listPagesTitledIn'],
  }, async (raw, backend) => {
    await seed(raw);
    const e = strict(raw, backend);
    const shape = (rows: Awaited<ReturnType<BrainEngine['listPagesTitledIn']>>) =>
      rows.map(r => ({ slug: r.slug, title: r.title, type: r.type, source_id: r.source_id, id: typeof r.id as string }));
    const answers = {
      all: shape(await e.listPagesTitledIn('alice example, erin example and acme labs at standup', { sourceIds: ['default'] })),
      private: shape(await e.listPagesTitledIn('alice example, erin example and acme labs at standup', { sourceIds: ['default'], excludePrivate: true })),
      other: shape(await e.listPagesTitledIn('alice example', { sourceIds: ['other-source'] })),
      none: shape(await e.listPagesTitledIn('no title here', { sourceId: 'default' })),
    };
    const row = (slug: string, title: string, type: string) => ({ slug, title, type, source_id: 'default', id: 'number' as string });
    expect(answers).toEqual({
      all: [row('companies/acme-example', 'Acme', 'company'), row('companies/acme-labs-example', 'Acme Labs', 'company'),
        row('notes/standup-example', 'Standup', 'note'), row('people/alice-example', 'Alice Example', 'person'),
        row('people/erin-example', 'Erin Example', 'person')],
      private: [row('companies/acme-example', 'Acme', 'company'), row('companies/acme-labs-example', 'Acme Labs', 'company'),
        row('notes/standup-example', 'Standup', 'note'), row('people/alice-example', 'Alice Example', 'person')],
      other: [],
      none: [],
    });
    return answers;
  });
});

// Every case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-entity-anchor.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
