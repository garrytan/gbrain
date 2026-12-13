/**
 * C1 carry parity: the three page reads an MCP search, query or recall runs for a remote caller with a reader identity
 * (`resolveAliases` for the alias hop, `searchKeyword` and `searchTitles` for the keyword and title arms), under
 * `excludePrivate`, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under `excludePrivate` each read returns only the pages the caller's page policy
 *    (`privatePagesFilterForCaller('p')`) keeps. A private page, a page kept to named readers and a folder-ruled page
 *    the caller may not read stay hidden for every caller: a member, a member with a private-readable grant, a member
 *    whose record satisfies the folder rule (with and without the rule's prefix still being stamped), a stranger, a
 *    caller of an unrestricted brain and a caller with no identity. Every arm gives the same answer, and a satisfied
 *    rule reads the ruled page on every arm.
 *  - Named limit: a member reading with lineage (`CallerAccess.lineage`, on only under access.members_read_lineage or
 *    for an owner read) renders the lineage form of the page policy, which the store does not model. The Rust arm
 *    must end that read on the typed refusal with its exact code, capability and detail (fail closed, nothing read);
 *    the SQL arms pin the pages it may read. One case per read, so no read can start answering it unnoticed.
 *  - Regression: the Rust store members sent these reads without the caller tiers, so the policy check refused every
 *    caller with a reader identity ("excludePrivate for a caller whose member pages, grants or lineage widen the
 *    policy"), and an MCP search, query or recall topic on a Rust brain stopped on that refusal.
 *  - Why existing coverage misses it: test/engine-parity/keyword-visibility.test.ts counts a typed refusal as an
 *    accepted Rust outcome, and test/engine-parity/sync-aliases.test.ts resolves aliases with no caller.
 *  - Seam: none. Real engines and the typed members.
 *
 * Strict: a typed `engine_capability_missing` in a case is a failure, and the completion check below proves every
 * selected arm reached each member.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { createSource, parityArms, rustArmTally, sorted, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { namedRefusalOf } from '../../src/core/rust-engine/errors.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['resolveAliases', 'searchKeyword', 'searchTitles'] as const;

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
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const ALICE = ['member:alice-example'];
const BOB = ['member:bob-example'];
const RULED = 'ruled84';

/** One page per rule: [source, slug, frontmatter]. Every page carries the word, its title and the alias `zephyr`. */
const PAGES: Array<[source: string, slug: string, frontmatter: Record<string, unknown>]> = [
  ['default', 'notes/open', {}],
  ['default', 'notes/kept-alice', { readable_by: ['member:alice-example'] }],
  ['default', 'notes/kept-charlie', { readable_by: ['member:charlie-example'] }],
  ['default', 'notes/secret', { visibility: 'private' }],
  [RULED, 'notes/ruled', {}],
];

async function fixture(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, RULED, {});
  for (const [source, slug, frontmatter] of PAGES) {
    const opts = source === 'default' ? undefined : { sourceId: source };
    const text = `zephyr quartz notes about ${slug}.`;
    await engine.putPage(slug, { type: 'note', title: `Zephyr ${slug}`, compiled_truth: text, timeline: '', frontmatter }, opts);
    await installChunks(engine, slug, [chunk(0, text)], opts);
    await engine.setPageAliases(slug, source, ['zephyr']);
  }
  // A folder rule keeps every page under notes/ in the ruled source to alice.
  await engine.ensureAccessPolicyState(RULED);
  await engine.applyAccessRuleChanges(RULED, { remove: [], insert: [{ rule_id: 'r-ruled', prefix: 'notes/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/ruled'], revision: 1, actor: 'owner' });
  await engine.finishAccessRestamp(RULED);
}

