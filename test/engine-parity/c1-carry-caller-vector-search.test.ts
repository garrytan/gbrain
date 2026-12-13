/**
 * C1 carry parity: `searchVector` under `excludePrivate` for a remote caller, on every arm (PGLite always; Postgres
 * with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under `excludePrivate` the vector read returns only the pages the caller's page policy
 *    (`privatePagesFilterForCaller('p')`) keeps, in the same order and with the same scores on every arm. The callers:
 *    the record an MCP stdio connection reads under (`remoteCallerAccess` with no credential), a member with a reader
 *    identity, a stranger, and no caller record at all (the callerless read, whose answer must not move). A private
 *    page and the pages kept to named readers stay hidden for each caller that may not read them.
 *  - Named limit: a member reading with lineage renders the lineage form of the page policy, which the store does not
 *    model. The Rust arm ends that read on the typed refusal with its exact code, capability and detail (fail closed,
 *    nothing read), as the keyword reads do (test/engine-parity/c1-carry-caller-page-reads.test.ts).
 *  - Regression: the Rust store member sent the vector read without the caller tiers, so the policy check refused
 *    every caller record ("excludePrivate for a caller whose member pages, grants or lineage widen the policy"), and an
 *    MCP query on a Rust brain stopped on that refusal while its keyword arm was served.
 *  - Why existing coverage misses it: the vector parity files read with no caller record.
 *  - Seam: none. Real engines and the typed members.
 *
 * Strict: a typed `engine_capability_missing` in the caller case is a failure, and the completion check below proves
 * every selected arm reached `searchVector`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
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
  for (const backend of selected()) expect(reached.has(`${backend}:searchVector`), `${backend}:searchVector not reached`).toBe(true);
});

const DIMS = 1536;

/** Words hashed into 384 slots, length 1, then zero-padded (the embedder of test/engine-parity/vector-score-order.test.ts). */
function fixedVector(text: string): Float32Array {
  const v = new Array<number>(384).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 2166136261;
    for (const c of word) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
    v[h % 384] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  const out = new Float32Array(DIMS);
  v.forEach((x, i) => { out[i] = x / norm; });
  return out;
}

/** pgvector's score in PGLite: float32 sums in index order, the similarity in float64, clamped; `1 - (1 - sim)`. */
function pgReference(a: Float32Array, b: Float32Array): number {
  const f = Math.fround;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot = f(dot + f(a[i] * b[i]));
    na = f(na + f(a[i] * a[i]));
    nb = f(nb + f(b[i] * b[i]));
  }
  const similarity = Math.min(1, Math.max(-1, dot / Math.sqrt(na * nb)));
  return 1 - (1 - similarity);
}

const ALICE = ['member:alice-example'];
const BOB = ['member:bob-example'];
const QUERY = fixedVector('zephyr quartz lantern harbor');

/** [slug, frontmatter, chunk text]. The private page matches the query best, so hiding it is never vacuous. */
const PAGES: Array<[slug: string, frontmatter: Record<string, unknown>, text: string]> = [
  ['notes/secret', { visibility: 'private' }, 'zephyr quartz lantern harbor'],
  ['notes/open-a', {}, 'zephyr quartz lantern tide'],
  ['notes/kept-alice', { readable_by: ['member:alice-example'] }, 'zephyr quartz amber stone'],
  ['notes/open-b', {}, 'zephyr quartz meadow river'],
  ['notes/kept-charlie', { readable_by: ['member:charlie-example'] }, 'zephyr maple cedar pine'],
  ['notes/open-c', {}, 'zephyr willow birch aspen'],
];
const VECTORS = new Map(PAGES.map(([slug, , text]) => [slug, fixedVector(text)]));

async function fixture(engine: BrainEngine): Promise<void> {
  for (const [slug, frontmatter, text] of PAGES) {
    await seedPage(engine, {
      slug,
      input: { type: 'note', title: slug, compiled_truth: text, timeline: '', frontmatter },
      chunks: [chunk(0, text, { embedding: VECTORS.get(slug)! })],
    });
  }
}

