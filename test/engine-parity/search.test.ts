/**
 * BrainEngine parity — search family (keyword, keyword paging, title arm,
 * vector, embedding hydration, chunk-grain keyword).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: every search method returns the same ranked slugs (and the same
 *    rounded scores where the score is a pure function of the data) on every
 *    engine arm (PGLite always; Postgres with DATABASE_URL; a Rust arm later
 *    through test/engine-parity/harness.ts).
 *  - Regression: an engine whose keyword/vector ranking, filters (type, slug
 *    excludes, soft delete, quarantine), paging or AND-to-OR fallback drifts:
 *    `query` and `search` return different pages depending on the backend.
 *  - Why existing coverage misses it: test/e2e/engine-parity.test.ts skips
 *    without Postgres and compares only top slugs; it never pins filters,
 *    paging windows or hydration.
 *  - Seam: none for the cases. Typed methods only (no executeRaw: D18); the
 *    sealed-projection fixture goes through chunk-fixtures.ts (see its header).
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { basisEmbedding, createSource, parityArms, pgvectorAtLeast, postgresMajorAtLeast, sorted } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, installChunks, seedPage } from './chunk-fixtures.ts';
import { withEnv } from '../helpers/with-env.ts';

const { parityTest, arms } = parityArms(testBackends());

/** Order-significant, engine-independent view of a result row. */
function hit(r: SearchResult) {
  return { slug: r.slug, chunk_index: r.chunk_index, type: r.type, title: r.title, source_id: r.source_id };
}

/** Scores that are a pure function of the seeded data, rounded so float noise cannot split arms. */
const round = (n: number) => Math.round(n * 1e4) / 1e4;

/** Unit vector pair mix: `cos` on axis `a`, the rest on axis `b`. */
function mix(a: number, cos: number, b: number): Float32Array {
  const e = new Float32Array(1536);
  e[a] = cos;
  e[b] = Math.sqrt(Math.max(0, 1 - cos * cos));
  return e;
}

async function seedCorpus(engine: BrainEngine): Promise<void> {
  await seedPage(engine, {
    slug: 'originals/talks/article-outline-fat-code',
    input: { type: 'writing', title: 'Fat Code Thin Harness — Part 3', compiled_truth: 'fat code thin harness pattern part 3 production case studies', timeline: '' },
    chunks: [chunk(0, 'fat code thin harness pattern part 3 production case studies', { embedding: basisEmbedding(7) })],
  });
  await seedPage(engine, {
    slug: 'concepts/fat-code-thin-harness',
    input: { type: 'concept', title: 'Fat Code Thin Harness', compiled_truth: 'reusable concept fat code thin harness architecture', timeline: '' },
    chunks: [chunk(0, 'reusable concept fat code thin harness architecture', { embedding: basisEmbedding(14) })],
  });
  const swamp = (day: string, axis: number) => ({
    slug: `openclaw/chat/2026-04-${day}`,
    input: {
      type: 'note' as const,
      title: `2026-04-${day} chat`,
      compiled_truth: 'fat code thin harness fat code thin harness discussion went on at length, fat code thin harness fat code thin harness.',
      timeline: '',
    },
    chunks: [chunk(0, 'fat code thin harness fat code thin harness discussion went on at length, fat code thin harness fat code thin harness.', { embedding: basisEmbedding(axis) })],
  });
  await seedPage(engine, swamp('15', 8));
  await seedPage(engine, swamp('16', 9));
  await seedPage(engine, {
    slug: 'people/example-founder',
    input: { type: 'person', title: 'Example Founder', compiled_truth: 'example founder unrelated content for distraction', timeline: '' },
    chunks: [chunk(0, 'example founder unrelated content for distraction', { embedding: basisEmbedding(50) })],
  });
  await seedPage(engine, {
    slug: 'notes/zephyr-handbook',
    input: { type: 'note', title: 'Zephyr Quartz Handbook', compiled_truth: 'plain words about nothing in particular', timeline: '' },
    chunks: [chunk(0, 'plain words about nothing in particular', { embedding: basisEmbedding(60) })],
  });
}

