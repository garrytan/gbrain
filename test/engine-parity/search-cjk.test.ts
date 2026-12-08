/**
 * BrainEngine parity — keyword search over a CJK query (the substring fallback).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a query with CJK characters skips full-text search on every arm. searchKeyword and
 *    searchKeywordChunks run engine-sql/cjk-search.ts (strict AND of the match terms, the OR fallback,
 *    the term-count + raw-query bonus + position score, best chunk per page), and countKeywordPages,
 *    searchKeywordPages and searchTitles match the same terms. Every arm returns the same rows and scores.
 *  - Regression: an engine that refuses a CJK query, ranks it by a different formula, folds case
 *    differently, keeps Korean particles, or drops the filters returns other pages for a Japanese,
 *    Chinese or Korean search depending on the backend.
 *  - Why existing coverage misses it: test/cjk-keyword-fallback.test.ts and test/cjk-keyword-sql.test.ts
 *    run PGLite only; search.test.ts uses English queries.
 *  - Seam: none. Typed methods only; seeding goes through chunk-fixtures.ts. The bounded arm
 *    (`cjkKeyword`) stays in the Rust unit tests and test/cjk-keyword-fallback.test.ts: Postgres bounds
 *    it by a deadline, PGLite and Rust by a chunk count.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { parityArms, sorted } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';

const { parityTest } = parityArms(testBackends());

const round = (n: number) => Math.round(n * 1e4) / 1e4;
const view = (rows: SearchResult[]) => rows.map((r) => ({ slug: r.slug, chunk_index: r.chunk_index, type: r.type, score: round(r.score) }));

/** Scores as the arm returned them: the OR, phrase and tier cases compare them byte for byte. */
const exact = (rows: SearchResult[]) => rows.map((r) => ({ slug: r.slug, chunk_index: r.chunk_index, score: r.score }));

/** Pages for the OR, quoted-phrase, per-page window and keyless cases. */
async function seedOrCorpus(engine: BrainEngine): Promise<void> {
  const page = (slug: string, texts: string[]) =>
    seedPage(engine, { slug, input: { type: 'note', title: slug, compiled_truth: texts.join('\n\n'), timeline: '' }, chunks: texts.map((t, i) => chunk(i, t)) });
  await page('notes/tokyo-only', ['東京の天気は晴れ']);
  await page('notes/osaka-only', ['大阪の天気は雨']);
  await page('notes/both', ['東京と大阪の天気']);
  await page('notes/spaced-tower', ['東京 タワー の写真']);
  await page('notes/spaced-tower-osaka', ['東京 タワー と大阪の写真']);
  await page('notes/glued-tower', ['東京タワーの写真']);
  await page('notes/kyoto-long', Array.from({ length: 7 }, (_, i) => `${'京都'.repeat(4)} 段落${i}`));
  await page('notes/kyoto-short', ['京都']);
}

async function seedCorpus(engine: BrainEngine): Promise<void> {
  const page = (slug: string, type: 'note' | 'concept', title: string, texts: string[]) =>
    seedPage(engine, {
      slug,
      input: { type, title, compiled_truth: texts.join('\n\n'), timeline: '' },
      chunks: texts.map((t, i) => chunk(i, t)),
    });
  await page('notes/tokyo-osaka', 'note', '東京と大阪', ['東京と大阪の旅行。東京は大きい。', '大阪の食べ物']);
  await page('notes/tokyo', 'note', '東京タワー', ['東京タワーの話。東京 大阪 の比較はない。']);
  await page('notes/osaka', 'note', '大阪城', ['大阪城の話', '大阪 大阪 大阪']);
  await page('concepts/tokyo-guide', 'concept', '東京ガイド', ['東京 大阪 ガイド']);
  await page('notes/seoul', 'note', '서울 회의', ['서울 회의 메모', '혈당 수치 기록']);
  await page('notes/mixed-case', 'note', 'Tokyo東京', ['Tokyo東京 guide', 'tokyo東京 notes']);
  await page('notes/english', 'note', 'English only', ['plain words about nothing']);
}

