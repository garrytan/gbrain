/**
 * BrainEngine parity: a remote caller's keyword reads serve on every arm, and readable text is scored the same way.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: no keyword member refuses a remote read's visible-keyword hook (SearchOpts.visibleKeyword,
 *    search/visible-keyword.ts). searchTitles and countKeywordPages answer it beside the page policy on every arm, equal
 *    to PGLite. searchKeyword hands its rows to the hook, which redacts the parent's hidden citation line and reads its
 *    score again over the text the caller can read: Postgres and the Rust arm equal PGLite. The hook's citation witness
 *    (search/evidence.ts) reads through typed members every arm serves, so no arm refuses. searchKeywordPages with `readable` (search/keyword-rescore.ts) scores exactly the given chunk ids over
 *    the given texts, with scores identical to PGLite's, under the page policy and the safe chunks rule a remote read
 *    passes too.
 *  - Regression: the Rust keyword members refused every option they do not list, so the function-valued hook made a
 *    remote keyword read on a Rust brain refuse with engine_capability_missing before any arm ran. Rust's
 *    searchKeywordPages ignored `readable` and answered the stored text's page window, so a redacted row kept a score
 *    the hidden text had raised. The witness then read page refs and chunk matches with executeRaw, which a Rust brain
 *    refuses (raw_sql capability), so the remote keyword read still refused there. A segmented page without usable
 *    citation marks (a legacy writer's rows, or cut-state rows marked null) was judged through the raw-SQL segment
 *    read, so on a Rust brain the whole remote read refused even when the page cites nothing hidden; it is now judged
 *    from its stored segment texts through readSegmentTexts, which every arm serves.
 *  - Why existing coverage misses it: test/hidden-citation-keyword-recall.test.ts runs PGLite and Postgres only, and
 *    search-privacy.test.ts passes no hook and no `readable`.
 *  - Seam: none. Real engines and the real hook, as parity cases, so the Rust arm's run counts as "equal to PGLite" in
 *    the harness's tally (CI's rust-addon-required lane runs every file here with GBRAIN_TEST_RUST_ARM=1 and needs that
 *    count). Every regression here was a refusal or a wrong score, and the harness counts a typed refusal on the Rust
 *    arm as a pass, so each scenario rethrows any error as a plain one (`served`): a refusal fails the case. The
 *    concrete answers are asserted inside each scenario, on every arm.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { SearchOpts, SearchResult } from '../../src/core/types.ts';
import { resolveExcludePrivatePages, withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { visibleKeywordFor } from '../../src/core/search/visible-keyword.ts';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { publishCitedSegmentedPage as seedSegmented } from '../helpers/page-body-fixtures.ts';

const { parityTest } = parityArms(testBackends());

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

/**
 * Segmented pages under their own words, so the inline cases above keep their answers. notes/seg-clean cites only a
 * readable page; people/seg-parent cites the private page (its hidden word is wombatsecret). The numbat pages carry no
 * usable citation marks, so judging them needs their segment texts: notes/seg-unmarked, notes/seg-legacy-cites and
 * people/seg-legacy-hidden were written before the segmenter marked citations (no cite key); notes/seg-null and
 * people/seg-null-hidden hold a cut-state row the segmenter could not judge (cite: null). Their hidden word is
 * numbatsecret.
 */