describe('C1 carry: page reads for a remote caller with readers', () => {
  parityTest('resolveAliases, searchKeyword and searchTitles keep every page the caller may not read hidden, on every arm', {
    methods: ['putPage', 'sealChunks', 'setPageAliases', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp',
      'resolveAliases', 'searchKeyword', 'searchTitles'],
  }, async (raw, backend) => {
    await fixture(raw, backend);
    const e = strict(raw, backend);
    const keys = (rows: SearchResult[]) => sorted(rows.map(r => `${r.source_id}:${r.slug}`));
    const read = (access: Parameters<typeof withCallerAccess>[0]) => withCallerAccess(access, async () => ({
      aliases: sorted(((await e.resolveAliases(['zephyr'], { sourceIds: ['default', RULED], excludePrivate: true } as never)).get('zephyr') ?? [])
        .map(r => `${r.source_id}:${r.slug}`)),
      keyword: keys(await e.searchKeyword('zephyr', { limit: 20, excludePrivate: true })),
      titles: keys(await e.searchTitles('zephyr', { limit: 20, excludePrivate: true })),
    }));
    const covered = { satisfiedRuleIds: [`${RULED}:r-ruled`], folderCoverage: [{ source_id: RULED, prefix: 'notes/' }] };
    const answers = {
      member: await read({ identity: ALICE, hidePrivate: true }),
      memberSatisfied: await read({ identity: ALICE, hidePrivate: true, satisfiedRuleIds: covered.satisfiedRuleIds }),
      memberCovered: await read({ identity: ALICE, hidePrivate: true, ...covered }),
      memberGranted: await read({ identity: ALICE, privateReadableSources: ['default'], hidePrivate: true }),
      stranger: await read({ identity: BOB, hidePrivate: true, folderCoverage: covered.folderCoverage }),
      strangerGranted: await read({ identity: BOB, privateReadableSources: ['default'], hidePrivate: true }),
      unrestricted: await read({ identity: BOB, hidePrivate: true, restricted: false }),
      noIdentity: await read({ hidePrivate: true }),
    };
    // The leak side: what each caller may not read, by any of the three reads.
    const forbidden: Record<keyof typeof answers, string[]> = {
      member: ['default:notes/kept-charlie', 'default:notes/secret', `${RULED}:notes/ruled`],
      memberSatisfied: ['default:notes/kept-charlie', 'default:notes/secret'],
      memberCovered: ['default:notes/kept-charlie', 'default:notes/secret', `${RULED}:notes/ruled`],
      memberGranted: ['default:notes/kept-charlie', `${RULED}:notes/ruled`],
      stranger: ['default:notes/kept-alice', 'default:notes/kept-charlie', 'default:notes/secret', `${RULED}:notes/ruled`],
      strangerGranted: ['default:notes/kept-alice', 'default:notes/kept-charlie', `${RULED}:notes/ruled`],
      unrestricted: ['default:notes/kept-alice', 'default:notes/kept-charlie', 'default:notes/secret', `${RULED}:notes/ruled`],
      noIdentity: ['default:notes/kept-alice', 'default:notes/kept-charlie', 'default:notes/secret', `${RULED}:notes/ruled`],
    };
    for (const [caller, answer] of Object.entries(answers) as Array<[keyof typeof answers, (typeof answers)['member']]>) {
      for (const [read, rows] of Object.entries(answer)) {
        expect({ caller, read, leaked: rows.filter(r => forbidden[caller].includes(r)) }).toEqual({ caller, read, leaked: [] });
        // Not vacuous: the open page reads for every caller.
        expect({ caller, read, open: rows.includes('default:notes/open') }).toEqual({ caller, read, open: true });
      }
    }
    // The read side: the pages each caller may read. A satisfied folder rule reads the ruled page; the same rule
    // under a prefix still being stamped (folderCoverage) reads as nobody.
    const each = (...slugs: string[]) => { const rows = sorted(slugs); return { aliases: rows, keyword: rows, titles: rows }; };
    expect(answers).toEqual({
      member: each('default:notes/kept-alice', 'default:notes/open'),
      memberSatisfied: each('default:notes/kept-alice', 'default:notes/open', `${RULED}:notes/ruled`),
      memberCovered: each('default:notes/kept-alice', 'default:notes/open'),
      memberGranted: each('default:notes/kept-alice', 'default:notes/open', 'default:notes/secret'),
      stranger: each('default:notes/open'),
      strangerGranted: each('default:notes/open', 'default:notes/secret'),
      unrestricted: each('default:notes/open'),
      noIdentity: each('default:notes/open'),
    });
    return answers;
  });
});

