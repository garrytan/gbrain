/**
 * BrainEngine parity: a remote caller's keyword reads serve on every arm, and readable text is scored the same way.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: no keyword member refuses a remote read's visible-keyword hook (SearchOpts.visibleKeyword,
 *    search/visible-keyword.ts). searchTitles and countKeywordPages answer it beside the page policy on every arm, equal
 *    to PGLite. searchKeyword hands its rows to the hook, which redacts the parent's hidden citation line and reads its
 *    score again over the text the caller can read: Postgres equals PGLite, and the Rust arm either equals PGLite or
 *    refuses only for the raw_sql capability the hook's citation witness (search/evidence.ts) reads with, never for
 *    the option. searchKeywordPages with `readable` (search/keyword-rescore.ts) scores exactly the given chunk ids over
 *    the given texts, with scores identical to PGLite's, under the page policy and the safe chunks rule a remote read
 *    passes too.
 *  - Regression: the Rust keyword members refused every option they do not list, so the function-valued hook made a
 *    remote keyword read on a Rust brain refuse with engine_capability_missing before any arm ran. Rust's
 *    searchKeywordPages ignored `readable` and answered the stored text's page window, so a redacted row kept a score
 *    the hidden text had raised.
 *  - Why existing coverage misses it: test/hidden-citation-keyword-recall.test.ts runs PGLite and Postgres only, and
 *    search-privacy.test.ts passes no hook and no `readable`.
 *  - Seam: none. Real engines and the real hook. These are plain tests over every open arm, not parity cases: a parity
 *    case counts any typed refusal on the Rust arm as a pass, and both regressions are refusals or wrong scores. The one
 *    refusal accepted here is named exactly: the witness's executeRaw on an engine without raw_sql.
 *    The Rust arm runs with GBRAIN_TEST_RUST_ARM=1 (CI's rust-addon-required lane runs every file here with it).
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { SearchOpts, SearchResult } from '../../src/core/types.ts';
import { resolveExcludePrivatePages, __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { visibleKeywordFor } from '../../src/core/search/visible-keyword.ts';
import { parityArms, resetArm, type ParityArm, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';

const { arms } = parityArms(testBackends());

const PARENT_TEXT = 'quokka quokka xy\n\n- **2026-12-01** | notes/hidden — zebra';
const CODE_TEXT = 'quokka zebra helper code';

async function seed(engine: BrainEngine): Promise<void> {
  __resetPrivateVisibilityCacheForTests();
  await seedPage(engine, { slug: 'notes/hidden', input: { type: 'note', title: 'Hidden', compiled_truth: 'hidden source zebra', timeline: '', frontmatter: { visibility: 'private' } },
    chunks: [chunk(0, 'hidden source zebra')] });
  await seedPage(engine, { slug: 'people/parent', input: { type: 'person', title: 'Parent', compiled_truth: PARENT_TEXT, timeline: '' }, chunks: [chunk(0, PARENT_TEXT)] });
  await seedPage(engine, { slug: 'notes/other', input: { type: 'note', title: 'Other', compiled_truth: 'quokka other thing', timeline: '' }, chunks: [chunk(0, 'quokka other thing')] });
  await seedPage(engine, { slug: 'code/helper', input: { type: 'note', title: 'Helper', compiled_truth: CODE_TEXT, timeline: '' },
    chunks: [chunk(0, CODE_TEXT, { doc_comment: 'the quokka helper', symbol_name_qualified: 'helpers.quokkaZebra' })] });
}

function remoteCtx(engine: BrainEngine, backend: ParityBackend): OperationContext {
  return { engine, config: { engine: backend === 'rust' ? 'pglite' : backend }, remote: true, transport: 'stdio', dryRun: false,
    sourceId: 'default', takesHoldersAllowList: ['world'], logger: { info() {}, warn() {}, error() {} }, emitNotice() {} } as unknown as OperationContext;
}

/** The opts a remote search passes its keyword reads (ops/search.ts readOpts): the page policy, safe chunks and the hook. */
async function remoteOpts(engine: BrainEngine, backend: ParityBackend): Promise<SearchOpts> {
  return { excludePrivate: await resolveExcludePrivatePages(engine, true), requireSafeChunks: true, ...visibleKeywordFor(remoteCtx(engine, backend)) } as SearchOpts;
}

const rows = (list: SearchResult[]) => list.map(r => ({ slug: r.slug, text: r.chunk_text, score: r.score, relaxed: r.keyword_relaxed ?? false }));

/** Runs `scenario` on every open arm from an empty brain; a throw names the arm. Returns each arm's answer. */
async function onEveryArm<T>(scenario: (engine: BrainEngine, backend: ParityBackend) => Promise<T>): Promise<Array<{ backend: ParityBackend; value: T }>> {
  const out: Array<{ backend: ParityBackend; value: T }> = [];
  expect(arms().length).toBeGreaterThan(0);
  for (const arm of arms() as readonly ParityArm[]) {
    await resetArm(arm);
    await seed(arm.engine);
    try {
      out.push({ backend: arm.backend, value: await scenario(arm.engine, arm.backend) });
    } catch (error) {
      throw new Error(`[${arm.backend}] ${(error as Error).message}`);
    }
  }
  return out;
}

