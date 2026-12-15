/**
 * C1 carry parity: the chunk windows an MCP search or query fetches for evidence delivery (`getChunkWindows`,
 * src/core/search/evidence-delivery.ts) under `excludePrivate`, for each kind of remote caller, on every arm (PGLite
 * always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under `excludePrivate` a window read returns only the pages the caller's page policy
 *    (`privatePagesFilterForCaller('p')`, src/core/search/private-visibility.ts) keeps, and only pages that pass the
 *    safe-chunk fence an `excludePrivate` read implies. A page kept to named readers is withheld from a stranger and
 *    shown to its reader; a private page is shown only with a private-readable grant; a page short of the safe fence
 *    is withheld unless the read says `requireSafeChunks: false` (it then comes back unsealed, with no chunk text).
 *    Every arm gives the same answer.
 *  - Named limit: a member reading with lineage renders the lineage form of the page policy, which the store does not
 *    model. The Rust arm must end that read on the typed refusal with its exact code, capability and detail (fail
 *    closed, nothing read); the SQL arms pin the pages it may read.
 *  - Regression: the Rust store member refused `excludePrivate` and `requireSafeChunks` outright, so evidence delivery
 *    on a Rust brain swallowed the refusal (evidence-delivery.ts `fetch_failed`) and an MCP search or query lost its
 *    chunk window.
 *  - Why existing coverage misses it: test/engine-parity/search-private-fence.test.ts counts the typed refusal as an
 *    accepted Rust outcome, and test/engine-parity/chunks.test.ts reads windows without `excludePrivate`.
 *  - Seam: none. Real engines and the typed members.
 *
 * Strict: a typed `engine_capability_missing` in a caller case is a failure, and the completion check below proves
 * every selected arm reached the member.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally, sorted, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { namedRefusalOf } from '../../src/core/rust-engine/errors.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();

afterAll(() => {
  for (const backend of selected()) expect(reached.has(`${backend}:getChunkWindows`), `${backend}:getChunkWindows not reached`).toBe(true);
});

const ALICE = ['member:alice-example'];
const BOB = ['member:bob-example'];

/** One page per rule: [slug, frontmatter]. */
const PAGES: Array<[slug: string, frontmatter: Record<string, unknown>]> = [
  ['notes/open', {}],
  ['notes/kept-alice', { readable_by: ['member:alice-example'] }],
  ['notes/secret', { visibility: 'private' }],
  ['notes/fence-short', {}],
];

/** Writes the pages with one sealed chunk each, puts one page short of the safe fence, and returns the requests. */
async function fixture(engine: BrainEngine): Promise<{ slugOf: Map<number, string>; requests: Array<{ page_id: number; from_index: number; to_index: number; priority: number }> }> {
  for (const [slug, frontmatter] of PAGES) {
    const text = `heron window text of ${slug}.`;
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: text, timeline: '', frontmatter });
    await installChunks(engine, slug, [chunk(0, text)]);
  }
  // Sealed text, but a chunker version short of the safe fence: only a safe-chunk read drops it.
  await engine.setChunkerVersion('notes/fence-short', 3);
  const slugOf = new Map<number, string>();
  for (const [slug] of PAGES) slugOf.set((await engine.getPage(slug))!.id, slug);
  const requests = [...slugOf.keys()].map((page_id, i) => ({ page_id, from_index: 0, to_index: 5, priority: i }));
  return { slugOf, requests };
}

type Scope = { excludePrivate?: boolean; requireSafeChunks?: boolean };