describe('engine parity: search', () => {
  parityTest(
    'searchKeyword ranks the same pages for the same query',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedCorpus(engine);
      const out: Record<string, unknown> = {};
      for (const q of ['fat code thin harness', 'fat code thin harness part 3', 'fat code production', 'distraction', 'nonexistentwordzzz']) {
        const rows = await engine.searchKeyword(q, { limit: 5 });
        out[q] = rows.map((r) => ({ ...hit(r), score: round(r.score) }));
      }
      const top = (out['fat code thin harness part 3'] as Array<{ slug: string }>)[0]!;
      expect(top.slug).toBe('originals/talks/article-outline-fat-code');
      expect(out['nonexistentwordzzz']).toEqual([]);
      expect((out['distraction'] as unknown[]).length).toBe(1);
      return out;
    },
  );

  parityTest(
    'searchKeyword honors limit, offset, type, types and slug excludes',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedCorpus(engine);
      const q = 'fat code thin harness';
      const slugs = async (opts: Parameters<BrainEngine['searchKeyword']>[1]) => (await engine.searchKeyword(q, opts)).map((r) => r.slug);
      const all = await slugs({ limit: 10 });
      expect(all).toContain('concepts/fat-code-thin-harness');
      expect(all.length).toBe(4);
      const limited = await slugs({ limit: 2 });
      const offset = await slugs({ limit: 2, offset: 2 });
      expect([...limited, ...offset]).toEqual(all);
      const excluded = await slugs({ limit: 10, exclude_slugs: ['concepts/fat-code-thin-harness'] });
      expect(excluded).not.toContain('concepts/fat-code-thin-harness');
      const prefixExcluded = await slugs({ limit: 10, exclude_slug_prefixes: ['openclaw/'] });
      expect(prefixExcluded.some((s) => s.startsWith('openclaw/'))).toBe(false);
      const typed = (await engine.searchKeyword(q, { limit: 10, type: 'concept' })).map((r) => r.type);
      expect(typed).toEqual(['concept']);
      const multiType = sorted((await engine.searchKeyword(q, { limit: 10, types: ['concept', 'writing'] })).map((r) => r.type));
      expect(multiType).toEqual(['concept', 'writing']);
      return { all, limited, offset, excluded, prefixExcluded, typed, multiType };
    },
  );

  parityTest(
    'searchKeyword hides the prefixes GBRAIN_SEARCH_EXCLUDE names; include_slug_prefixes opts back in',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedCorpus(engine);
      const q = 'fat code thin harness';
      const slugs = async (opts: Parameters<BrainEngine['searchKeyword']>[1]) => sorted((await engine.searchKeyword(q, opts)).map((r) => r.slug));
      const plain = await slugs({ limit: 10 });
      expect(plain.some((s) => s.startsWith('openclaw/'))).toBe(true);
      return withEnv({ GBRAIN_SEARCH_EXCLUDE: ' openclaw/ ,' }, async () => {
        const hidden = await slugs({ limit: 10 });
        expect(hidden.some((s) => s.startsWith('openclaw/'))).toBe(false);
        const optedIn = await slugs({ limit: 10, include_slug_prefixes: ['openclaw/'] });
        expect(optedIn).toEqual(plain);
        return { plain, hidden, optedIn };
      });
    },
  );

  parityTest(
    'searchKeyword hides soft-deleted, quarantined and hard-excluded pages; include_slug_prefixes opts back in',
    { methods: ['searchKeyword', 'softDeletePage', 'restorePage'] },
    async (engine) => {
      const body = 'glimmerwort marker phrase';
      const page = (title: string, frontmatter?: Record<string, unknown>) => ({ type: 'note' as const, title, compiled_truth: body, timeline: '', ...(frontmatter ? { frontmatter } : {}) });
      await seedPage(engine, { slug: 'notes/visible', input: page('Visible'), chunks: [chunk(0, body)] });
      await seedPage(engine, { slug: 'notes/gone', input: page('Gone'), chunks: [chunk(0, body)] });
      await seedPage(engine, { slug: 'notes/quarantined', input: page('Quarantined', { quarantine: { reason: 'junk' } }), chunks: [chunk(0, body)] });
      await seedPage(engine, { slug: 'test/hard-excluded', input: page('Hard excluded'), chunks: [chunk(0, body)] });
      await engine.softDeletePage('notes/gone');

      const slugs = async (opts?: Parameters<BrainEngine['searchKeyword']>[1]) => sorted((await engine.searchKeyword('glimmerwort', opts)).map((r) => r.slug));
      const defaults = await slugs();
      const optedIn = await slugs({ include_slug_prefixes: ['test/'] });
      await engine.restorePage('notes/gone');
      // A restored page's text projection is unsealed until it is re-indexed: search skips it, then serves it again.
      const restoredUnsealed = await slugs();
      await installChunks(engine, 'notes/gone', [chunk(0, body)]);
      const restored = await slugs();
      expect(defaults).toEqual(['notes/visible']);
      expect(optedIn).toEqual(['notes/visible', 'test/hard-excluded']);
      expect(restoredUnsealed).toEqual(['notes/visible']);
      expect(restored).toEqual(['notes/gone', 'notes/visible']);
      return { defaults, optedIn, restoredUnsealed, restored };
    },
  );

  parityTest(
    'searchKeyword scopes by sourceId and sourceIds',
    { methods: ['searchKeyword'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'work');
      const body = 'tangerine ledger entry';
      await seedPage(engine, { slug: 'notes/ledger-default', input: { type: 'note', title: 'Ledger default', compiled_truth: body, timeline: '' }, chunks: [chunk(0, body)] });
      await seedPage(engine, { slug: 'notes/ledger-work', input: { type: 'note', title: 'Ledger work', compiled_truth: body, timeline: '' }, chunks: [chunk(0, body)] }, { sourceId: 'work' });
      const view = async (opts?: Parameters<BrainEngine['searchKeyword']>[1]) => sorted((await engine.searchKeyword('tangerine', opts)).map((r) => `${r.source_id}:${r.slug}`));
      const unscoped = await view();
      const defaultOnly = await view({ sourceId: 'default' });
      const workOnly = await view({ sourceId: 'work' });
      const federated = await view({ sourceIds: ['default', 'work'] });
      const none = await view({ sourceId: 'no-such-source' });
      expect(unscoped).toEqual(['default:notes/ledger-default', 'work:notes/ledger-work']);
      expect(defaultOnly).toEqual(['default:notes/ledger-default']);
      expect(workOnly).toEqual(['work:notes/ledger-work']);
      expect(none).toEqual([]);
      return { unscoped, defaultOnly, workOnly, federated, none };
    },
  );

  parityTest(
    'searchKeyword orFallback retries with OR terms and tags the rows keyword_relaxed',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedCorpus(engine);
      // 'studies' lives only in the article page, 'distraction' only in the founder page: no chunk has both.
      const q = 'studies distraction';
      const strict = await engine.searchKeyword(q, { limit: 5 });
      const relaxed = await engine.searchKeyword(q, { limit: 5, orFallback: true });
      expect(strict).toEqual([]);
      expect(relaxed.length).toBe(2);
      expect(relaxed.every((r) => r.keyword_relaxed === true)).toBe(true);
      // A strict hit wins: no relaxed rows when the AND query matches.
      const strictWins = await engine.searchKeyword('fat code', { limit: 5, orFallback: true });
      expect(strictWins.length).toBeGreaterThan(0);
      expect(strictWins.some((r) => r.keyword_relaxed === true)).toBe(false);
      return { strict: strict.length, relaxed: sorted(relaxed.map((r) => r.slug)), strictWins: strictWins.map((r) => r.slug) };
    },
  );

  parityTest(
    'countKeywordPages and searchKeywordPages page through strict keyword matches',
    { methods: ['countKeywordPages', 'searchKeywordPages'] },
    async (engine) => {
      await seedCorpus(engine);
      const q = 'fat code thin harness';
      const count = await engine.countKeywordPages(q);
      const miss = await engine.countKeywordPages('nonexistentwordzzz');
      const typedCount = await engine.countKeywordPages(q, { type: 'concept' });
      expect({ count, miss, typedCount }).toEqual({ count: 4, miss: 0, typedCount: 1 });

      const everything = await engine.searchKeywordPages(q, undefined, { limit: 10 });
      const slugsOf = (rows: SearchResult[]) => rows.map((r) => r.slug);
      expect(everything.length).toBe(4);
      // Keyset order is (score DESC, page_id ASC): offset windows partition it, `after` resumes from a row.
      const first = await engine.searchKeywordPages(q, undefined, { limit: 2 });
      const second = await engine.searchKeywordPages(q, undefined, { limit: 2, offset: 2 });
      expect([...slugsOf(first), ...slugsOf(second)]).toEqual(slugsOf(everything));
      const resumed = await engine.searchKeywordPages(q, undefined, { limit: 10, after: { score: first[1]!.score, page_id: first[1]!.page_id } });
      expect(slugsOf(resumed)).toEqual(slugsOf(everything).slice(2));
      const typed = await engine.searchKeywordPages(q, { type: 'writing' }, { limit: 10 });
      expect(slugsOf(typed)).toEqual(['originals/talks/article-outline-fat-code']);
      return { count, miss, typedCount, everything: slugsOf(everything), first: slugsOf(first), second: slugsOf(second), resumed: slugsOf(resumed), typed: slugsOf(typed) };
    },
  );

  parityTest(
    'searchKeywordChunks returns chunk-grain rows where searchKeyword returns one row per page',
    { methods: ['searchKeyword', 'searchKeywordChunks'] },
    async (engine) => {
      await seedPage(engine, {
        slug: 'notes/many-chunks',
        input: { type: 'note', title: 'Many chunks', compiled_truth: 'x', timeline: '' },
        chunks: [chunk(0, 'quasar one in the first chunk'), chunk(1, 'nothing relevant here'), chunk(2, 'quasar two in the third chunk')],
      });
      await seedPage(engine, {
        slug: 'notes/one-chunk',
        input: { type: 'note', title: 'One chunk', compiled_truth: 'x', timeline: '' },
        chunks: [chunk(0, 'a lone quasar')],
      });
      const pageGrain = await engine.searchKeyword('quasar', { limit: 10 });
      const chunkGrain = await engine.searchKeywordChunks('quasar', { limit: 10 });
      const key = (rows: SearchResult[]) => sorted(rows.map((r) => `${r.slug}#${r.chunk_index}`));
      expect(key(chunkGrain)).toEqual(['notes/many-chunks#0', 'notes/many-chunks#2', 'notes/one-chunk#0']);
      expect(sorted(pageGrain.map((r) => r.slug))).toEqual(['notes/many-chunks', 'notes/one-chunk']);
      return { pageGrain: sorted(pageGrain.map((r) => r.slug)), chunkGrain: key(chunkGrain) };
    },
  );

  parityTest(
    'searchTitles finds pages by title, falls back to relaxed OR, and honors filters',
    { methods: ['searchTitles'] },
    async (engine) => {
      await seedCorpus(engine);
      const view = (rows: SearchResult[]) => rows.map((r) => ({ slug: r.slug, relaxed: r.keyword_relaxed === true }));
      const exact = view(await engine.searchTitles('Zephyr Quartz Handbook', { limit: 5 }));
      expect(exact).toEqual([{ slug: 'notes/zephyr-handbook', relaxed: false }]);
      const strictTitle = sorted(view(await engine.searchTitles('fat code thin harness', { limit: 5 })), (r) => r.slug);
      expect(strictTitle.map((r) => r.slug)).toEqual(['concepts/fat-code-thin-harness', 'originals/talks/article-outline-fat-code']);
      // Title tokens that never share a title: strict recall is zero, the always-on OR fallback fires and tags rows.
      const relaxed = sorted(view(await engine.searchTitles('outline founder', { limit: 5 })), (r) => r.slug);
      expect(relaxed.length).toBeGreaterThan(0);
      expect(relaxed.every((r) => r.relaxed)).toBe(true);
      const typed = view(await engine.searchTitles('fat code thin harness', { limit: 5, type: 'concept' }));
      expect(typed.map((r) => r.slug)).toEqual(['concepts/fat-code-thin-harness']);
      const excluded = view(await engine.searchTitles('fat code thin harness', { limit: 5, exclude_slugs: ['concepts/fat-code-thin-harness'] }));
      const none = await engine.searchTitles('qqqqzzzz', { limit: 5 });
      expect(none).toEqual([]);
      return { exact, strictTitle, relaxed, typed, excluded, none };
    },
  );

  parityTest(
    'searchVector ranks by cosine similarity and applies filters and paging',
    { methods: ['searchVector'] },
    async (engine) => {
      await seedCorpus(engine);
      const rank = async (query: Float32Array, opts?: Parameters<BrainEngine['searchVector']>[1]) =>
        (await engine.searchVector(query, { limit: 5, ...opts })).map((r) => ({ slug: r.slug, score: round(r.score) }));
      const article = await rank(basisEmbedding(7));
      expect(article[0]!.slug).toBe('originals/talks/article-outline-fat-code');
      // 0.8 on the article axis, 0.6 on the concept axis: article first, concept second, in that exact order.
      const blended = await rank(mix(7, 0.8, 14));
      expect(blended.slice(0, 2).map((r) => r.slug)).toEqual(['originals/talks/article-outline-fat-code', 'concepts/fat-code-thin-harness']);
      const limited = await rank(mix(7, 0.8, 14), { limit: 1 });
      const paged = await rank(mix(7, 0.8, 14), { limit: 1, offset: 1 });
      expect(paged.map((r) => r.slug)).toEqual([blended[1]!.slug]);
      const typed = await rank(mix(7, 0.8, 14), { type: 'concept' });
      expect(typed.map((r) => r.slug)).toEqual(['concepts/fat-code-thin-harness']);
      const excluded = await rank(basisEmbedding(7), { exclude_slugs: ['originals/talks/article-outline-fat-code'] });
      expect(excluded.some((r) => r.slug === 'originals/talks/article-outline-fat-code')).toBe(false);
      const detail = (await engine.searchVector(basisEmbedding(14), { limit: 3, detail: 'high' })).map((r) => r.slug);
      expect(detail[0]).toBe('concepts/fat-code-thin-harness');
      return { article, blended, limited, paged, typed, excluded, detail };
    },
  );

  parityTest(
    'searchVector: a dense page cannot starve the page-grain result',
    { methods: ['searchVector'] },
    async (engine) => {
      // One page with 120 chunks nearest the query plus 8 sparse pages behind it: the page-grain collapse
      // must still return `limit` distinct pages.
      const denseDim = 900;
      await seedPage(engine, {
        slug: 'notes/parity-dense',
        input: { type: 'note', title: 'Parity Dense', compiled_truth: 'd.', timeline: '' },
        chunks: Array.from({ length: 120 }, (_, i) => chunk(i, `pd ${i}`, { embedding: mix(denseDim, 0.99 - i * 0.0005, 1000 + i), token_count: 2 })),
      });
      for (let p = 0; p < 8; p++) {
        await seedPage(engine, {
          slug: `notes/parity-sparse-${p}`,
          input: { type: 'note', title: `Parity Sparse ${p}`, compiled_truth: 's.', timeline: '' },
          chunks: [chunk(0, `ps ${p}`, { embedding: mix(denseDim, 0.6 - p * 0.001, 1200 + p), token_count: 2 })],
        });
      }
      const rows = await engine.searchVector(basisEmbedding(denseDim), { limit: 6, detail: 'high' });
      const slugs = rows.map((r) => r.slug);
      expect(new Set(slugs).size).toBe(6);
      expect(slugs[0]).toBe('notes/parity-dense');
      return { slugs };
    },
  );

  parityTest(
    'searchVector: a long run of equal distances takes its window by chunk id',
    { methods: ['searchVector'] },
    async (engine, backend) => {
      // Every chunk below has the same vector, so all of them tie on distance and the candidate
      // window (offset + max(limit * 5, 100)) takes the tied chunks by chunk id. `tie-a` is created
      // first (the lowest page id) but gets its chunk last (the highest chunk id); `tie-b` holds 150
      // tied chunks; 40 one-chunk pages follow. A limit-1 window holds only tie-b's chunks; a wider
      // window reaches the rest. The Rust engine orders the run by the chunk ids its vector index
      // keeps, a window at a time, instead of reading a chunk record for every tied vector.
      const dim = 910;
      const same = () => basisEmbedding(dim);
      await engine.putPage('notes/tie-a', { type: 'note', title: 'Tie A', compiled_truth: 'a.', timeline: '' });
      await seedPage(engine, {
        slug: 'notes/tie-b',
        input: { type: 'note', title: 'Tie B', compiled_truth: 'b.', timeline: '' },
        chunks: Array.from({ length: 150 }, (_, i) => chunk(i, `tb ${i}`, { embedding: same(), token_count: 2 })),
      });
      const tieC = Array.from({ length: 40 }, (_, p) => `notes/tie-c-${String(p).padStart(2, '0')}`);
      for (const [p, slug] of tieC.entries()) {
        await seedPage(engine, {
          slug,
          input: { type: 'note', title: `Tie C ${p}`, compiled_truth: 'c.', timeline: '' },
          chunks: [chunk(0, `tc ${p}`, { embedding: same(), token_count: 2 })],
        });
      }
      await installChunks(engine, 'notes/tie-a', [chunk(0, 'ta 0', { embedding: same(), token_count: 2 })]);
      const rank = async (opts: Parameters<BrainEngine['searchVector']>[1]) =>
        (await engine.searchVector(same(), opts)).map((r) => `${r.slug}#${r.chunk_index} ${round(r.score)}`);
      const row = (slug: string) => `${slug}#0 1`;
      const wide = await rank({ limit: 50 });
      expect(wide).toEqual(['notes/tie-a', 'notes/tie-b', ...tieC].map(row));
      // Every arm answers a limit-1 search with one tied chunk at score 1.
      const one = await rank({ limit: 1 });
      expect(one).toHaveLength(1);
      expect(one[0]).toMatch(/^notes\/tie-[a-c][-\d]*#\d+ 1$/);
      // The window cut inside the run: a limit-1 window (100) holds only tie-b; a limit-2 window
      // holds only tie-b too, so it widens to every chunk and tie-a's lower page id ranks first;
      // offset 1 widens past tie-c-00. These need an exact window. Postgres serves this query from
      // its HNSW index (or a fallback that cuts on distance alone), which returns an arbitrary
      // subset of a tie that long, so its arm checks only the shape of `one` and the `wide` rows.
      if (backend !== 'postgres') {
        expect(one).toEqual([row('notes/tie-b')]);
        expect(await rank({ limit: 2 })).toEqual([row('notes/tie-a'), row('notes/tie-b')]);
        expect(await rank({ limit: 3, offset: 1 })).toEqual(
          [row('notes/tie-b'), row('notes/tie-c-00'), row('notes/tie-c-01')],
        );
      }
      return { wide };
    },
  );

  parityTest(
    'searchVector refuses an offset its statement cannot represent, with the message the SQL engines raise',
    // The walk refusals name `hnsw.max_scan_tuples`, a setting pgvector has had since 0.8 (CI's images run 0.8 or newer);
    // an older Postgres arm is skipped with a named reason instead of compared on text it cannot produce.
    { methods: ['searchVector'], skipArm: pgvectorAtLeast('0.8') },
    async (engine) => {
      // The statement is `LIMIT offset + max(limit * 5, 100) OFFSET offset`. An unscoped, unfiltered search takes the
      // index-walk form, which also sets `hnsw.max_scan_tuples` to max(2000, 2 * that window) as an int4; a search
      // narrowed by a page type uses bigint parameters. A value neither can hold is refused, never saturated into an
      // empty page. The refusal is the same on an empty and on a populated store, so the case runs on both.
      const OFFSETS: Array<[string, number]> = [
        ['zero', 0], ['one', 1], ['1073741723', 1073741723], ['1073741724', 1073741724], ['2^31-1', 2 ** 31 - 1], ['2^31', 2 ** 31],
        ['2^53', 2 ** 53], ['2^63-1', 2 ** 63 - 1], ['2^63', 2 ** 63], ['1e19', 1e19], ['1e21', 1e21],
        ['epsilon', Number.EPSILON], ['1.5', 1.5], ['2813227656015.5312', 2813227656015.5312],
        ['-1', -1], ['Infinity', Infinity], ['-Infinity', -Infinity],
      ];
      const query = basisEmbedding(7);
      const outcome = async (opts: Record<string, unknown>) => {
        const out: Record<string, string> = {};
        for (const [name, offset] of OFFSETS) {
          try {
            const rows = await engine.searchVector(query, { limit: 20, offset, ...opts });
            out[name] = `ok ${rows.map((r) => r.slug).join(',')}`;
          } catch (e) {
            out[name] = `refused ${(e as Error).message}`;
          }
        }
        return out;
      };
      const probe = async () => ({ walk: await outcome({}), narrowed: await outcome({ type: 'note' }), emptyWhere: await outcome({ where: {} }) });
      const empty = await probe();
      await seedPage(engine, {
        slug: 'notes/probe',
        input: { type: 'note', title: 'Probe', compiled_truth: 'probe.', timeline: '' },
        chunks: [chunk(0, 'probe.', { embedding: basisEmbedding(7) })],
      });
      const populated = await probe();
      // The refusals do not depend on what is stored.
      for (const [name, text] of Object.entries(populated.walk)) {
        if (text.startsWith('refused')) expect(empty.walk[name]).toBe(text);
      }
      for (const [name, text] of Object.entries(populated.narrowed)) {
        if (text.startsWith('refused')) expect(empty.narrowed[name]).toBe(text);
      }
      // A window past int4 is refused by the walk statement but a bigint statement holds it.
      expect(populated.walk['2^31']).toStartWith('refused');
      expect(populated.walk['1e21']).toStartWith('refused');
      expect(populated.narrowed['2^31']).toBe('ok ');
      expect(populated.narrowed['2^63']).toStartWith('refused');
      // The SQL builder reads any `where` as a narrowing, an empty object included, so it takes the bigint statement.
      expect(populated.emptyWhere).toEqual(populated.narrowed);
      return { empty, populated };
    },
  );

  parityTest(
    'searchVector refuses a fractional offset whose whole part is past the int4 range as out of range',
    { methods: ['searchVector'], skipArm: async (arm) => (await pgvectorAtLeast('0.8')(arm)) ?? (await postgresMajorAtLeast(16)(arm)) },
    async (engine) => {
      // Postgres reads an integer's digits until the value overflows and only then looks for trailing text, so a number with a
      // fraction is `out of range` when its whole part does not fit the type and `invalid input syntax` when it does.
      // The index-walk statement binds its window as int4 (`-2147484000.125` is the window of the first offset below);
      // the type-filtered statement binds bigint, which holds every one of these whole parts and refuses the fraction.
      const OFFSETS = [-2147484100.125, -3000000000.25, -50000000000.5, -2147483748.5, -2147483747.5, -2147483749.5, -2147483749, -2147483750.5, -1073741924.5, 2147484100.125, 1073741923.5, 1.5];
      const out: Record<string, string> = {};
      for (const [form, opts] of [['walk', {}], ['narrowed', { type: 'note' }]] as Array<[string, Record<string, unknown>]>) {
        for (const offset of OFFSETS) {
          try {
            const rows = await engine.searchVector(basisEmbedding(7), { limit: 20, offset, ...opts });
            out[`${form} ${offset}`] = `ok ${rows.length} rows`;
          } catch (e) {
            out[`${form} ${offset}`] = `refused ${(e as Error).message}`;
          }
        }
      }
      expect(out['walk -2147484100.125']).toBe('refused value "-2147484000.125" is out of range for type integer');
      expect(out['walk -2147483748.5']).toBe('refused invalid input syntax for type integer: "-2147483648.5"');
      // Postgres 16 and later check overflow before each digit is added and the type's minimum only after the trailing text, so a
      // whole part one past the minimum with a fraction is a syntax error, and the same whole part alone is out of range (a 15 says
      // out of range for both, which is why the case skips a Postgres older than 16).
      expect(out['walk -2147483749.5']).toBe('refused invalid input syntax for type integer: "-2147483649.5"');
      expect(out['walk -2147483749']).toBe('refused value "-2147483649" is out of range for type integer');
      expect(out['walk -2147483750.5']).toBe('refused value "-2147483650.5" is out of range for type integer');
      expect(out['narrowed -2147484100.125']).toBe('refused invalid input syntax for type bigint: "-2147484000.125"');
      return out;
    },
  );

  parityTest(
    'searchVector takes its offset statement from the column, not from the length of the query vector',
    { methods: ['searchVector'] },
    async (engine) => {
      // A query wider than an HNSW index holds still takes the index-walk statement for the default column, so a
      // fraction is refused as an integer, not as a bigint.
      const error = await engine.searchVector(new Float32Array(2001).fill(1), { limit: 20, offset: 1.5 }).then(() => null, (e: unknown) => e);
      expect((error as Error).message).toBe('invalid input syntax for type integer: "101.5"');
      return (error as Error).message;
    },
  );

  // A source-scoped search runs the index walk or a plain pool statement, chosen by the scope's share of the stored pages
  // (planner statistics and an asynchronous count the SQL engines keep), so its statement depends on state the Rust store
  // does not estimate. Up to SCOPED_WINDOW_LIMIT (2^31 / 50) for the offset plus the candidate window
  // `max(limit * 5, 100)`, the walk setting `(offset + window) * 50` fits an int4 at the largest overfetch, so every
  // statement holds the offset and all engines agree. Past it the SQL engines refuse in some states and answer [] in
  // others; the Rust engine refuses all of them with a named capability refusal.
  const SCOPED_WINDOW_LIMIT = 42_949_672;
  // The largest offset that fits at each limit tried: limit 20 has a window of 100, limit 100 a window of 500.
  const SCOPED_FIT: Array<[number, number]> = [[20, SCOPED_WINDOW_LIMIT - 100], [100, SCOPED_WINDOW_LIMIT - 500]];
  const seedScopes = async (engine: BrainEngine, backend: string): Promise<void> => {
    await seedPage(engine, {
      slug: 'notes/probe', input: { type: 'note', title: 'Probe', compiled_truth: 'probe.', timeline: '' },
      chunks: [chunk(0, 'probe.', { embedding: basisEmbedding(7) })],
    });
    for (const id of ['big', 'tiny', 'mid']) await createSource(engine, backend as never, id);
    const fill = async (source: string, count: number, basis: number) => {
      for (let i = 0; i < count; i++) {
        await seedPage(engine, {
          slug: `notes/${source}-${i}`, input: { type: 'note', title: `${source} ${i}`, compiled_truth: 'probe.', timeline: '' },
          chunks: [chunk(0, 'probe.', { embedding: basisEmbedding(basis + (i % 3)) })],
        }, { sourceId: source });
      }
    };
    await fill('big', 30, 0); await fill('tiny', 1, 4); await fill('mid', 12, 2);
  };
  const SCOPES: Array<[string, string[]]> = [['all pages', ['big', 'mid', 'tiny', 'default']], ['large', ['big']], ['mid', ['mid']], ['tiny', ['tiny']]];

  parityTest(
    'searchVector with a source scope answers the same on every engine up to the scoped window limit',
    { methods: ['searchVector'] },
    async (engine, backend) => {
      await seedScopes(engine, backend);
      const out: Record<string, string> = {};
      for (const [scopeName, sourceIds] of SCOPES) {
        for (const [limit, fit] of SCOPED_FIT) {
          for (const offset of [0, 1, 5, 1_000_000, 42_000_000, fit]) {
            for (const opts of [{}, { type: 'note' }]) {
              try {
                const rows = await engine.searchVector(basisEmbedding(7), { limit, offset, sourceIds, ...opts });
                out[`${scopeName} ${limit} ${offset} ${JSON.stringify(opts)}`] = `ok ${rows.map((r) => r.slug).join(',')}`;
              } catch (e) {
                out[`${scopeName} ${limit} ${offset} ${JSON.stringify(opts)}`] = `refused ${(e as Error).message}`;
              }
            }
          }
        }
      }
      expect(out['all pages 20 0 {}']).toStartWith('ok notes/');
      expect(Object.values(out).filter((v) => v.startsWith('refused'))).toEqual([]);
      return out;
    },
  );

  parityTest(
    'searchVector with a source scope and the legacy guard holds an offset past the scoped window limit',
    { methods: ['searchVector'] },
    async (engine, backend) => {
      // The legacy guard turns the index walk off, so its statement binds bigint parameters and every engine answers an
      // empty page. (A type filter or a `where` does not: either turns the index walk off, but the scope scan still sets
      // the int4 scan limit, and PGLite refuses it past the limit like an unfiltered one.)
      await seedScopes(engine, backend);
      const out: Record<string, string> = {};
      for (const [scopeName, sourceIds] of SCOPES) {
        for (const opts of [{ vectorLegacyGuard: true }]) {
          for (const [limit, offset] of [[20, 42_949_573], [100, 42_949_173], [20, 2 ** 31]] as Array<[number, number]>) {
            try {
              const rows = await engine.searchVector(basisEmbedding(7), { limit, offset, sourceIds, ...opts });
              out[`${scopeName} ${JSON.stringify(opts)} ${limit} ${offset}`] = `ok ${rows.length} rows`;
            } catch (e) {
              out[`${scopeName} ${JSON.stringify(opts)} ${limit} ${offset}`] = `refused ${(e as Error).message}`;
            }
          }
        }
      }
      expect(Object.values(out).filter((v) => v !== 'ok 0 rows')).toEqual([]);
      return out;
    },
  );

  parityTest(
    'searchVector on a column with no HNSW index holds an offset past int4 and past the scoped window limit',
    { methods: ['searchVector'] },
    async (engine) => {
      // A column of more than 2000 dimensions gets no HNSW index, so the SQL builder takes the joined statement, which binds
      // bigint parameters: every engine answers an empty page on an empty brain, scoped or not.
      const embeddingColumn = { name: 'embedding', type: 'vector' as const, dimensions: 2001, embeddingModel: '' };
      const out: Record<string, string> = {};
      for (const opts of [{ limit: 20, offset: 2 ** 31 }, { limit: 20, offset: 42_949_573, sourceIds: ['default'] }, { limit: 20, offset: 2 ** 31, sourceIds: ['default'] }]) {
        try {
          const rows = await engine.searchVector(basisEmbedding(7), { ...opts, embeddingColumn });
          out[JSON.stringify(opts)] = `ok ${rows.length} rows`;
        } catch (e) {
          out[JSON.stringify(opts)] = `refused ${(e as Error).message}`;
        }
      }
      expect(Object.values(out).filter((v) => v !== 'ok 0 rows')).toEqual([]);
      return out;
    },
  );

  parityTest(
    'searchVector with a source scope refuses an offset plus window the SQL statements may not hold, naming the scoped window limit',
    { methods: ['searchVector'] },
    async (engine, backend) => {
      await seedScopes(engine, backend);
      // The first offset past each limit's fit, then offsets far past it.
      const OFFSETS: Array<[number, number]> = [
        ...SCOPED_FIT.map(([limit, fit]): [number, number] => [limit, fit + 1]),
        ...[1.5e9, 2 ** 31, 2 ** 53, 1e21, Infinity].map((offset): [number, number] => [20, offset]),
      ];
      if (backend === 'rust') {
        let last: unknown;
        for (const [, sourceIds] of SCOPES) {
          for (const [limit, offset] of OFFSETS) {
            // A type filter or a `where` (even an empty one) never takes the index walk, but the scope scan still sets the int4
            // scan limit, so it is refused the same way.
            for (const opts of [{}, { type: 'note' }, { where: {} }]) {
              const error = await engine.searchVector(basisEmbedding(7), { limit, offset, sourceIds, ...opts }).then(() => null, (e: unknown) => e);
              expect(error).not.toBeNull();
              expect((error as { code?: string }).code).toBe('engine_capability_missing');
              expect((error as Error).message).toContain('42,949,672');
              last = error;
            }
          }
        }
        // The case ends on the refusal: the harness counts it as the Rust arm's typed refusal.
        throw last;
      }
      // The SQL engines: each scope, on the first call and again after the asynchronous chunk count has landed. The outcome
      // is a hnsw.max_scan_tuples refusal (22023), an int4/bigint range refusal (22003), a bigint syntax refusal for a
      // value such as 1e+21 (22P02, when the scope scan or the joined statement runs), or an empty page; it varies with
      // the scope's share, the statistics and the call, so it is recorded as evidence, not compared across engines.
      const evidence: string[] = [];
      for (const round of ['first call', 'after the count lands']) {
        if (round !== 'first call') await new Promise((resolve) => setTimeout(resolve, 800));
        for (const [scopeName, sourceIds] of SCOPES) {
          for (const [limit, offset] of OFFSETS) {
            let outcome: string;
            try {
              const rows = await engine.searchVector(basisEmbedding(7), { limit, offset, sourceIds });
              outcome = `ok ${rows.length} rows`;
              expect(rows).toEqual([]);
            } catch (e) {
              const err = e as { code?: string; message: string };
              outcome = `refused ${err.code ?? ''} ${err.message}`;
              expect(['22023', '22003', '22P02']).toContain(err.code as string);
            }
            evidence.push(`${backend} | ${scopeName} | ${round} | limit ${limit} offset ${offset}: ${outcome}`);
          }
        }
      }
      console.log(`SCOPED_OFFSET_EVIDENCE\n${evidence.join('\n')}`);
      return 'recorded';
    },
  );

  // A negative window is the other side of the scoped window limit. The statement is `LIMIT window OFFSET offset`, so a
  // window below zero is refused by the SQL engines too, but with a text that follows the statement the scope's share of
  // pages picks: `LIMIT must not be negative` at every scope up to the limit (every statement holds the window as a
  // number first), then `integer out of range`, `LIMIT must not be negative` or a bigint text, by scope share.
  const windowOffset = (limit: number, window: number): number => window - Math.max(limit * 5, 100);
  // Windows from -1 down to the limit, both edges included; the first below the limit follows in BELOW_BAND.
  const BAND: number[] = [-1, -2, -1000, -1_000_000, -SCOPED_WINDOW_LIMIT + 1, -SCOPED_WINDOW_LIMIT];
  const BELOW_BAND: number[] = [
    -SCOPED_WINDOW_LIMIT - 1, -42_949_700, -100_000_000, -500_000_000, -1_073_741_823, -1_073_741_824, -1_073_741_825,
    -(2 ** 31), -(2 ** 31) - 1, -3_000_000_000, -(2 ** 53), -(2 ** 63), -1e19, -1e21, -Infinity,
  ];

  parityTest(
    'searchVector with a negative window answers LIMIT must not be negative on every engine down to the scoped window limit, scoped or not',
    { methods: ['searchVector'] },
    async (engine, backend) => {
      await seedScopes(engine, backend);
      const scopes: Array<[string, string[] | undefined]> = [['unscoped', undefined], ...SCOPES];
      const out: Record<string, string> = {};
      for (const round of ['first call', 'after the count lands']) {
        if (round !== 'first call') await new Promise((resolve) => setTimeout(resolve, 800));
        for (const [scopeName, sourceIds] of scopes) {
          // A window from -1 to the limit, then the offsets whose window is 0 or just above it (the offset is refused alone).
          const windows: Array<[number, number]> = [];
          for (const limit of [20, 100]) for (const window of BAND) windows.push([limit, windowOffset(limit, window)]);
          windows.push([20, -1], [20, -50], [20, -100], [20, -101]);
          for (const [limit, offset] of windows) {
            for (const opts of [{}, { type: 'note' }, { where: {} }]) {
              const key = `${scopeName} | ${round} | limit ${limit} offset ${offset} ${JSON.stringify(opts)}`;
              try {
                const rows = await engine.searchVector(basisEmbedding(7), { limit, offset, ...(sourceIds ? { sourceIds } : {}), ...opts });
                out[key] = `ok ${rows.length}`;
              } catch (e) {
                out[key] = `refused ${(e as Error).message}`;
              }
            }
          }
        }
      }
      // Every source-scoped window in the band is refused with one text, whatever the scope, the call or the filter.
      for (const [key, text] of Object.entries(out)) {
        const [scopeName, , rest] = key.split(' | ');
        const offset = Number(/offset (\S+)/.exec(rest ?? '')![1]);
        const limit = Number(/limit (\d+)/.exec(rest ?? '')![1]);
        if (scopeName !== 'unscoped' && offset + Math.max(limit * 5, 100) < 0) expect([key, text]).toEqual([key, 'refused LIMIT must not be negative']);
      }
      expect(Object.keys(out).filter((key) => key.includes(`offset ${windowOffset(20, -SCOPED_WINDOW_LIMIT)} `)).length).toBeGreaterThan(0);
      expect(Object.keys(out).filter((key) => key.includes(`offset ${windowOffset(100, -SCOPED_WINDOW_LIMIT)} `)).length).toBeGreaterThan(0);
      // An unscoped search is not refused by name on any engine: the walk says `integer out of range` below -2^30 and the
      // narrowed statements keep saying `LIMIT must not be negative`, as every SQL engine does. Pinned here beside the band.
      const unscoped: Record<string, string> = {};
      for (const [name, window] of [['-2^30', -1_073_741_824], ['-2^30-1', -1_073_741_825], ['-2^31', -(2 ** 31)]] as Array<[string, number]>) {
        for (const opts of [{}, { type: 'note' }]) {
          try {
            await engine.searchVector(basisEmbedding(7), { limit: 20, offset: windowOffset(20, window), ...opts });
            unscoped[`${name} ${JSON.stringify(opts)}`] = 'ok';
          } catch (e) {
            unscoped[`${name} ${JSON.stringify(opts)}`] = (e as Error).message;
          }
        }
      }
      expect(unscoped).toEqual({
        '-2^30 {}': 'LIMIT must not be negative', '-2^30 {"type":"note"}': 'LIMIT must not be negative',
        '-2^30-1 {}': 'integer out of range', '-2^30-1 {"type":"note"}': 'LIMIT must not be negative',
        '-2^31 {}': 'integer out of range', '-2^31 {"type":"note"}': 'LIMIT must not be negative',
      });
      return { out, unscoped };
    },
  );

  parityTest(
    'searchVector with a source scope refuses a negative window below the scoped window limit by name, in every scope state',
    { methods: ['searchVector'] },
    async (engine, backend) => {
      await seedScopes(engine, backend);
      const OFFSETS: Array<[number, number]> = [
        ...BELOW_BAND.map((window): [number, number] => [20, windowOffset(20, window)]),
        ...BELOW_BAND.map((window): [number, number] => [100, windowOffset(100, window)]),
        // A fraction whose window is just below the limit.
        [20, windowOffset(20, -SCOPED_WINDOW_LIMIT - 0.5)],
      ];
      if (backend === 'rust') {
        let last: unknown;
        for (const [, sourceIds] of SCOPES) {
          for (const [limit, offset] of OFFSETS) {
            for (const opts of [{}, { type: 'note' }, { where: {} }]) {
              const error = await engine.searchVector(basisEmbedding(7), { limit, offset, sourceIds, ...opts }).then(() => null, (e: unknown) => e);
              expect([limit, offset, JSON.stringify(opts), error === null]).toEqual([limit, offset, JSON.stringify(opts), false]);
              expect((error as { code?: string }).code).toBe('engine_capability_missing');
              expect((error as Error).message).toContain('below -42,949,672');
              last = error;
            }
          }
        }
        // The window one above the limit (and the limit itself) is still the SQL text, so the refusal starts exactly below it.
        for (const [, sourceIds] of SCOPES) {
          for (const window of [-SCOPED_WINDOW_LIMIT, -SCOPED_WINDOW_LIMIT + 0.5]) {
            const error = await engine.searchVector(basisEmbedding(7), { limit: 20, offset: windowOffset(20, window), sourceIds }).then(() => null, (e: unknown) => e);
            expect(error).not.toBeNull();
            expect((error as { code?: string }).code).not.toBe('engine_capability_missing');
          }
        }
        // The case ends on the refusal: the harness counts it as the Rust arm's typed refusal.
        throw last;
      }
      // The SQL engines: each scope, on the first call and again after the asynchronous chunk count has landed. The text
      // varies with the scope's share and the call (that is why this engine refuses by name instead of choosing one), so
      // it is recorded as evidence, not compared across engines, and every outcome is a refusal of one of these kinds.
      const texts = new Map<string, number>();
      for (const round of ['first call', 'after the count lands']) {
        if (round !== 'first call') await new Promise((resolve) => setTimeout(resolve, 800));
        for (const [scopeName, sourceIds] of SCOPES) {
          for (const [limit, offset] of OFFSETS) {
            const error = await engine.searchVector(basisEmbedding(7), { limit, offset, sourceIds }).then(() => null, (e: unknown) => e);
            // A negative window is never answered.
            expect([scopeName, round, limit, offset, error === null]).toEqual([scopeName, round, limit, offset, false]);
            const err = error as { code?: string; message: string };
            expect(['2201W', '22003', '22P02']).toContain(err.code as string);
            const outcome = `${err.code} ${err.message.replace(/"[^"]*"/, '"<value>"')}`;
            const key = `${scopeName} | ${round} | ${outcome}`;
            texts.set(key, (texts.get(key) ?? 0) + 1);
          }
        }
      }
      console.log(`SCOPED_NEGATIVE_WINDOW_EVIDENCE ${backend}\n${[...texts].map(([k, n]) => `${n} x ${k}`).join('\n')}`);
      return 'recorded';
    },
  );

  parityTest(
    'searchVector with a source scope and a fraction names integer or bigint by the statement the scope picks (a named loss)',
    { methods: ['searchVector'] },
    async (engine, backend) => {
      // SQL reads the offset as text and picks int4 or bigint by the statement: an index walk (integer) or the joined
      // statement (bigint), by the scope's share of pages. A type filter always takes the joined one. This engine reads a
      // scoped search with no filter as the walk, so it says integer where a mid or tiny scope says bigint. Both refuse.
      await seedScopes(engine, backend);
      const integer = (text: string) => `invalid input syntax for type integer: "${text}"`;
      const bigint = (text: string) => `invalid input syntax for type bigint: "${text}"`;
      const out: Record<string, string> = {};
      for (const round of ['first call', 'after the count lands']) {
        if (round !== 'first call') await new Promise((resolve) => setTimeout(resolve, 800));
        for (const [scopeName, sourceIds] of SCOPES) {
          for (const [offset, shown] of [[1.5, '101.5'], [-1.5, '98.5'], [100.5, '200.5']] as Array<[number, string]>) {
            for (const opts of [{}, { type: 'note' }]) {
              const error = await engine.searchVector(basisEmbedding(7), { limit: 20, offset, sourceIds, ...opts }).then(() => null, (e: unknown) => e);
              expect(error).not.toBeNull();
              const message = (error as Error).message;
              const filtered = 'type' in opts;
              if (filtered) expect(message).toBe(bigint(shown));
              else if (backend === 'rust') expect(message).toBe(integer(shown)); // today's Rust text, in every scope state
              else expect([integer(shown), bigint(shown)]).toContain(message); // the SQL engines' two texts, by scope
              out[`${round} | ${scopeName} | ${offset} ${JSON.stringify(opts)}`] = 'refused';
            }
          }
        }
      }
      return out;
    },
  );

  parityTest(
    'searchVector spells an out-of-range query value the way JavaScript prints it',
    { methods: ['searchVector'] },
    async (engine) => {
      // `embedding` is typed Float32Array, whose values are float4 already: an oversized one is an Infinity and every engine
      // says `infinite value not allowed in vector`. A plain number[] (a caller that skips the type) reaches pgvector with the
      // number's JavaScript text, and pgvector refuses a value past float4 by that text, e.g. `"1e+39" is out of range`.
      const VALUES: Array<[string, number]> = [
        ['1e39', 1e39], ['-1e39', -1e39], ['3.5e38', 3.5e38], ['3.4028236e38', 3.4028236e38], ['1e300', 1e300], ['1.5e-7 is in range', 1.5e-7],
      ];
      const out: Record<string, string> = {};
      for (const [name, value] of VALUES) {
        for (const kind of ['plain', 'float32'] as const) {
          const query: unknown = kind === 'plain' ? Array.from(basisEmbedding(7)) : basisEmbedding(7);
          (query as number[])[1] = value;
          try {
            const rows = await engine.searchVector(query as Float32Array, { limit: 5 });
            out[`${kind} ${name}`] = `ok ${rows.length}`;
          } catch (e) {
            out[`${kind} ${name}`] = `refused ${(e as Error).message}`;
          }
        }
      }
      expect(out['plain 1e39']).toBe('refused "1e+39" is out of range for type vector');
      expect(out['plain 3.5e38']).toBe('refused "3.5e+38" is out of range for type vector');
      expect(out['float32 1e39']).toBe('refused infinite value not allowed in vector');
      expect(out['plain 1.5e-7 is in range']).toBe('ok 0');
      return out;
    },
  );

  parityTest(
    'getEmbeddingsByChunkIds returns stored vectors keyed by chunk id',
    { methods: ['putPage', 'getChunks', 'getEmbeddingsByChunkIds'] },
    async (engine) => {
      await engine.putPage('notes/hydrate', { type: 'note', title: 'Hydrate', compiled_truth: 'x', timeline: '' });
      await installChunks(engine, 'notes/hydrate', [
        chunk(0, 'hydrate zero', { embedding: basisEmbedding(21) }),
        chunk(1, 'hydrate one'),
        chunk(2, 'hydrate two', { embedding: basisEmbedding(23) }),
      ]);
      const chunks = await engine.getChunks('notes/hydrate');
      const indexOf = new Map(chunks.map((c) => [c.id, c.chunk_index]));
      const vectors = await engine.getEmbeddingsByChunkIds(chunks.map((c) => c.id));
      const hotAxis = (v: Float32Array) => v.findIndex((x) => x === 1);
      const byIndex = sorted([...vectors].map(([id, v]) => ({ chunk_index: indexOf.get(id)!, axis: hotAxis(v), dims: v.length })), (r) => String(r.chunk_index));
      expect(byIndex).toEqual([{ chunk_index: 0, axis: 21, dims: 1536 }, { chunk_index: 2, axis: 23, dims: 1536 }]);
      const named = await engine.getEmbeddingsByChunkIds([chunks[0]!.id], 'embedding');
      expect(named.size).toBe(1);
      const empty = await engine.getEmbeddingsByChunkIds([]);
      expect(empty.size).toBe(0);
      return { byIndex, namedSize: named.size, emptySize: empty.size };
    },
  );
  parityTest(
    'keyword pages and chunks agree on scores, phrase and handle boosts, where, dates, sources and boosts',
    { methods: ['countKeywordPages', 'searchKeywordPages', 'searchKeywordChunks'] },
    async (engine, backend) => {
      const day = (iso: string) => new Date(iso);
      await seedPage(engine, {
        slug: 'notes/nebula-drive',
        input: { type: 'note', title: 'Nebula drive', compiled_truth: 'x', timeline: '', frontmatter: { status: 'active', rank: 3 }, effective_date: day('2026-03-01T00:00:00Z'), effective_date_source: 'date' },
        chunks: [chunk(0, 'the nebula drive hums near the core'), chunk(1, 'drive nebula backwards for the drive test')],
      });
      await seedPage(engine, {
        slug: 'notes/drive-log',
        input: { type: 'note', title: 'Drive log', compiled_truth: 'x', timeline: '', frontmatter: { status: ['draft', 'active'] }, effective_date: day('2026-05-10T12:00:00Z'), effective_date_source: 'date' },
        chunks: [chunk(0, 'nebula readings and one drive entry', { chunk_source: 'timeline' })],
      });
      await seedPage(engine, {
        slug: 'archive/nebula-old',
        input: { type: 'concept', title: 'Old nebula', compiled_truth: 'x', timeline: '', frontmatter: { rank: '3' } },
        chunks: [chunk(0, 'nebula drive nebula drive nebula drive')],
      });
      await createSource(engine, backend, 'side');
      await seedPage(engine, {
        slug: 'notes/side-nebula',
        input: { type: 'note', title: 'Side nebula', compiled_truth: 'x', timeline: '' },
        chunks: [chunk(0, 'a nebula drive on the side')],
      }, { sourceId: 'side' });

      const view = (rows: SearchResult[]) => rows.map((r) => ({ slug: r.slug, score: round(r.score), source_id: r.source_id }));
      const q = 'nebula drive';
      const pages = view(await engine.searchKeywordPages(q, undefined, { limit: 10 }));
      const phrase = view(await engine.searchKeywordPages(q, { keywordPhrase: true }, { limit: 10 }));
      const handle = view(await engine.searchKeywordPages('drive-log', undefined, { limit: 10 }));
      const handleCount = await engine.countKeywordPages('drive-log');
      const where = view(await engine.searchKeywordPages(q, { where: { status: ['active'] } }, { limit: 10 }));
      const whereNumber = view(await engine.searchKeywordPages(q, { where: { rank: ['3'] } }, { limit: 10 }));
      const after = view(await engine.searchKeywordPages(q, { afterDate: '2026-04-01' }, { limit: 10 }));
      const before = view(await engine.searchKeywordPages(q, { beforeDate: '2026-03-01T00:00:00Z', beforeDateInclusive: true }, { limit: 10 }));
      const scoped = view(await engine.searchKeywordPages(q, { sourceIds: ['side'] }, { limit: 10 }));
      const boosted = view(await engine.searchKeywordPages(q, { source_boosts: { 'archive/': 0.5, 'notes/': 1.5 } }, { limit: 10 }));
      const excluded = await engine.countKeywordPages(q, { exclude_slug_prefixes: ['archive/'] });
      const chunks = view(await engine.searchKeywordChunks(q, { limit: 10 }));
      const lowDetail = view(await engine.searchKeywordChunks(q, { limit: 10, detail: 'low' }));
      const offset = view(await engine.searchKeywordChunks(q, { limit: 2, offset: 1 }));
      expect(handleCount).toBe(1);
      expect(handle.map((r) => r.slug)).toEqual(['notes/drive-log']);
      expect(lowDetail.some((r) => r.slug === 'notes/drive-log')).toBe(false);
      return { pages, phrase, handle, handleCount, where, whereNumber, after, before, scoped, boosted, excluded, chunks, lowDetail, offset };
    },
  );

  parityTest(
    'searchKeyword serves the hybrid arm options: OR retry by rarity, identifier probe, handles, phrase, rank query and windows',
    { methods: ['searchKeyword'] },
    async (engine) => {
      const day = (iso: string) => new Date(iso);
      await seedPage(engine, {
        slug: 'notes/nebula-drive',
        input: { type: 'note', title: 'Nebula drive', compiled_truth: 'x', timeline: '', frontmatter: { status: 'active' }, effective_date: day('2026-03-01T00:00:00Z'), effective_date_source: 'date' },
        chunks: [chunk(0, 'the nebula drive hums near the core'), chunk(1, 'drive nebula backwards for the drive test')],
      });
      await seedPage(engine, {
        slug: 'notes/drive-log',
        input: { type: 'note', title: 'Drive log', compiled_truth: 'x', timeline: '', frontmatter: { status: 'draft' }, effective_date: day('2026-05-10T12:00:00Z'), effective_date_source: 'date' },
        chunks: [chunk(0, 'nebula readings and one drive entry')],
      });
      await seedPage(engine, {
        slug: 'notes/weekly-digest-412',
        input: { type: 'note', title: 'Weekly digest', compiled_truth: 'x', timeline: '' },
        chunks: [chunk(0, 'digest 412 covered the quokka census')],
      });
      for (const n of [1, 2, 3]) {
        await seedPage(engine, {
          slug: `notes/weekly-digest-${n}`,
          input: { type: 'note', title: `Weekly digest ${n}`, compiled_truth: 'x', timeline: '' },
          chunks: [chunk(0, `the weekly digest said the latest news was about nebula drive work, week ${n}, and more weekly digest news`)],
        });
      }

      const view = (rows: SearchResult[]) => rows.map((r) => ({
        slug: r.slug, chunk_index: r.chunk_index, score: round(r.score),
        relaxed: r.keyword_relaxed ?? false, fill: (r as { keyword_fill?: boolean }).keyword_fill ?? false,
      }));
      const incomplete: string[] = [];
      // What hybridSearch passes the keyword arm (search/hybrid/request.ts, arms.ts): knobs PGLite does not read included.
      const hybrid = {
        limit: 5, detail: undefined, embeddingColumn: { name: 'embedding', dims: 1536 } as never, cjkKeyword: { deadlineMs: 1000, onMeta: () => undefined } as never,
        keywordTimeoutCache: true, vectorLegacyGuard: undefined, hnswIterativeScan: undefined, onVectorPoolMeta: () => undefined,
        onKeywordIncomplete: (reason: string) => { incomplete.push(reason); }, orFallback: true,
      } as Parameters<BrainEngine['searchKeyword']>[1];
      const search = async (q: string, opts: Parameters<BrainEngine['searchKeyword']>[1]) => view(await engine.searchKeyword(q, opts));
      const out = {
        strict: await search('nebula drive', hybrid),
        relaxed: await search('nebula quokka census', hybrid),
        probe: await search('what did the latest weekly digest (#412) say', hybrid),
        handles: await search('drive-log readings nebula', hybrid),
        phrase: await search('nebula drive', { ...hybrid, keywordPhrase: true }),
        rankQuery: await search('nebula drive', { ...hybrid, rankQuery: 'core' }),
        where: await search('nebula drive', { ...hybrid, where: { status: ['active'] } }),
        after: await search('nebula drive', { ...hybrid, afterDate: '2026-04-01' }),
        window: await search('nebula or digest or drive', { limit: 2, offset: 1 }),
        windowPastInner: await search('nebula or digest or drive', { limit: 1, offset: 4 }),
        fill: await search('nebula quokka', { ...hybrid, orFill: true }),
        fillPaged: await search('nebula quokka', { ...hybrid, orFill: true, offset: 1 }),
        strictOnly: await search('nebula quokka', { limit: 5 }),
        empty: await search('', hybrid),
        stopwords: await search('the and of', hybrid),
      };
      expect(out.strict.length).toBeGreaterThan(0);
      expect(out.relaxed.every((r) => r.relaxed)).toBe(true);
      expect(out.relaxed[0]!.slug).toBe('notes/weekly-digest-412');
      expect(out.probe[0]!.slug).toBe('notes/weekly-digest-412');
      expect(out.handles[0]!.slug).toBe('notes/drive-log');
      expect(out.fill.every((r) => r.fill)).toBe(true);
      expect(out.fillPaged).toEqual([]);
      expect(out.strictOnly).toEqual([]);
      expect(incomplete).toEqual([]);
      return out;
    },
  );

  parityTest(
    'searchKeyword with excludePrivate hides the pages the private-page policy hides and a limit counts only visible pages',
    { methods: ['searchKeyword'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'work');
      // The pages the policy hides repeat the term, so they outrank every visible page: a limit that counted them would
      // return fewer visible pages than it asks for.
      const hot = 'lanternfish lanternfish lanternfish lanternfish ledger';
      const plain = 'lanternfish ledger entry';
      const page = (title: string, compiled_truth: string, extra: Record<string, unknown> = {}) =>
        ({ type: 'note' as const, title, compiled_truth, timeline: '', ...extra });
      const put = (slug: string, input: ReturnType<typeof page>, sourceId?: string) =>
        seedPage(engine, { slug, input, chunks: [chunk(0, input.compiled_truth)] }, sourceId ? { sourceId } : undefined);
      await put('notes/open-a', page('Open A', plain));
      await put('notes/open-b', page('Open B', `${plain} again`));
      await put('notes/visibility-private', page('Visibility private', hot, { frontmatter: { visibility: 'private' } }));
      await put('notes/access-private', page('Access private', hot, { frontmatter: { access: 'private' } }));
      await put('notes/confidentiality-secret', page('Confidentiality secret', hot, { frontmatter: { confidentiality: 'secret' } }));
      await put('notes/public-wins', page('Public wins', hot, { frontmatter: { visibility: 'public', access: 'private' } }));
      await put('notes/named-readers', page('Named readers', hot, { frontmatter: { readable_by: ['someone'] } }));
      await put('atoms/derived-atom', page('Derived atom', hot, { type: 'atom' }));
      await put('notes/handle-secret', page('Handle secret', 'unrelated words only', { frontmatter: { visibility: 'private' } }));
      await put('notes/work-open', page('Work open', plain), 'work');
      await put('notes/work-private', page('Work private', hot, { frontmatter: { visibility: 'private' } }), 'work');

      const q = 'lanternfish ledger';
      type Opts = Parameters<BrainEngine['searchKeyword']>[1];
      const slugs = async (query: string, opts?: Opts) =>
        (await engine.searchKeyword(query, opts)).map((r) => `${r.source_id}:${r.slug}`);
      const out = {
        omitted: await slugs(q, { limit: 20 }),
        off: await slugs(q, { limit: 20, excludePrivate: false }),
        on: await slugs(q, { limit: 20, excludePrivate: true }),
        onOneRow: await slugs(q, { limit: 1, excludePrivate: true }),
        onSecondRow: await slugs(q, { limit: 1, offset: 1, excludePrivate: true }),
        onDefaultSource: await slugs(q, { limit: 20, excludePrivate: true, sourceId: 'default' }),
        onWorkSource: await slugs(q, { limit: 20, excludePrivate: true, sourceIds: ['work'] }),
        onTyped: await slugs(q, { limit: 20, excludePrivate: true, type: 'atom' }),
        onRelaxed: await slugs('lanternfish nonesuchword', { limit: 20, excludePrivate: true, orFallback: true }),
        handleOff: await slugs('handle-secret lanternfish', { limit: 20, orFallback: true }),
        handleOn: await slugs('handle-secret lanternfish', { limit: 20, orFallback: true, excludePrivate: true }),
      };
      // The policy hides pages: the visible ones, and no others, answer.
      expect(out.omitted).toEqual(out.off);
      expect(out.off.length).toBe(10);
      expect(sorted(out.on)).toEqual(['default:notes/open-a', 'default:notes/open-b', 'default:notes/public-wins', 'work:notes/work-open']);
      expect(out.onOneRow.length).toBe(1);
      expect(out.onSecondRow.length).toBe(1);
      expect(out.onOneRow).not.toEqual(out.onSecondRow);
      expect(sorted(out.onWorkSource)).toEqual(['work:notes/work-open']);
      expect(out.onTyped).toEqual([]);
      expect(out.handleOff).toContain('default:notes/handle-secret');
      expect(out.handleOn).not.toContain('default:notes/handle-secret');
      return out;
    },
  );

  // The harness counts a typed refusal as an acceptable Rust outcome for a case, so the case above would also pass on a Rust
  // arm that still refused excludePrivate (the arm's tally says how many cases ended on a refusal). This test fails on that
  // arm: it reads the answer, and it asserts the options the store still cannot answer. A refusal caught inside a parity
  // case would fail the arm's check, so both are asserted here on the Rust arm's own engine.
  test('the Rust arm answers excludePrivate and still refuses the options it cannot answer beside it', async () => {
    const rust = arms().find((arm) => arm.backend === 'rust');
    if (!rust) return;
    const engine = rust.engine;
    await seedPage(engine, { slug: 'notes/refusal-probe', input: { type: 'note', title: 'Refusal probe', compiled_truth: 'periwinkle ledger', timeline: '' }, chunks: [chunk(0, 'periwinkle ledger')] });
    await seedPage(engine, {
      slug: 'notes/refusal-hidden',
      input: { type: 'note', title: 'Refusal hidden', compiled_truth: 'periwinkle periwinkle periwinkle ledger', timeline: '', frontmatter: { visibility: 'private' } },
      chunks: [chunk(0, 'periwinkle periwinkle periwinkle ledger')],
    });
    const slugs = async (opts: Parameters<BrainEngine['searchKeyword']>[1]) => (await engine.searchKeyword('periwinkle ledger', opts)).map((r) => r.slug);
    expect(await slugs({ limit: 5 })).toEqual(['notes/refusal-hidden', 'notes/refusal-probe']);
    expect(await slugs({ limit: 5, excludePrivate: true })).toEqual(['notes/refusal-probe']);
    expect(await slugs({ limit: 1, excludePrivate: true })).toEqual(['notes/refusal-probe']);
    const refusal = async (run: () => Promise<unknown>) => {
      const error = await run().then(() => null, (e: unknown) => e as { code?: string; message?: string });
      return { code: error?.code, message: error?.message };
    };
    for (const extra of [{ minTrust: 'medium' }, { suppressFlagged: true }, { notAnOption: true }]) {
      const got = await refusal(() => engine.searchKeyword('periwinkle', { excludePrivate: true, ...extra } as never));
      expect(got.code).toBe('engine_capability_missing');
      expect(got.message).toContain(Object.keys(extra)[0]!);
    }
    // The title arm and the page count answer excludePrivate too (their own parity cases read the rows); the other keyword
    // members refuse it.
    expect((await engine.searchTitles('refusal probe', { limit: 5, excludePrivate: true })).map((r) => r.slug)).toEqual(['notes/refusal-probe']);
    expect((await engine.searchTitles('refusal', { limit: 5 })).map((r) => r.slug).sort()).toEqual(['notes/refusal-hidden', 'notes/refusal-probe']);
    for (const extra of [{ minTrust: 'medium' }, { suppressFlagged: true }, { notAnOption: true }]) {
      const got = await refusal(() => engine.searchTitles('refusal', { excludePrivate: true, ...extra } as never));
      expect(got.code).toBe('engine_capability_missing');
      expect(got.message).toContain(Object.keys(extra)[0]!);
    }
    expect(await engine.countKeywordPages('periwinkle', { excludePrivate: true })).toBe(1);
    expect(await engine.countKeywordPages('periwinkle')).toBe(2);
    // searchKeywordPages serves excludePrivate too (as searchKeyword does), so its visible rows match.
    const pages = await engine.searchKeywordPages('periwinkle', { excludePrivate: true }, { limit: 5, offset: 0 });
    expect(pages.map((r) => r.slug)).toEqual(['notes/refusal-probe']);
    const others: Array<[string, () => Promise<unknown>]> = [
      ['searchKeywordChunks', () => engine.searchKeywordChunks('periwinkle', { excludePrivate: true })],
    ];
    for (const [member, run] of others) {
      const got = await refusal(run);
      expect({ member, code: got.code, message: got.message }).toMatchObject({ code: 'engine_capability_missing', message: expect.stringContaining('option excludePrivate') });
    }
  });

  parityTest(
    'searchTitles with excludePrivate hides the pages the private-page policy hides, matches titles only and counts only visible pages',
    { methods: ['searchTitles'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'work');
      const put = (slug: string, title: string, frontmatter?: Record<string, unknown>, sourceId?: string, type: 'note' | 'atom' = 'note', timeline = '') =>
        seedPage(engine, {
          slug,
          input: { type, title, compiled_truth: `${title} body`, timeline, ...(frontmatter ? { frontmatter } : {}) },
          chunks: [chunk(0, `${title} body`)],
        }, sourceId ? { sourceId } : undefined);
      // The hidden pages repeat the term in the title, so they outrank every visible page: a limit that counted them would
      // return fewer visible pages than it asks for.
      await put('notes/open-a', 'Pelican ledger');
      await put('notes/open-b', 'Pelican ledger again and again');
      await put('notes/visibility-private', 'Pelican pelican pelican ledger', { visibility: 'private' });
      await put('notes/access-private', 'Pelican pelican pelican ledger access', { access: 'private' });
      await put('notes/public-wins', 'Pelican public ledger', { visibility: 'public', access: 'private' });
      await put('notes/named-readers', 'Pelican pelican named ledger', { readable_by: ['someone'] });
      await put('atoms/derived-atom', 'Pelican pelican derived ledger', undefined, undefined, 'atom');
      await put('notes/work-open', 'Pelican work ledger', undefined, 'work');
      await put('notes/work-private', 'Pelican pelican work ledger', { visibility: 'private' }, 'work');
      // The word is in the timeline only: the whole-vector match finds the page, the title-only match (the safe-chunks rule) does not.
      await put('notes/sealed-timeline', 'Heron notes', undefined, undefined, 'note', 'kingfisher sighted');
      await put('notes/sealed-timeline-private', 'Heron private notes', { visibility: 'private' }, undefined, 'note', 'kingfisher sighted');

      const q = 'pelican ledger';
      type Opts = Parameters<BrainEngine['searchTitles']>[1];
      const slugs = async (query: string, opts?: Opts) =>
        (await engine.searchTitles(query, opts)).map((r) => `${r.source_id}:${r.slug}`);
      const out = {
        omitted: await slugs(q, { limit: 20 }),
        off: await slugs(q, { limit: 20, excludePrivate: false }),
        on: await slugs(q, { limit: 20, excludePrivate: true }),
        onOneRow: await slugs(q, { limit: 1, excludePrivate: true }),
        onSecondRow: await slugs(q, { limit: 1, offset: 1, excludePrivate: true }),
        onDefaultSource: await slugs(q, { limit: 20, excludePrivate: true, sourceId: 'default' }),
        onWorkSource: await slugs(q, { limit: 20, excludePrivate: true, sourceIds: ['work'] }),
        onTyped: await slugs(q, { limit: 20, excludePrivate: true, type: 'atom' }),
        onRelaxed: await slugs('pelican ledger nonesuchword', { limit: 20, excludePrivate: true }),
        timelineOff: await slugs('kingfisher', { limit: 20 }),
        timelineOn: await slugs('kingfisher', { limit: 20, excludePrivate: true }),
        timelineOnSafeOff: await slugs('kingfisher', { limit: 20, excludePrivate: true, requireSafeChunks: false }),
      };
      expect(out.omitted).toEqual(out.off);
      expect(out.off.length).toBe(9);
      expect(sorted(out.on)).toEqual(['default:notes/open-a', 'default:notes/open-b', 'default:notes/public-wins', 'work:notes/work-open']);
      expect(out.onOneRow.length).toBe(1);
      expect(out.onSecondRow.length).toBe(1);
      expect(out.onOneRow).not.toEqual(out.onSecondRow);
      expect(sorted(out.onWorkSource)).toEqual(['work:notes/work-open']);
      expect(out.onTyped).toEqual([]);
      expect(sorted(out.onRelaxed)).toEqual(sorted(out.on));
      // excludePrivate turns the safe-chunks rule on, which matches titles alone; requireSafeChunks: false keeps the whole-vector match.
      expect(sorted(out.timelineOff)).toEqual(['default:notes/sealed-timeline', 'default:notes/sealed-timeline-private']);
      expect(out.timelineOn).toEqual([]);
      expect(out.timelineOnSafeOff).toEqual(['default:notes/sealed-timeline']);
      return out;
    },
  );

  parityTest(
    'searchTitles: sealed timelines, timeline entries, the candidate cut, the OR retry by rarity, identifiers and paging',
    { methods: ['searchTitles'] },
    async (engine) => {
      const { __setTitleWholeVectorCandidatesForTests, titleWholeVectorCandidates } = await import('../../src/core/search/title-statement.ts');
      const put = (slug: string, title: string, timeline: string, sealed = true) =>
        seedPage(engine, {
          slug,
          input: { type: 'note', title, compiled_truth: `${title} body`, timeline },
          chunks: sealed ? [chunk(0, `${title} body`)] : undefined,
        });
      await put('notes/flight-log', 'Flight Log', 'quokka sighted near the hangar');
      await put('notes/comet-tally', 'Comet Tally', '');
      await put('notes/comet-vault', 'Comet Vault', 'atlas mention');
      await put('notes/vault-atlas', 'Vault Atlas', '');
      await put('notes/weekly-digest', 'Weekly Digest 412', '');
      await put('people/matthew-example', 'Matthew Example', '');
      // A page never sealed is not served (servedTextProjectionFilter), even with a timeline entry in its trigger vector.
      await put('notes/walrus-page', 'Walrus Page', 'first', false);
      await engine.addTimelineEntry('notes/walrus-page', { date: '2026-01-02', summary: 'pinniped migration', detail: 'tundra' });
      await put('notes/walrus-page', 'Walrus Page', 'second', false);
      // An entry added after the seal is not in the sealed vector.
      await engine.addTimelineEntry('notes/flight-log', { date: '2026-01-03', summary: 'zebra crossing', detail: '' });

      const incomplete: string[] = [];
      const view = (rows: SearchResult[]) =>
        rows.map((r) => ({ slug: r.slug, relaxed: r.keyword_relaxed === true, score: round(r.score), chunk: r.chunk_text }));
      const search = async (q: string, opts: Parameters<BrainEngine['searchTitles']>[1] = {}) =>
        view(await engine.searchTitles(q, { limit: 5, onKeywordIncomplete: (r) => incomplete.push(r), ...opts }));
      const out = {
        timeline: await search('quokka hangar'),
        pinniped: await search('pinniped tundra'),
        zebra: await search('zebra'),
        comet: await search('comet'),
        paged: await search('comet', { limit: 1, offset: 1 }),
        rarity: await search('comet atlas quokka'),
        rarityPaged: await search('comet atlas quokka', { offset: 1 }),
        ident: await search('what did digest #412 say'),
        variant: await search('Matt Example'),
        cut: [] as ReturnType<typeof view>,
        cutRelaxed: [] as ReturnType<typeof view>,
        incomplete,
      };
      const cap = titleWholeVectorCandidates();
      __setTitleWholeVectorCandidatesForTests(1);
      try {
        out.cut = await search('comet');
        out.cutRelaxed = await search('comet atlas quokka');
      } finally {
        __setTitleWholeVectorCandidatesForTests(cap);
      }
      expect(out.timeline.map((r) => r.slug)).toEqual(['notes/flight-log']);
      expect(out.zebra).toEqual([]);
      expect(out.pinniped).toEqual([]);
      expect(out.comet.length).toBe(2);
      expect(out.rarity.every((r) => r.relaxed)).toBe(true);
      expect(out.ident[0]!.slug).toBe('notes/weekly-digest');
      expect(out.variant[0]!.slug).toBe('people/matthew-example');
      expect(out.incomplete).toContain('candidate_budget');
      return out;
    },
  );

  parityTest(
    'searchTitles: a re-put of an unchanged sealed page reads the trigger vector (title, raw timeline, every entry)',
    { methods: ['searchTitles'] },
    async (engine) => {
      const page = { type: 'note' as const, title: 'Harbor Log', compiled_truth: 'Harbor Log body', timeline: 'ferry arrived at dawn' };
      await seedPage(engine, { slug: 'notes/harbor-log', input: page, chunks: [chunk(0, 'Harbor Log body')] });
      // An entry added after the seal is not in the sealed vector.
      await engine.addTimelineEntry('notes/harbor-log', { date: '2026-01-04', summary: 'narwhal surfaced', detail: 'fjord' });
      const view = (rows: SearchResult[]) => rows.map((r) => ({ slug: r.slug, score: round(r.score), chunk: r.chunk_text }));
      const search = async (q: string) => view(await engine.searchTitles(q, { limit: 5 }));
      const sealed = { entry: await search('narwhal fjord'), timeline: await search('ferry dawn') };
      // The same input again: the page keeps its revision and seal, and the trigger rewrites the vector.
      await seedPage(engine, { slug: 'notes/harbor-log', input: page });
      const reput = { entry: await search('narwhal fjord'), timeline: await search('ferry dawn'), title: await search('harbor') };
      expect(sealed.entry).toEqual([]);
      expect(sealed.timeline.map((r) => r.slug)).toEqual(['notes/harbor-log']);
      expect(reput.entry.map((r) => r.slug)).toEqual(['notes/harbor-log']);
      return { sealed, reput };
    },
  );
});
