/**
 * C1 carry parity: `getBacklinkCounts` under `excludePrivate` for a remote caller, on every arm (PGLite always; Postgres
 * with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under `excludePrivate` the backlink count of each target counts only the linking pages the caller's page
 *    policy (`privatePagesFilterForCaller`) keeps, and a target the caller may not read counts 0, with the same counts
 *    in the same order on every arm. The callers: the record an MCP stdio connection reads under (`remoteCallerAccess`
 *    with no credential), a member with a reader identity, a stranger, and no caller record at all (the callerless
 *    read, whose answer must not move). A private page and pages kept to named readers add no count for a caller that
 *    may not read them.
 *  - Named limit: a member reading with lineage renders the lineage form of the page policy, which the store does not
 *    model. The Rust arm ends that read on the typed refusal with its exact code, capability and detail (fail closed,
 *    nothing read), as the vector and keyword reads do (c1-carry-caller-vector-search, c1-carry-caller-page-reads).
 *  - Regression: the Rust store member sent the count read without the caller tiers, so the policy check refused every
 *    caller record ("excludePrivate for a caller whose member pages, grants or lineage widen the policy"), and an MCP
 *    search on a Rust brain stopped on that refusal in its ranking stage.
 *  - Why existing coverage misses it: reads-privacy.test.ts reads the counts with no caller record.
 *  - Seam: none. Real engines and the typed members. Page ids are engine-dependent, so the counts are mapped to slugs.
 *
 * Strict: a typed `engine_capability_missing` in the caller case is a failure, and the completion check below proves
 * every selected arm reached `getBacklinkCounts`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { withCallerAccess, type CallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { namedRefusalOf } from '../../src/core/rust-engine/errors.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();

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
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure: ${(error as Error).message}`);
          throw error;
        });
      };
    },
  });
}

afterAll(() => {
  for (const backend of selected()) expect(reached.has(`${backend}:getBacklinkCounts`), `${backend}:getBacklinkCounts not reached`).toBe(true);
});

const ALICE = ['member:alice-example'];
const BOB = ['member:bob-example'];

/** [slug, frontmatter]. Two open targets, one private target, and linking pages of every reach. */
const PAGES: Array<[slug: string, frontmatter: Record<string, unknown>]> = [
  ['people/target-a', {}],
  ['people/target-b', {}],
  ['people/target-hidden', { visibility: 'private' }],
  ['notes/secret', { visibility: 'private' }],
  ['notes/open-a', {}],
  ['notes/kept-alice', { readable_by: ['member:alice-example'] }],
  ['notes/open-b', {}],
  ['notes/kept-charlie', { readable_by: ['member:charlie-example'] }],
];
/** [from, to]. target-a: secret, kept-alice, open-a. target-b: kept-charlie, open-b, open-a. target-hidden: open-a, open-b. */
const LINKS: Array<[from: string, to: string]> = [
  ['notes/secret', 'people/target-a'],
  ['notes/kept-alice', 'people/target-a'],
  ['notes/open-a', 'people/target-a'],
  ['notes/kept-charlie', 'people/target-b'],
  ['notes/open-b', 'people/target-b'],
  ['notes/open-a', 'people/target-b'],
  ['notes/open-a', 'people/target-hidden'],
  ['notes/open-b', 'people/target-hidden'],
];
const TARGETS = ['people/target-a', 'people/target-b', 'people/target-hidden'];

async function fixture(engine: BrainEngine): Promise<Map<number, string>> {
  const slugs = new Map<number, string>();
  for (const [slug, frontmatter] of PAGES) {
    const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.`, timeline: '', frontmatter });
    slugs.set(Number(page.id), slug);
  }
  for (const [from, to] of LINKS) await engine.addLink(from, to, '', 'mentions_of', 'manual');
  return slugs;
}

describe('C1 carry: getBacklinkCounts for a remote caller', () => {
  parityTest('getBacklinkCounts counts no linking page the caller may not read and counts 0 for a target it may not read, on every arm', {
    methods: ['putPage', 'addLink', 'getBacklinkCounts'],
  }, async (raw, backend) => {
    const slugs = await fixture(raw);
    const ids = TARGETS.map(slug => [...slugs].find(([, s]) => s === slug)![0]);
    const e = strict(raw, backend);
    // The counts in the order of the ids asked for, by slug.
    const count = (excludePrivate: boolean) => async () => {
      const counts = await e.getBacklinkCounts(ids, { excludePrivate });
      return [...counts].map(([id, n]) => `${slugs.get(id)}=${n}`);
    };
    // The record an MCP stdio connection with no credential reads under (src/mcp/dispatch.ts).
    const record: Partial<CallerAccess> = await remoteCallerAccess(raw, undefined, [], 'stdio');
    const answers = {
      unfiltered: await count(false)(),
      callerless: await count(true)(),
      stdioRecord: await withCallerAccess(record, count(true)),
      member: await withCallerAccess({ identity: ALICE, hidePrivate: true }, count(true)),
      stranger: await withCallerAccess({ identity: BOB, hidePrivate: true }, count(true)),
    };
    const open = ['people/target-a=1', 'people/target-b=2', 'people/target-hidden=0'];
    expect(answers).toEqual({
      // Not vacuous: the unfiltered read counts every linking page and reads the private target.
      unfiltered: ['people/target-a=3', 'people/target-b=3', 'people/target-hidden=2'],
      callerless: open,
      stdioRecord: open,
      member: ['people/target-a=2', 'people/target-b=2', 'people/target-hidden=0'],
      stranger: open,
    });
    return answers;
  });
});

/** The parts of a refusal that pin it: its code, its capability, its detail line and its named refusal (none). */
function refusalShape(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { thrown: error };
  const e = error as Error & { code?: unknown; reason?: unknown; detail?: unknown };
  return { code: e.code, reason: e.reason, detail: e.detail, named: namedRefusalOf(error) ?? null };
}

describe('C1 carry: a lineage backlink count for a remote member', () => {
  parityTest('getBacklinkCounts for a member reading with lineage counts no page the member may not read, on every arm', {
    methods: ['putPage', 'addLink', 'getBacklinkCounts'],
  }, async (engine, backend) => {
    const slugs = await fixture(engine);
    const ids = TARGETS.map(slug => [...slugs].find(([, s]) => s === slug)![0]);
    const read = () => withCallerAccess({ identity: ALICE, hidePrivate: true, lineage: true }, async () =>
      [...await engine.getBacklinkCounts(ids, { excludePrivate: true })].map(([id, n]) => `${slugs.get(id)}=${n}`));
    if (backend === 'rust') {
      const outcome = await read().then(found => ({ served: found }), (error: unknown) => ({ error }));
      const what = 'getBacklinkCounts (excludePrivate for a caller whose member pages, grants or lineage widen the policy)';
      expect('error' in outcome ? refusalShape(outcome.error) : outcome).toEqual({
        code: 'engine_capability_missing',
        reason: 'links',
        detail: `member=${what} capability=links outcome=none written=nothing`,
        named: null,
      });
      throw (outcome as { error: unknown }).error;
    }
    const found = await read();
    expect(found).toEqual(['people/target-a=2', 'people/target-b=2', 'people/target-hidden=0']);
    return found;
  });
});

// The caller case is served by the Rust store (its typed refusal fails the case); only the lineage read refuses.
test('the Rust arm compares the caller case of this file and refuses only the lineage read', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-caller-backlink-counts.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 1, diverged: 0 });
});