describe('engine parity: remote keyword reads with the visible-keyword hook', () => {
  test('searchTitles and countKeywordPages serve a remote read with the hook and equal PGLite', async () => {
    const answers = await onEveryArm(async (engine, backend) => {
      const opts = await remoteOpts(engine, backend);
      return { titles: rows(await engine.searchTitles('Parent', opts)).map(r => r.slug), count: await engine.countKeywordPages('quokka', opts) };
    });
    const [first, ...rest] = answers;
    expect(first!.backend).toBe('pglite');
    expect(first!.value).toEqual({ titles: ['people/parent'], count: 3 });
    for (const other of rest) expect({ backend: other.backend, value: other.value }).toEqual({ backend: other.backend, value: first!.value });
  }, 120_000);

  test('searchKeyword hands its rows to the hook: equal to PGLite, or on Rust refused only for the witness raw_sql read', async () => {
    const answers = await onEveryArm(async (engine, backend) => {
      const opts = await remoteOpts(engine, backend);
      try {
        return {
          strict: rows(await engine.searchKeyword('quokka', opts)),
          anyWord: rows(await engine.searchKeyword('quokka zebra', { ...opts, orFallback: true })),
        };
      } catch (error) {
        if (backend !== 'rust') throw error;
        return { refused: { code: (error as { code?: unknown }).code, message: (error as Error).message } };
      }
    });
    const [first, ...rest] = answers;
    // PGLite's own answer, so an equal answer on another arm is a checked one: the hidden line is gone from the parent.
    expect(first!.backend).toBe('pglite');
    const value = first!.value as { strict: ReturnType<typeof rows>; anyWord: ReturnType<typeof rows> };
    const parent = value.strict.find(r => r.slug === 'people/parent');
    expect(parent?.text).toBeDefined();
    expect(parent!.text).not.toContain('zebra');
    expect(value.strict.map(r => r.slug).sort()).toEqual(['code/helper', 'notes/other', 'people/parent']);
    for (const other of rest) {
      if (other.backend === 'rust' && 'refused' in other.value) {
        expect(other.value.refused).toEqual({ code: 'engine_capability_missing',
          message: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran." });
        continue;
      }
      expect({ backend: other.backend, value: other.value }).toEqual({ backend: other.backend, value: first!.value });
    }
  }, 120_000);
});

describe('engine parity: searchKeywordPages with readable', () => {
  test('scores exactly the given chunk ids over the given texts, equal to PGLite', async () => {
    const answers = await onEveryArm(async (engine, backend) => {
      const idOf = async (slug: string) => (await engine.getChunks(slug))[0]!.id as number;
      const parent = await idOf('people/parent'), code = await idOf('code/helper'), other = await idOf('notes/other');
      const slugOf = new Map([[parent, 'people/parent'], [code, 'code/helper'], [other, 'notes/other']]);
      const readable = { chunkIds: [parent, code, other, 987_654_321], texts: ['quokka xy', 'zebra', 'nothing matches here'] };
      readable.texts.push('quokka');
      const score = async (query: string, opts: SearchOpts | undefined) => {
        const got = await engine.searchKeywordPages(query, opts, { limit: readable.chunkIds.length, readable });
        return got.map(r => ({ slug: slugOf.get(Number(r.chunk_id)) ?? `unknown ${r.chunk_id}`, score: r.score })).sort((a, b) => a.slug.localeCompare(b.slug));
      };
      const stored = Object.fromEntries((await engine.searchKeywordPages('quokka', undefined, { limit: 10 })).map(r => [r.slug, r.score]));
      const policy = await remoteOpts(engine, backend);
      const { visibleKeyword: _hook, ...plain } = policy;
      return {
        plain: await score('quokka', undefined),
        phrase: await score('quokka helper', { keywordPhrase: true }),
        boosted: await score('quokka', { source_boosts: { 'people/': 1.5, 'code/': 0.5 } }),
        remote: await score('quokka', plain),
        stored,
      };
    });
    const [first, ...rest] = answers;
    expect(first!.backend).toBe('pglite');
    // Only the three chunks that exist answer, and each is scored over the given text, not the stored one.
    expect(first!.value.plain.map(r => r.slug)).toEqual(['code/helper', 'notes/other', 'people/parent']);
    const plain = Object.fromEntries(first!.value.plain.map(r => [r.slug, r.score]));
    expect(plain['notes/other']).toBe(0);
    expect(plain['people/parent']).toBeGreaterThan(0);
    expect(plain['people/parent']).not.toBe(first!.value.stored['people/parent']);
    expect(first!.value.remote).toEqual(first!.value.plain);
    expect(first!.value.boosted).not.toEqual(first!.value.plain);
    for (const other of rest) expect({ backend: other.backend, value: other.value }).toEqual({ backend: other.backend, value: first!.value });
  }, 120_000);
});