describe('engine parity: CJK keyword search', () => {
  parityTest(
    'searchKeyword ranks CJK queries with the strict AND, the score formula and best chunk per page',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedCorpus(engine);
      const out: Record<string, unknown> = {};
      for (const q of ['東京', '東京 大阪', '大阪', '城', '存在しない']) {
        out[q] = view(await engine.searchKeyword(q, { limit: 10 }));
      }
      expect((out['東京 大阪'] as { slug: string }[]).map((r) => r.slug)).not.toContain('notes/osaka');
      expect(out['存在しない']).toEqual([]);
      return out;
    },
  );

  parityTest(
    'searchKeyword honors limit, offset, type and slug excludes on a CJK query',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedCorpus(engine);
      const q = '東京';
      const slugs = async (opts: Parameters<BrainEngine['searchKeyword']>[1]) => (await engine.searchKeyword(q, opts)).map((r) => r.slug);
      const all = await slugs({ limit: 10 });
      const limited = await slugs({ limit: 2 });
      const offset = await slugs({ limit: 2, offset: 2 });
      expect([...limited, ...offset]).toEqual(all.slice(0, 4));
      const typed = await slugs({ limit: 10, type: 'concept' });
      expect(typed).toEqual(['concepts/tokyo-guide']);
      const excluded = await slugs({ limit: 10, exclude_slugs: ['notes/tokyo'] });
      expect(excluded).not.toContain('notes/tokyo');
      const prefixExcluded = await slugs({ limit: 10, exclude_slug_prefixes: ['notes/'] });
      return { all, limited, offset, typed, excluded, prefixExcluded };
    },
  );

  parityTest(
    'searchKeyword takes the OR fallback only when asked and the strict rows fall short',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedCorpus(engine);
      const q = '大阪城 タワー';
      const strict = view(await engine.searchKeyword(q, { limit: 10 }));
      expect(strict).toEqual([]);
      const any = view(await engine.searchKeyword(q, { limit: 10, orFallback: true }));
      expect(sorted(any.map((r) => r.slug))).toEqual(['notes/osaka', 'notes/tokyo']);
      // One term: no fallback, even when asked.
      const single = view(await engine.searchKeyword('城タワー', { limit: 10, orFallback: true }));
      expect(single).toEqual([]);
      const filled = view(await engine.searchKeyword('東京 大阪', { limit: 10, orFallback: true }));
      return { strict, any, single, filled };
    },
  );

  parityTest(
    'searchKeyword strips Korean particles and folds the case of a mixed-script term',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedCorpus(engine);
      const korean = view(await engine.searchKeyword('혈당에서', { limit: 10 }));
      expect(korean.map((r) => r.slug)).toEqual(['notes/seoul']);
      const mixed = view(await engine.searchKeyword('TOKYO東京', { limit: 10 }));
      expect(mixed.map((r) => r.slug)).toEqual(['notes/mixed-case']);
      return { korean, mixed };
    },
  );

  parityTest(
    'searchKeywordChunks returns every matching chunk of a CJK query',
    { methods: ['searchKeywordChunks'] },
    async (engine) => {
      await seedCorpus(engine);
      const out: Record<string, unknown> = {};
      for (const q of ['大阪', '東京 大阪', 'tokyo東京']) {
        out[q] = view(await engine.searchKeywordChunks(q, { limit: 20 }));
      }
      const osaka = (out['大阪'] as { slug: string }[]).filter((r) => r.slug === 'notes/osaka');
      expect(osaka.length).toBe(2);
      out.window = view(await engine.searchKeywordChunks('大阪', { limit: 2, offset: 1 }));
      return out;
    },
  );

  parityTest(
    'countKeywordPages and searchKeywordPages match every CJK term',
    { methods: ['countKeywordPages', 'searchKeywordPages'] },
    async (engine) => {
      await seedCorpus(engine);
      const out: Record<string, unknown> = {};
      for (const q of ['東京', '東京 大阪', '혈당에서', '存在しない']) {
        out[q] = {
          count: await engine.countKeywordPages(q),
          pages: view(await engine.searchKeywordPages(q, undefined, { limit: 10 })),
        };
      }
      expect((out['存在しない'] as { count: number }).count).toBe(0);
      out.window = view(await engine.searchKeywordPages('東京', undefined, { limit: 2, offset: 1 }));
      out.typed = await engine.countKeywordPages('東京', { type: 'concept' });
      return out;
    },
  );

  parityTest(
    'a CJK query with OR matches either alternative on every keyword member',
    { methods: ['searchKeyword', 'searchKeywordChunks', 'countKeywordPages', 'searchKeywordPages'] },
    async (engine) => {
      await seedOrCorpus(engine);
      const q = '東京 OR 大阪';
      const pages = exact(await engine.searchKeyword(q, { limit: 20 }));
      const slugs = pages.map((r) => r.slug);
      // One word is enough: the pages holding only one of the two words are matches.
      expect(slugs).toContain('notes/tokyo-only');
      expect(slugs).toContain('notes/osaka-only');
      expect(slugs).not.toContain('notes/kyoto-long');
      // A page holding both words ranks above one holding a single word.
      expect(slugs.indexOf('notes/both')).toBeLessThan(slugs.indexOf('notes/tokyo-only'));
      const chunks = exact(await engine.searchKeywordChunks(q, { limit: 40 }));
      expect(chunks.map((r) => r.slug)).toContain('notes/osaka-only');
      const count = await engine.countKeywordPages(q);
      expect(count).toBe(pages.length);
      const paged = exact(await engine.searchKeywordPages(q, undefined, { limit: 20 }));
      expect(sorted(paged.map((r) => r.slug))).toEqual(sorted(slugs));
      return { pages, chunks, count, paged };
    },
  );

  parityTest(
    'a quoted CJK phrase stays one required term, and the OR fallback never relaxes it',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedOrCorpus(engine);
      // One quoted phrase is one term: it needs the fallback no more than a one-word query does.
      const phrase = exact(await engine.searchKeyword('"東京 タワー"', { limit: 20, orFallback: true }));
      expect(sorted(phrase.map((r) => r.slug))).toEqual(['notes/spaced-tower', 'notes/spaced-tower-osaka']);
      // The phrase plus a word: the fallback ranks on the word but keeps the phrase required.
      const mixed = exact(await engine.searchKeyword('"東京 タワー" 大阪', { limit: 20, orFallback: true }));
      expect(mixed.map((r) => r.slug)).toEqual(['notes/spaced-tower-osaka', 'notes/spaced-tower']);
      const strict = exact(await engine.searchKeyword('"東京 タワー" 大阪', { limit: 20 }));
      expect(strict.map((r) => r.slug)).toEqual(['notes/spaced-tower-osaka']);
      return { phrase, mixed, strict };
    },
  );

  parityTest(
    'a CJK page window holds one row per page however many chunks the first page matches',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedOrCorpus(engine);
      // Seven chunks of one page outrank the other page's single chunk; the window still holds both pages.
      const first = exact(await engine.searchKeyword('京都', { limit: 2 }));
      expect(first.map((r) => r.slug)).toEqual(['notes/kyoto-long', 'notes/kyoto-short']);
      const second = exact(await engine.searchKeyword('京都', { limit: 1, offset: 1 }));
      expect(second.map((r) => r.slug)).toEqual(['notes/kyoto-short']);
      return { first, second };
    },
  );

  parityTest(
    'keyless hybridSearch ranks a CJK OR-fallback query the same on every arm',
    { methods: ['searchKeyword'] },
    async (engine) => {
      await seedOrCorpus(engine);
      const out: Record<string, unknown> = {};
      for (const q of ['東京 大阪', '東京 OR 大阪', '"東京 タワー" 大阪']) {
        const rows = await hybridSearch(engine, q, { limit: 10, useCache: false });
        out[q] = rows.map((r) => ({ slug: r.slug, score: r.score }));
      }
      expect((out['東京 大阪'] as { slug: string }[])[0]!.slug).toBe('notes/both');
      return out;
    },
  );

  parityTest(
    'searchTitles finds CJK titles',
    { methods: ['searchTitles'] },
    async (engine) => {
      await seedCorpus(engine);
      const out: Record<string, unknown> = {};
      for (const q of ['東京', '大阪城', '서울']) {
        out[q] = sorted((await engine.searchTitles(q, { limit: 20 })).map((r) => r.slug));
      }
      return out;
    },
  );
});