/** The window read: `slug:sealed:chunk texts` per page returned. A typed refusal fails the case. */
async function windows(engine: BrainEngine, backend: ParityBackend, f: Awaited<ReturnType<typeof fixture>>, scope: Scope): Promise<string[]> {
  try {
    const pages = await engine.getChunkWindows(f.requests, { chunkSources: ['compiled_truth'], maxRows: 50, ...scope });
    reached.add(`${backend}:getChunkWindows`);
    return sorted(pages.map(p => `${f.slugOf.get(p.page_id)}:${p.sealed}:${p.chunks.map(c => c.chunk_text).join('|')}`));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`getChunkWindows: typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

const row = (slug: string) => `${slug}:true:heron window text of ${slug}.`;
/** A page short of the safe fence comes back unsealed and with no chunk text. */
const SHORT = 'notes/fence-short:false:';

describe('C1 carry: chunk windows for a remote caller under excludePrivate', () => {
  parityTest('getChunkWindows withholds each page the caller may not read and shows it to its reader, on every arm', {
    methods: ['putPage', 'sealChunks', 'setChunkerVersion', 'getPage', 'getChunkWindows'],
  }, async (engine, backend) => {
    const f = await fixture(engine);
    const read = (access: Parameters<typeof withCallerAccess>[0] | null, scope: Scope = { excludePrivate: true }) =>
      access ? withCallerAccess(access, () => windows(engine, backend, f, scope)) : windows(engine, backend, f, scope);
    const answers = {
      off: await read(null, {}),
      noCaller: await read(null),
      member: await read({ identity: ALICE, hidePrivate: true }),
      memberGranted: await read({ identity: ALICE, privateReadableSources: ['default'], hidePrivate: true }),
      stranger: await read({ identity: BOB, hidePrivate: true }),
      strangerGranted: await read({ identity: BOB, privateReadableSources: ['default'], hidePrivate: true }),
      noIdentity: await read({ hidePrivate: true }),
      // A remote world-only reader: no member identity, no grant, not the owner, no lineage, remote-restricted.
      worldOnly: await read({ identity: [], privateReadableSources: [], hidePrivate: true, restricted: true, owner: false, lineage: false }),
      memberNoFence: await read({ identity: ALICE, hidePrivate: true }, { excludePrivate: true, requireSafeChunks: false }),
      fenceOnly: await read(null, { requireSafeChunks: true }),
    };
    expect(answers).toEqual({
      off: sorted([SHORT, row('notes/kept-alice'), row('notes/open'), row('notes/secret')]),
      noCaller: [row('notes/open')],
      member: sorted([row('notes/kept-alice'), row('notes/open')]),
      memberGranted: sorted([row('notes/kept-alice'), row('notes/open'), row('notes/secret')]),
      stranger: [row('notes/open')],
      strangerGranted: sorted([row('notes/open'), row('notes/secret')]),
      noIdentity: [row('notes/open')],
      worldOnly: [row('notes/open')],
      memberNoFence: sorted([SHORT, row('notes/kept-alice'), row('notes/open')]),
      fenceOnly: sorted([row('notes/kept-alice'), row('notes/open'), row('notes/secret')]),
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

describe('C1 carry: a lineage window read for a remote member', () => {
  parityTest('getChunkWindows for a member reading with lineage hides every page the member may not read, on every arm', {
    methods: ['putPage', 'sealChunks', 'setChunkerVersion', 'getPage', 'getChunkWindows'],
  }, async (engine, backend) => {
    const f = await fixture(engine);
    const read = () => withCallerAccess({ identity: ALICE, hidePrivate: true, lineage: true }, async () =>
      sorted((await engine.getChunkWindows(f.requests, { chunkSources: ['compiled_truth'], maxRows: 50, excludePrivate: true }))
        .map(p => f.slugOf.get(p.page_id)!)));
    if (backend === 'rust') {
      const outcome = await read().then(rows => ({ served: rows }), (error: unknown) => ({ error }));
      const what = 'getChunkWindows (excludePrivate for a caller whose member pages, grants or lineage widen the policy)';
      expect('error' in outcome ? refusalShape(outcome.error) : outcome).toEqual({
        code: 'engine_capability_missing',
        reason: 'chunks',
        detail: `member=${what} capability=chunks outcome=none written=nothing`,
        named: null,
      });
      throw (outcome as { error: unknown }).error;
    }
    const rows = await read();
    expect(rows).toEqual(['notes/kept-alice', 'notes/open']);
    return rows;
  });
});

// The caller case is served by the Rust store (its typed refusal fails the case); only the lineage read refuses.
test('the Rust arm compares the caller case of this file and refuses only the lineage read', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-chunk-windows-private.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 1, diverged: 0 });
});
