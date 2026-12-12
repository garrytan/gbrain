/**
 * C1 carry parity: the entity resolver that remember and recall run, on every arm (PGLite always; Postgres with
 * DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `resolveEntitySlugWithSource` (remember) and `resolveEntitySlug` (recall with an entity) give the same
 *    answer on every arm for an exact slug, a retired slug that redirects, a name that is a page's basename, an
 *    organization slug under another organization directory, a bare name with one prefix page, a bare name with two
 *    prefix pages in one directory, a display name the trigram arm matches, and a name no page carries (the control,
 *    which falls back to its own slug).
 *  - Regression: the resolver read pages through `executeRaw`, which the Rust engine refuses, so remember stopped at
 *    tryExactSlug with a typed `engine_capability_missing` on a Rust brain, over the CLI and over MCP.
 *  - Why existing coverage misses it: test/entity-resolve*.test.ts run the resolver on PGLite only; no test drove it
 *    through a Rust arm.
 *  - Seam: none. Real engines and typed members.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached every member.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { resolveEntitySlug, resolveEntitySlugWithSource } from '../../src/core/entities/resolve.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = [
  'findExactSlug', 'readRetirementHop', 'findExactBasenameCandidates', 'readLiveSlugs', 'resolveAliases',
  'readPrefixCandidates', 'readPrefixDirs', 'readPrefixTitleMatches', 'findFuzzyEntityCandidates',
] as const;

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
  ({ type, title, compiled_truth: `${title} body.`, frontmatter }) as Parameters<BrainEngine['putPage']>[1];

const REFERENCES = [
  'people/alice-example', // exact slug
  'people/old-example', // retired slug, merged into alice
  'Bob Example', // basename people/bob-example
  'orgs/acme-example', // organization slug held under companies/
  'Victor', // bare name, one prefix page
  'Widget', // bare name, two prefix pages in companies/, one titled exactly
  'Dana Jones', // display name, trigram arm
  'Zed Unknown Person', // control: no page carries it
] as const;

describe('C1 carry: entity resolution', () => {
  parityTest('remember and recall resolve each reference shape to the same slug on every arm', {
    methods: ['findExactSlug', 'readRetirementHop', 'findExactBasenameCandidates', 'readLiveSlugs', 'resolveAliases',
      'readPrefixCandidates', 'readPrefixDirs', 'readPrefixTitleMatches', 'findFuzzyEntityCandidates'],
  }, async (raw, backend) => {
    await raw.putPage('people/alice-example', page('person', 'Alice Example'));
    await raw.putPage('people/old-example', page('person', 'Old Example', { merged_into: 'people/alice-example' }));
    await raw.putPage('people/bob-example', page('person', 'Bob Example'));
    await raw.putPage('companies/acme-example', page('company', 'Acme Example'));
    await raw.putPage('people/victor-example', page('person', 'Victor Example'));
    await raw.putPage('companies/widget', page('company', 'Widget'));
    await raw.putPage('companies/widget-labs', page('company', 'Widget Labs'));
    await raw.putPage('people/dana-jones-example', page('person', 'Dana Jones'));
    const e = strict(raw, backend);
    const answers: Record<string, unknown> = {};
    for (const ref of REFERENCES) {
      answers[ref] = { remember: await resolveEntitySlugWithSource(e, 'default', ref), recall: await resolveEntitySlug(e, 'default', ref) };
    }
    expect(answers).toEqual({
      'people/alice-example': { remember: { slug: 'people/alice-example', source: 'exact_page' }, recall: 'people/alice-example' },
      'people/old-example': { remember: { slug: 'people/alice-example', source: 'exact_page' }, recall: 'people/alice-example' },
      'Bob Example': { remember: { slug: 'people/bob-example', source: 'fuzzy_match' }, recall: 'people/bob-example' },
      'orgs/acme-example': { remember: { slug: 'companies/acme-example', source: 'fuzzy_match' }, recall: 'companies/acme-example' },
      'Victor': { remember: { slug: 'people/victor-example', source: 'prefix_expansion' }, recall: 'people/victor-example' },
      'Widget': { remember: { slug: 'companies/widget', source: 'prefix_expansion' }, recall: 'companies/widget' },
      'Dana Jones': { remember: { slug: 'people/dana-jones-example', source: 'fuzzy_match' }, recall: 'people/dana-jones-example' },
      'Zed Unknown Person': { remember: { slug: 'zed-unknown-person', source: 'fallback_slugify' }, recall: 'zed-unknown-person' },
    });
    return answers;
  });

  parityTest('the prefix read ranks by ranking links in both query forms, and keeps retired pages out', {
    methods: ['readPrefixCandidates', 'readLiveSlugs', 'findExactBasenameCandidates', 'readPrefixDirs', 'readPrefixTitleMatches',
      'findFuzzyEntityCandidates'],
  }, async (raw, backend) => {
    await raw.putPage('people/alice-example', page('person', 'Alice Example'));
    await raw.putPage('companies/widget', page('company', 'Widget'));
    await raw.putPage('companies/widget-labs', page('company', 'Widget Labs'));
    await raw.putPage('companies/widget-old', page('company', 'Widget Old', { canonical: false }));
    await raw.addLink('people/alice-example', 'companies/widget-labs', 'employee', 'works_at');
    const e = strict(raw, backend);
    const answers = {
      patterns: await e.readPrefixCandidates('default', { patterns: ['companies/widget', 'companies/widget-%'] }),
      pattern: await e.readPrefixCandidates('default', { pattern: 'companies/widget-%' }),
      none: await e.readPrefixCandidates('default', { patterns: ['people/nobody-%'] }),
      live: (await e.readLiveSlugs('default', ['companies/widget-old', 'companies/widget', 'orgs/widget'])).sort(),
      basename: (await e.findExactBasenameCandidates('default', ['people/widget', 'companies/widget'])).sort(),
      dirs: (await e.readPrefixDirs('default', ['companies/widget-%', 'people/alice-%'])).sort(),
      titled: await e.readPrefixTitleMatches('default', ['companies/widget%'], 'WIDGET'),
      // Slugs only: the scores are pg_trgm similarities, compared by order here rather than by float value.
      fuzzy: (await e.findFuzzyEntityCandidates('default', 'widget', 'widget')).map(row => row.slug),
    };
    expect(answers).toEqual({
      patterns: [{ slug: 'companies/widget-labs', connection_count: 1 }, { slug: 'companies/widget', connection_count: 0 }],
      pattern: [{ slug: 'companies/widget-labs', connection_count: 1 }],
      none: [],
      live: ['companies/widget', 'companies/widget-old'],
      basename: ['companies/widget'],
      dirs: ['companies', 'people'],
      titled: [{ slug: 'companies/widget', title: 'Widget' }],
      fuzzy: ['companies/widget', 'companies/widget-labs'],
    });
    return answers;
  });
});

// Every case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-resolve.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