async function seedSegmentedPages(engine: BrainEngine): Promise<void> {
  await seedSegmented(engine, 'notes/seg-clean', [
    { text: '# Seg clean\nwombat segmented clean text\n', cite: [] },
    { text: '- **2026-12-02** | notes/other — wombat public citation\n', cite: ['notes/other'] },
  ]);
  await seedSegmented(engine, 'people/seg-parent', [
    { text: '# Seg parent\nwombat public segment\n', cite: [] },
    { text: '- **2026-12-01** | notes/hidden — wombatsecret\n', cite: ['notes/hidden'] },
  ]);
  await seedSegmented(engine, 'notes/seg-unmarked', [{ text: '# Seg unmarked\nnumbat unmarked segment\n' }, { text: 'numbat second segment\n' }]);
  await seedSegmented(engine, 'notes/seg-legacy-cites', [
    { text: '# Seg legacy\nnumbat legacy segment\n' },
    { text: '- **2026-12-02** | notes/other — numbat legacy citation\n' },
  ]);
  await seedSegmented(engine, 'notes/seg-null', [
    { text: '# Seg null\nnumbat null segment\n', cite: [] },
    { text: '- **2026-12-02** | notes/other — numbat null citation\n', cite: null },
  ]);
  await seedSegmented(engine, 'people/seg-legacy-hidden', [
    { text: '# Seg legacy hidden\nnumbat public legacy\n' },
    { text: '- **2026-12-01** | notes/hidden — numbatsecret\n' },
  ]);
  await seedSegmented(engine, 'people/seg-null-hidden', [
    { text: '# Seg null hidden\nnumbat public null\n', cite: [] },
    { text: '- **2026-12-01** | notes/hidden — numbatsecret\n', cite: null },
  ]);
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

/**
 * A scenario that may not stop on a refusal: every regression this file guards was a typed refusal on the Rust arm,
 * which the harness would count as a pass. A refusal (or any error) is rethrown as a plain error, so the arm fails;
 * the harness also fails a case whose engine raised a refusal the scenario caught.
 */
function served<T>(scenario: (engine: BrainEngine, backend: ParityBackend) => Promise<T>) {
  return async (engine: BrainEngine, backend: ParityBackend): Promise<T> => {
    try {
      await seed(engine);
      return await scenario(engine, backend);
    } catch (error) {
      throw new Error(`the remote keyword read did not serve: ${(error as Error).message}`);
    }
  };
}

describe('engine parity: remote keyword reads with the visible-keyword hook', () => {
  parityTest('searchTitles and countKeywordPages serve a remote read with the hook and equal PGLite',
    { methods: ['searchTitles', 'countKeywordPages'], timeout: 120_000 }, served(async (engine, backend) => {
      const opts = await remoteOpts(engine, backend);
      const value = { titles: rows(await engine.searchTitles('Parent', opts)).map(r => r.slug), count: await engine.countKeywordPages('quokka', opts) };
      expect(value).toEqual({ titles: ['people/parent'], count: 3 });
      return value;
    }));

  parityTest('searchKeyword hands its rows to the hook: every arm equals PGLite', { methods: ['searchKeyword'], timeout: 120_000 },
    served(async (engine, backend) => {
      const opts = await remoteOpts(engine, backend);
      const value = {
        strict: rows(await engine.searchKeyword('quokka', opts)),
        anyWord: rows(await engine.searchKeyword('quokka zebra', { ...opts, orFallback: true })),
      };
      // Checked on every arm, so an equal answer is a checked one: the hidden line is gone from the parent.
      const parent = value.strict.find(r => r.slug === 'people/parent');
      expect(parent?.text).toBeDefined();
      expect(parent!.text).not.toContain('zebra');
      expect(value.strict.map(r => r.slug).sort()).toEqual(['code/helper', 'notes/other', 'people/parent']);
      return value;
    }));

  // people/best-p's first chunk matches `kiwifruit OR mangosecret` only on a word inside its citation of the private page;
  // its second chunk holds the readable word twice. The page is shown by its best readable chunk with that chunk's score,
  // exactly as for a query whose extra word nothing holds, so the answer does not tell the caller the hidden word exists.
  parityTest('searchKeyword shows a page by its best readable chunk, never one a hidden word chose: every arm equals PGLite',
    { methods: ['searchKeyword'], timeout: 120_000 }, served(async (engine, backend) => {
      const a = `# Best\n\nplain intro text\n\n- **2026-12-01** | notes/hidden — ${Array(15).fill('mangosecret').join(' ')}`;
      const b = '## Notes\n\nThe kiwifruit plan and the kiwifruit review.';
      const q = '# Other\n\nA kiwifruit mention among other words here.';
      await seedPage(engine, { slug: 'people/best-p', input: { type: 'person', title: 'Best', compiled_truth: `${a}\n\n${b}`, timeline: '' }, chunks: [chunk(0, a), chunk(1, b)] });
      await seedPage(engine, { slug: 'people/best-q', input: { type: 'person', title: 'Other', compiled_truth: q, timeline: '' }, chunks: [chunk(0, q)] });
      const opts = await remoteOpts(engine, backend);
      const read = async (query: string) => rows(await engine.searchKeyword(query, opts)).filter(r => r.slug.startsWith('people/best-'));
      const value = { hidden: await read('kiwifruit OR mangosecret'), absent: await read('kiwifruit OR plumabsent') };
      expect(value.hidden).toEqual(value.absent);
      expect(value.hidden.map(r => [r.slug, r.text])).toEqual([['people/best-p', b], ['people/best-q', q]]);
      return value;
    }));
});

describe('engine parity: remote keyword reads of segmented pages', () => {
  // A page stored in segments is read only by the brain owner: for any other remote caller the hook closes it whatever it
  // cites, so no keyword row of it is witnessed on any arm and no word only it holds finds anything.
  const asOwner = <T>(run: () => Promise<T>): Promise<T> => withCallerAccess({ owner: true }, run);
  parityTest('searchKeyword closes a segmented page to a caller who is not the brain owner and keeps it for the owner: every arm equals PGLite',
    { methods: ['searchKeyword'], timeout: 120_000 }, served(async (engine, backend) => {
      await seedSegmentedPages(engine);
      const opts = await remoteOpts(engine, backend);
      const read = async (o: SearchOpts) => ({
        strict: rows(await engine.searchKeyword('wombat', o)),
        anyWord: rows(await engine.searchKeyword('wombat wombatsecret', { ...o, orFallback: true })),
        hiddenOnly: rows(await engine.searchKeyword('wombatsecret', o)),
      });
      const nonOwner = await read(opts);
      // The Rust arm refuses an owner's widened private-page policy (keyword_search capability), so the owner's read is checked on the arms that serve it.
      const owner = backend === 'rust' ? null : await asOwner(async () => read({ ...opts, ...visibleKeywordFor(remoteCtx(engine, backend)) } as SearchOpts));
      const value = { nonOwner };
      expect(value.nonOwner).toEqual({ strict: [], anyWord: [], hiddenOnly: [] });
      if (owner) {
        // The owner keeps the readable segmented page, bytes unchanged; the page citing the private page still fails closed under the hook.
        expect(owner.strict.map(r => [r.slug, r.text])).toEqual([['notes/seg-clean', '# Seg clean\nwombat segmented clean text\n']]);
        expect(owner.anyWord.map(r => r.slug)).toEqual(['notes/seg-clean']);
        expect(owner.hiddenOnly).toEqual([]);
      }
      return value;
    }));

  parityTest('segmented pages without usable citation marks (legacy writer, cite: null cut rows): closed to a non-owner, served to the owner, every arm equals PGLite',
    { methods: ['searchKeyword'], timeout: 120_000 }, served(async (engine, backend) => {
      await seedSegmentedPages(engine);
      const opts = await remoteOpts(engine, backend);
      const read = async (o: SearchOpts) => ({
        strict: rows(await engine.searchKeyword('numbat', o)),
        anyWord: rows(await engine.searchKeyword('numbat numbatsecret', { ...o, orFallback: true })),
        hiddenOnly: rows(await engine.searchKeyword('numbatsecret', o)),
      });
      const nonOwner = await read(opts);
      // The Rust arm refuses an owner's widened private-page policy (keyword_search capability), so the owner's read is checked on the arms that serve it.
      const owner = backend === 'rust' ? null : await asOwner(async () => read({ ...opts, ...visibleKeywordFor(remoteCtx(engine, backend)) } as SearchOpts));
      const value = { nonOwner };
      // Never a refusal and never a silent omission of a readable page that is not segmented; a segmented page is closed.
      expect(value.nonOwner).toEqual({ strict: [], anyWord: [], hiddenOnly: [] });
      const readable = ['notes/seg-legacy-cites', 'notes/seg-null', 'notes/seg-unmarked'];
      if (owner) {
        expect(owner.strict.map(r => r.slug).sort()).toEqual(readable);
        expect(owner.strict.find(r => r.slug === 'notes/seg-unmarked')?.text).toBe('# Seg unmarked\nnumbat unmarked segment\n');
        expect(owner.anyWord.map(r => r.slug).sort()).toEqual(readable);
        expect(owner.hiddenOnly).toEqual([]);
        expect(JSON.stringify(owner)).not.toContain('numbatsecret');
      }
      expect(JSON.stringify(value.nonOwner)).not.toContain('numbatsecret');
      return value;
    }));
});

describe('engine parity: searchKeywordPages with readable', () => {
  parityTest('scores exactly the given chunk ids over the given texts, equal to PGLite', { methods: ['searchKeywordPages', 'getChunks'], timeout: 120_000 },
    served(async (engine, backend) => {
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
      const { visibleKeyword: _hook, ...plainPolicy } = policy;
      const value = {
        plain: await score('quokka', undefined),
        phrase: await score('quokka helper', { keywordPhrase: true }),
        boosted: await score('quokka', { source_boosts: { 'people/': 1.5, 'code/': 0.5 } }),
        remote: await score('quokka', plainPolicy),
        stored,
      };
      // Only the three chunks that exist answer, and each is scored over the given text, not the stored one.
      expect(value.plain.map(r => r.slug)).toEqual(['code/helper', 'notes/other', 'people/parent']);
      const plain = Object.fromEntries(value.plain.map(r => [r.slug, r.score]));
      expect(plain['notes/other']).toBe(0);
      expect(plain['people/parent']).toBeGreaterThan(0);
      expect(plain['people/parent']).not.toBe(value.stored['people/parent']);
      expect(value.remote).toEqual(value.plain);
      expect(value.boosted).not.toEqual(value.plain);
      return value;
    }));
});

describe('engine parity: searchKeywordPages with readable and slug handles', () => {
  // A page a slug handle names scores (1 + rank) * factor over its text, ahead of every text match; `handles` asks the readable
  // score for that form (the rows of the pages statement), and without it a chunk is scored by its text match alone.
  parityTest('a page a slug handle names keeps its handle score over the readable text, equal to PGLite',
    { methods: ['searchKeywordPages', 'getChunks'], timeout: 120_000 }, served(async (engine) => {
      await seedPage(engine, { slug: 'people/zorblat-example', input: { type: 'person', title: 'Zorblat Example', compiled_truth: 'Public profile text', timeline: '' }, chunks: [chunk(0, 'Public profile text')] });
      await seedPage(engine, { slug: 'notes/zorblat-mention', input: { type: 'note', title: 'Mention', compiled_truth: 'zorblat-example here', timeline: '' }, chunks: [chunk(0, 'zorblat-example here')] });
      const idOf = async (slug: string) => (await engine.getChunks(slug))[0]!.id as number;
      const named = await idOf('people/zorblat-example'), mention = await idOf('notes/zorblat-mention');
      const slugOf = new Map([[named, 'named'], [mention, 'mention']]);
      const score = async (query: string, readable: { chunkIds: number[]; texts: string[]; handles?: boolean }, opts?: SearchOpts) =>
        Object.fromEntries((await engine.searchKeywordPages(query, opts, { limit: 2, readable })).map(r => [slugOf.get(Number(r.chunk_id))!, r.score]));
      const texts = ['Public profile text', 'zorblat-example here'];
      const read = { chunkIds: [named, mention], texts };
      const stored = Object.fromEntries((await engine.searchKeywordPages('zorblat-example', undefined, { limit: 2 })).map(r => [r.slug, r.score]));
      const value = {
        stored,
        withHandles: await score('zorblat-example', { ...read, handles: true }),
        withoutHandles: await score('zorblat-example', read),
        boosted: await score('zorblat-example', { ...read, handles: true }, { source_boosts: { 'people/': 1.5 } }),
        notAHandle: await score('zorblat example', { ...read, handles: true }),
        quoted: await score('"zorblat-example" OR other', { ...read, handles: true }),
        excluded: await score('zorblat-example -draft', { ...read, handles: true }),
      };
      // The named page's text holds no match, so only the handle arm scores it: (1 + 0) * factor, the score its stored text earns
      // in the statement, never 0. The plain match stays a text score below 1.
      expect(value.withHandles.named).toBeGreaterThanOrEqual(1);
      expect(value.withHandles.named).toBe(value.stored['people/zorblat-example']);
      expect(value.withHandles.mention).toBeGreaterThan(0);
      expect(value.withHandles.mention).toBeLessThan(1);
      expect(value.withoutHandles.named).toBeLessThan(0.001);
      expect(value.withoutHandles.mention).toBe(value.withHandles.mention);
      expect(value.boosted.named).toBe(1.5);
      expect(value.quoted.named).toBe(value.withHandles.named);
      expect(value.notAHandle.named).toBeLessThan(0.001);
      expect(value.excluded.named).toBeLessThan(0.001);
      return value;
    }));
});

describe('engine parity: slug-handle rows of a remote keyword read', () => {
  // A page a slug handle names scores (1 + rank) * factor. Two named pages with the same readable text, one of which
  // holds the query's words only in a citation of the private page: the remote caller's rows rank them by the readable
  // text, so they score the same and come back in the same order whichever page holds the hidden words.
  const seedPair = async (engine: BrainEngine, prefix: string, hiddenOn: 'alpha' | 'beta') => {
    for (const side of ['alpha', 'beta'] as const) {
      const text = `# Profile\n\nplain readable text\n\n- **2026-12-01** | notes/hidden — ${Array(15).fill(side === hiddenOn ? `${side} ${prefix}` : 'unrelated filler').join(' ')}`;
      await seedPage(engine, { slug: `people/${prefix}-${side}`, input: { type: 'person', title: 'Profile', compiled_truth: text, timeline: '' }, chunks: [chunk(0, text)] });
    }
  };
  parityTest('a handle row scores over the readable text, so the hidden words set neither score nor order: every arm equals PGLite',
    { methods: ['searchKeyword'], timeout: 120_000 }, served(async (engine, backend) => {
      await seedPair(engine, 'zeta', 'alpha');
      await seedPair(engine, 'eta', 'beta');
      const opts = { ...(await remoteOpts(engine, backend)), recallProbes: true };
      const named = async (prefix: string) => rows(await engine.searchKeyword(`${prefix}-alpha ${prefix}-beta`, opts))
        .filter(r => r.slug.startsWith(`people/${prefix}-`)).map(r => ({ side: r.slug.split('-').at(-1)!, score: r.score, text: r.text }));
      const value = { zeta: await named('zeta'), eta: await named('eta') };
      for (const pair of [value.zeta, value.eta]) {
        expect(pair.map(r => r.side).sort()).toEqual(['alpha', 'beta']);
        expect(pair[0]!.score).toBe(pair[1]!.score);
        for (const r of pair) expect(r.text).not.toContain('unrelated filler');
      }
      expect(value.eta).toEqual(value.zeta);
      return value;
    }));
});

describe('engine parity: searchKeywordPages edge cases', () => {
  // JavaScript's trim (the SQL statement's emptiness check) keeps U+0085 and drops U+FEFF; a query of only U+0085
  // therefore builds a statement that matches nothing and scores every given chunk 0, on every arm.
  parityTest('a whitespace-only readable query answers as SQL trims it: every arm equals PGLite', { methods: ['searchKeywordPages', 'getChunks'], timeout: 120_000 },
    served(async (engine) => {
      const parent = (await engine.getChunks('people/parent'))[0]!.id as number;
      const other = (await engine.getChunks('notes/other'))[0]!.id as number;
      const readable = { chunkIds: [parent, other], texts: ['quokka xy', 'quokka other thing'] };
      const score = async (query: string) => (await engine.searchKeywordPages(query, undefined, { limit: 2, readable }))
        .map(r => ({ id: Number(r.chunk_id) === parent ? 'parent' : 'other', score: r.score })).sort((a, b) => a.id.localeCompare(b.id));
      const value = {
        nel: await score('\u0085'),
        nelPadded: await score(' \u0085\t'),
        bom: await score('\uFEFF'),
        spaces: await score('   '),
        mixed: await score(' \t\u3000\u00A0\n'),
      };
      expect(value).toEqual({ nel: [{ id: 'other', score: 0 }, { id: 'parent', score: 0 }], nelPadded: [{ id: 'other', score: 0 }, { id: 'parent', score: 0 }], bom: [], spaces: [], mixed: [] });
      return value;
    }));

  // The window names one read; when a caller sets more than one, the SQL engines pick witness, then matchTexts,
  // then readable, empty lists included. Every pair and all three pick as SQL does.
  parityTest('a window with several reads picks witness, then matchTexts, then readable: every arm equals PGLite', { methods: ['searchKeywordPages', 'getChunks', 'getPage'], timeout: 120_000 },
    served(async (engine) => {
      const page = await engine.getPage('people/parent');
      const parent = (await engine.getChunks('people/parent'))[0]!.id as number;
      const witness = { pageId: page!.id as number, arm: 'text' as const };
      const matchTexts = ['quokka here', 'nothing'];
      const readable = { chunkIds: [parent], texts: ['quokka xy'] };
      const empty = { chunkIds: [] as number[], texts: [] as string[] };
      const read = async (window: Record<string, unknown>) =>
        (await engine.searchKeywordPages('quokka', undefined, { limit: 5, ...window })).map(r => ({ chunk: r.chunk_id === undefined ? undefined : Number(r.chunk_id) === parent ? 'parent' : 'other', chunk_text: r.chunk_text, score: r.score }));
      const single = { witness: await read({ witness }), matchTexts: await read({ matchTexts }), readable: await read({ readable }) };
      const value = {
        single,
        witnessMatch: await read({ witness, matchTexts }),
        witnessReadable: await read({ witness, readable }),
        matchReadable: await read({ matchTexts, readable }),
        all: await read({ witness, matchTexts, readable }),
        emptyMatchReadable: await read({ matchTexts: [], readable }),
        matchEmptyReadable: await read({ matchTexts, readable: empty }),
        witnessEmptyBoth: await read({ witness, matchTexts: [], readable: empty }),
      };
      expect(single.witness).toHaveLength(1);
      expect(single.matchTexts.map(r => r.score)).toEqual([1, 0]);
      expect(single.readable).toHaveLength(1);
      expect(value.witnessMatch).toEqual(single.witness);
      expect(value.witnessReadable).toEqual(single.witness);
      expect(value.matchReadable).toEqual(single.matchTexts);
      expect(value.all).toEqual(single.witness);
      expect(value.emptyMatchReadable).toEqual([]);
      expect(value.matchEmptyReadable).toEqual(single.matchTexts);
      expect(value.witnessEmptyBoth).toEqual(single.witness);
      return value;
    }));
});