/**
 * The capability each member's lineage refusal names (src/core/rust-engine/members.ts).
 */
const LINEAGE_CAPABILITY = { resolveAliases: 'pages', searchKeyword: 'keyword_search', searchTitles: 'keyword_search' } as const;

/** The parts of a refusal that pin it: its code, its capability, its detail line and its named refusal (none). */
function refusalShape(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { thrown: error };
  const e = error as Error & { code?: unknown; reason?: unknown; detail?: unknown };
  return { code: e.code, reason: e.reason, detail: e.detail, named: namedRefusalOf(error) ?? null };
}

/**
 * The named limit: one lineage read of `member` on one arm. On Rust it must end on the typed refusal, with its exact
 * code, capability and detail (the page policy check, store-members/private-provenance.ts storePageTextPolicy), and
 * the error is rethrown so the harness counts it as refused. On the SQL arms it reads the member's pages and no other.
 */
async function lineageRead(engine: BrainEngine, backend: ParityBackend, member: (typeof MEMBERS)[number]): Promise<string[]> {
  await fixture(engine, backend);
  const read = () => withCallerAccess({ identity: ALICE, hidePrivate: true, lineage: true }, async () => {
    if (member === 'resolveAliases') {
      const refs = (await engine.resolveAliases(['zephyr'], { sourceIds: ['default', RULED], excludePrivate: true } as never)).get('zephyr') ?? [];
      return sorted(refs.map(r => `${r.source_id}:${r.slug}`));
    }
    const found = await engine[member]('zephyr', { limit: 20, excludePrivate: true });
    return sorted(found.map(r => `${r.source_id}:${r.slug}`));
  });
  if (backend === 'rust') {
    const outcome = await read().then(rows => ({ served: rows }), (error: unknown) => ({ error }));
    const capability = LINEAGE_CAPABILITY[member];
    const what = `${member} (excludePrivate for a caller whose member pages, grants or lineage widen the policy)`;
    expect('error' in outcome ? refusalShape(outcome.error) : outcome).toEqual({
      code: 'engine_capability_missing',
      reason: capability,
      detail: `member=${what} capability=${capability} outcome=none written=nothing`,
      named: null,
    });
    throw (outcome as { error: unknown }).error;
  }
  const rows = await read();
  expect(rows).toEqual(['default:notes/kept-alice', 'default:notes/open']);
  return rows;
}

describe('C1 carry: a lineage read for a remote member', () => {
  parityTest('resolveAliases for a member reading with lineage hides every page the member may not read, on every arm', {
    methods: ['putPage', 'sealChunks', 'setPageAliases', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'resolveAliases'],
  }, (engine, backend) => lineageRead(engine, backend, 'resolveAliases'));
  parityTest('searchKeyword for a member reading with lineage hides every page the member may not read, on every arm', {
    methods: ['putPage', 'sealChunks', 'setPageAliases', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'searchKeyword'],
  }, (engine, backend) => lineageRead(engine, backend, 'searchKeyword'));
  parityTest('searchTitles for a member reading with lineage hides every page the member may not read, on every arm', {
    methods: ['putPage', 'sealChunks', 'setPageAliases', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'searchTitles'],
  }, (engine, backend) => lineageRead(engine, backend, 'searchTitles'));
});

// The caller case is served by the Rust store (its typed refusal fails the case); only the lineage reads refuse.
test('the Rust arm compares every caller case of this file and refuses only the lineage reads', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-caller-page-reads.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: MEMBERS.length, diverged: 0 });
});
