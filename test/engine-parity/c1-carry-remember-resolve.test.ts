/**
 * C1 carry parity: the strict entity resolver that `remember` runs to infer a fact's subject
 * (persistence/memory-mutations.ts inferRememberTarget -> facts/subject-infer.ts inferFactSubject ->
 * entities/resolve.ts resolveStrictEntityReference), on every arm (PGLite always; Postgres with DATABASE_URL; Rust
 * through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the resolver gives the same answer on every arm for an open entity page by slug and by name, a private
 *    entity page by slug and by name, a page kept to one named reader, an organization by name, a bare name of an open and of a
 *    private page (a prefix guess) and a name no page carries. Privacy cases: with no privacy filter, under the remote read floor (with no caller record, and inside the
 *    record MCP dispatch installs for a member with and without a grant), and under the caller's page policy for a
 *    member with no grant, the same member with a private-readable grant and a stranger. A private page is
 *    hidden from every caller without a grant and reads for the caller with one.
 *  - Regression: the resolver's live-page check (`live` in resolveStrictEntityReference) read pages through
 *    `executeRaw`, which the Rust engine refuses, so `remember` stopped on a typed `engine_capability_missing` before
 *    it wrote on a Rust brain.
 *  - Why existing coverage misses it: test/engine-parity/c1-carry-resolve.test.ts covers the loose resolver
 *    (resolveEntitySlugWithSource) only; the strict resolver ran on PGLite only.
 *  - Seam: none. Real engines and typed members. PGLite and Postgres keep the statement they sent before.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached each member.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { resolveStrictEntityReference } from '../../src/core/entities/resolve.ts';
import { inferFactSubject } from '../../src/core/facts/subject-infer.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readRetirementHop', 'resolveAliases', 'readPrefixCandidates'] as const;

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
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
            throw new Error(`unexpected typed refusal from ${prop}: ${(error as Error).message}`);
          }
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

async function fixture(engine: BrainEngine): Promise<void> {
  await engine.putPage('people/alice-example', page('person', 'Alice Example'));
  await engine.putPage('people/secret-example', page('person', 'Secret Example', { visibility: 'private' }));
  await engine.putPage('people/kept-example', page('person', 'Kept Example', { readable_by: ['member:alice-example'] }));
  await engine.putPage('companies/acme-example', page('company', 'Acme Example'));
}

const REFERENCES = [
  'people/alice-example', // open page, exact slug
  'Alice Example', // open page, basename
  'people/secret-example', // private page, exact slug
  'Secret Example', // private page, basename
  'people/kept-example', // page kept to one named reader
  'Acme Example', // organization, basename
  'Alice', // bare name of an open page: a prefix guess only
  'Secret', // bare name of a private page: the prefix guess counts only where the page reads
  'Zed Unknown Person', // control: no page carries it
] as const;

const ALICE = ['member:alice-example'];
const BOB = ['member:bob-example'];

describe('C1 carry: the strict resolver remember infers a subject with', () => {
  parityTest('each reference resolves the same way on every arm, and a private page stays hidden from every caller without a grant', {
    methods: ['putPage', 'readRetirementHop', 'resolveAliases', 'readPrefixCandidates'],
  }, async (raw, backend) => {
    await fixture(raw);
    const e = strict(raw, backend);
    const each = async (opts: Parameters<typeof resolveStrictEntityReference>[3]) => {
      const out: Record<string, unknown> = {};
      for (const ref of REFERENCES) out[ref] = await resolveStrictEntityReference(e, 'default', ref, opts);
      return out;
    };
    const asCaller = (access: Parameters<typeof withCallerAccess>[0], opts: Parameters<typeof resolveStrictEntityReference>[3]) =>
      withCallerAccess(access, () => each(opts));
    const answers = {
      unfiltered: await each({}),
      floor: await each({ excludePrivate: true }),
      memberNoGrant: await asCaller({ identity: ALICE, hidePrivate: true }, { excludePrivate: true, forCaller: true }),
      memberGranted: await asCaller({ identity: ALICE, privateReadableSources: ['default'], hidePrivate: true }, { excludePrivate: true, forCaller: true }),
      stranger: await asCaller({ identity: BOB, hidePrivate: true }, { excludePrivate: true, forCaller: true }),
      // MCP dispatch installs the member's record for a remote write, and remember infers under the floor inside it.
      floorAsMember: await asCaller({ identity: ALICE, hidePrivate: true }, { excludePrivate: true }),
      floorAsGrantedMember: await asCaller({ identity: ALICE, privateReadableSources: ['default'], hidePrivate: true }, { excludePrivate: true }),
      // remember's own path: a remote write infers the subject under the floor.
      inferred: {
        open: await inferFactSubject(e, 'default', { fact: 'Alice Example joined the team.', mode: 'write', excludePrivate: true }),
        privateRemote: await inferFactSubject(e, 'default', { fact: 'Secret Example moved to a new city.', mode: 'write', excludePrivate: true }),
        privateLocal: await inferFactSubject(e, 'default', { fact: 'Secret Example moved to a new city.', mode: 'write', excludePrivate: false }),
        openAsMember: await withCallerAccess({ identity: ALICE, hidePrivate: true },
          () => inferFactSubject(e, 'default', { fact: 'Alice Example joined the team.', mode: 'write', excludePrivate: true })),
        privateAsMember: await withCallerAccess({ identity: ALICE, hidePrivate: true },
          () => inferFactSubject(e, 'default', { fact: 'Secret Example moved to a new city.', mode: 'write', excludePrivate: true })),
      },
    };
    const hit = (slug: string, arm: string) => ({ slug, arm });
    const miss = (why: string) => ({ slug: null, miss: why });
    const visible = {
      'people/alice-example': hit('people/alice-example', 'exact_page'),
      'Alice Example': hit('people/alice-example', 'basename'),
      'people/secret-example': hit('people/secret-example', 'exact_page'),
      'Secret Example': hit('people/secret-example', 'basename'),
      'people/kept-example': hit('people/kept-example', 'exact_page'),
      'Acme Example': hit('companies/acme-example', 'basename'),
      'Alice': miss('unverified'),
      'Secret': miss('unverified'),
      'Zed Unknown Person': miss('no_page'),
    };
    const hidden = { ...visible, 'people/secret-example': miss('no_page'), 'Secret Example': miss('no_page'), 'Secret': miss('no_page') };
    const keptHidden = { ...hidden, 'people/kept-example': miss('no_page') };
    expect(answers).toEqual({
      unfiltered: visible,
      floor: keptHidden,
      memberNoGrant: hidden,
      memberGranted: visible,
      stranger: keptHidden,
      floorAsMember: keptHidden,
      floorAsGrantedMember: keptHidden,
      inferred: {
        open: { slug: 'people/alice-example', via: 'mention' },
        privateRemote: { slug: null, reason: 'no_page', resolved: [], vetoed_by: ['Secret Example'] },
        privateLocal: { slug: 'people/secret-example', via: 'mention' },
        openAsMember: { slug: 'people/alice-example', via: 'mention' },
        privateAsMember: { slug: null, reason: 'no_page', resolved: [], vetoed_by: ['Secret Example'] },
      },
    });
    return answers;
  });
});

// Every case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-remember-resolve.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