/** The rows of one read, in order, each score checked against PGLite's pgvector float (exact; 1e-6 on Postgres). */
function rows(found: SearchResult[], backend: ParityBackend, label: string): string[] {
  for (const r of found) {
    const reference = pgReference(QUERY, VECTORS.get(r.slug)!);
    if (backend !== 'postgres') expect([`${label}: ${r.slug} ${r.score}`, Object.is(r.score, reference)]).toEqual([`${label}: ${r.slug} ${reference}`, true]);
    else expect(Math.abs(r.score - reference)).toBeLessThanOrEqual(1e-6);
  }
  return found.map(r => `${r.source_id}:${r.slug}`);
}

describe('C1 carry: searchVector for a remote caller', () => {
  parityTest('searchVector keeps every page the caller may not read hidden, in the same order and with the same scores, on every arm', {
    methods: ['putPage', 'sealChunks', 'searchVector'],
  }, async (raw, backend) => {
    await fixture(raw);
    const e = strict(raw, backend);
    const search = (label: string, excludePrivate: boolean) => async () => rows(await e.searchVector(QUERY, { limit: 20, excludePrivate }), backend, label);
    // The record an MCP stdio connection with no credential reads under (src/mcp/dispatch.ts).
    const record: Partial<CallerAccess> = await remoteCallerAccess(raw, undefined, [], 'stdio');
    const answers = {
      unfiltered: await search('unfiltered', false)(),
      callerless: await search('callerless', true)(),
      stdioRecord: await withCallerAccess(record, search('stdioRecord', true)),
      member: await withCallerAccess({ identity: ALICE, hidePrivate: true }, search('member', true)),
      stranger: await withCallerAccess({ identity: BOB, hidePrivate: true }, search('stranger', true)),
    };
    const open = ['default:notes/open-a', 'default:notes/open-b', 'default:notes/open-c'];
    expect(answers).toEqual({
      // Not vacuous: the unfiltered read returns every page, the private page first.
      unfiltered: ['default:notes/secret', 'default:notes/open-a', 'default:notes/kept-alice', 'default:notes/open-b', 'default:notes/kept-charlie', 'default:notes/open-c'],
      callerless: ['default:notes/open-a', 'default:notes/open-b', 'default:notes/open-c'],
      stdioRecord: open,
      member: ['default:notes/open-a', 'default:notes/kept-alice', 'default:notes/open-b', 'default:notes/open-c'],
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

describe('C1 carry: a lineage vector read for a remote member', () => {
  parityTest('searchVector for a member reading with lineage hides every page the member may not read, on every arm', {
    methods: ['putPage', 'sealChunks', 'searchVector'],
  }, async (engine, backend) => {
    await fixture(engine);
    const read = () => withCallerAccess({ identity: ALICE, hidePrivate: true, lineage: true }, async () =>
      (await engine.searchVector(QUERY, { limit: 20, excludePrivate: true })).map(r => `${r.source_id}:${r.slug}`));
    if (backend === 'rust') {
      const outcome = await read().then(found => ({ served: found }), (error: unknown) => ({ error }));
      const what = 'searchVector (excludePrivate for a caller whose member pages, grants or lineage widen the policy)';
      expect('error' in outcome ? refusalShape(outcome.error) : outcome).toEqual({
        code: 'engine_capability_missing',
        reason: 'vector_search',
        detail: `member=${what} capability=vector_search outcome=none written=nothing`,
        named: null,
      });
      throw (outcome as { error: unknown }).error;
    }
    const found = await read();
    expect(found).toEqual(['default:notes/open-a', 'default:notes/kept-alice', 'default:notes/open-b', 'default:notes/open-c']);
    return found;
  });
});

// The caller case is served by the Rust store (its typed refusal fails the case); only the lineage read refuses.
test('the Rust arm compares the caller case of this file and refuses only the lineage read', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-caller-vector-search.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 1, diverged: 0 });
});
