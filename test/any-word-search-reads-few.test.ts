/**
 * A question no chunk answers word for word is answered from the chunks that hold most of its words.
 *
 * Contract protected: on a large Postgres brain the any-word retry finds the chunks that hold several of the question's
 * words in the index and scores only those, and its rows are the ones it returns when it scores every chunk that holds
 * any word. When few chunks hold several words, the rest are filled in as before. Regression that fails it: master
 * scored every chunk with any one word, tens of thousands of single reads, hit the time limit when they were not in
 * memory, and then answered from an arbitrary thousand of them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { anyWordRows, severalWordsTexts, untrackedWordsText, type OrTokenShareRow } from '../src/core/search/keyword-or-narrow.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const word = (token: string, share: number | null, lexeme_list = [token]): OrTokenShareRow => ({ token, lexemes: lexeme_list.length, lexeme_list, share, rows: 2_000_000, analyzed: true });

describe('the texts an any-word retry tries', () => {
  test('most words first, two words last, and none for one or two words', () => {
    expect(severalWordsTexts([word('harbor', 0.2), word('crane', 0.1)])).toEqual([]);
    expect(severalWordsTexts([word('harbor', 0.02), word('crane', 0.01), word('lantern', null)])).toEqual(['lantern crane OR lantern harbor OR crane harbor']);
    expect(severalWordsTexts(['a1', 'b1', 'c1', 'd1'].map(t => word(t, null)))).toEqual([
      'a1 b1 c1 OR a1 b1 d1 OR a1 c1 d1 OR b1 c1 d1', 'a1 b1 OR a1 c1 OR a1 d1 OR b1 c1 OR b1 d1 OR c1 d1']);
  });

  test('common words that meet in many chunks are combined only with the rarest word', () => {
    expect(severalWordsTexts([word('learn', 0.07), word('start', 0.08), word('witchcraft', null)])).toEqual(['witchcraft learn OR witchcraft start']);
    expect(severalWordsTexts([word('learn', 0.07), word('start', 0.08), word('coven', 0.002), word('witchcraft', null)])[1]).toBe(
      'witchcraft coven OR witchcraft learn OR witchcraft start OR coven learn OR coven start');
  });

  test('stopwords and a second form of the same word are not further words', () => {
    expect(severalWordsTexts([word('the', null, []), word('run', 0.1, ['run']), word('running', 0.1, ['run']), word('harbor', null)])).toEqual([]);
  });

  test('a long question combines its eight rarest words', () => {
    const texts = severalWordsTexts(Array.from({ length: 14 }, (_, i) => word(`w${i}`, (14 - i) / 10_000)));
    expect(texts).toHaveLength(4);
    expect(texts[0].split(' OR ')).toHaveLength(56);
    expect(new Set(texts[0].replace(/ OR /g, ' ').split(' '))).toEqual(new Set(['w6', 'w7', 'w8', 'w9', 'w10', 'w11', 'w12', 'w13']));
  });

  test('the untracked words are a text of their own only beside tracked ones', () => {
    expect(untrackedWordsText([word('harbor', 0.2), word('zorb', null), word('quill', null)])).toBe('zorb OR quill');
    expect(untrackedWordsText([word('zorb', null)])).toBeNull();
    expect(untrackedWordsText([word('harbor', 0.2)])).toBeNull();
  });
});

describe('which text answers', () => {
  const row = (page_id: number, score: number) => ({ page_id, score, bounded_rows: 100 });
  const answer = async (found: Record<string, ReturnType<typeof row>[]>, stopAfter = Infinity) => {
    const ran: string[] = [];
    const a = await anyWordRows({ several: ['three', 'two'], untracked: 'rare', any: 'any', limit: 10, run: async text => { ran.push(text); return found[text] ?? []; }, stopped: () => ran.length >= stopAfter });
    return { ran, narrowed: a.narrowed, pages: a.rows.map(r => r.page_id) };
  };
  const ten = Array.from({ length: 10 }, (_, i) => row(i + 1, 1 - i / 100));

  test('the first text that fills the limit', async () => {
    expect(await answer({ three: ten })).toEqual({ ran: ['three'], narrowed: false, pages: ten.map(r => r.page_id) });
    expect((await answer({ three: ten.slice(5), two: ten })).ran).toEqual(['three', 'two']);
  });

  test('the rare words end it once enough pages are found; rows of every text are kept, best first', async () => {
    expect(await answer({ two: [row(7, 0.5)], rare: [row(8, 0.6), row(9, 0.1)] })).toEqual({ ran: ['three', 'two', 'rare'], narrowed: true, pages: [8, 7, 9] });
    expect(await answer({ two: [row(7, 0.5)], any: [row(7, 0.5), row(3, 0.9)] })).toEqual({ ran: ['three', 'two', 'rare', 'any'], narrowed: false, pages: [3, 7] });
  });

  test('out of time, the rows at hand are the answer', async () => {
    expect(await answer({ three: [row(7, 0.5)] }, 1)).toEqual({ ran: ['three'], narrowed: false, pages: [7] });
  });
});

if (testBackends().includes('postgres')) {
  describe('postgres', () => {
    let engine: PostgresEngine;
    let close: () => Promise<void>;
    const EACH = 3_000;

    beforeAll(async () => {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      const add = (prefix: string, count: number, text: string) => engine.executeRaw(`WITH added AS (
          INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
          SELECT '${prefix}-' || i, 'default', 'note', 'p' || i, 'x', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
          FROM generate_series(1, ${count}) i RETURNING id, slug)
        INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) SELECT id, 0, '${text} ' || slug, 'compiled_truth' FROM added`);
      for (const w of ['harbor', 'lantern', 'crane', 'granite']) await add(`one/${w}`, EACH, `${w} ${w}`);
      await add('two/x', 200, 'harbor crane');
      await add('three/x', 40, 'harbor quiet crane granite');
      await add('few/x', 4, 'zorbex harbor');
      const title = (prefix: string, count: number, text: string) => engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
          SELECT '${prefix}-' || i, 'default', 'note', '${text} ' || i, 'x', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4 FROM generate_series(1, ${count}) i`);
      for (const w of ['walnut', 'cobalt', 'meadow', 'turbine']) await title(`title-one/${w}`, EACH, w);
      await title('title-two/x', 60, 'walnut cobalt');
      await title('title-three/x', 10, 'walnut quiet cobalt meadow');
      await title('companies/x', 1, 'acme');
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, knowledge_revision, text_projection_revision, chunker_version)
        VALUES ('people/alice-example', 'default', 'person', 'Alice Example', 'x', '- 2026-02-06: quillwort boat delivered', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4)`);
      await engine.executeRaw('ANALYZE');
    }, 300_000);
    afterAll(async () => { await close?.(); });

    async function ask(query: string, leadingMinChunks: number, excludePrivate: boolean, limit = 30) {
      Object.assign(engine, { leadingMinChunks });
      const target = engine as unknown as { withScopedReadTransaction: (ids: unknown, id: unknown, cb: (tx: object) => unknown, opts?: unknown) => unknown };
      const own = target.withScopedReadTransaction;
      let scored = 0;
      target.withScopedReadTransaction = function (ids, id, cb, opts) {
        return own.call(this, ids, id, tx => cb(new Proxy(tx, {
          get(sqlTag, key) {
            const value = Reflect.get(sqlTag, key);
            if (key !== 'unsafe') return value;
            return async (sql: string, params?: unknown) => {
              const rows = await (value as (s: string, p?: unknown) => Promise<Array<Record<string, unknown>>>).call(sqlTag, sql, params);
              scored += Number(rows[0]?.bounded_rows ?? 0);
              return rows;
            };
          },
        })), opts);
      };
      const incomplete: string[] = [];
      try {
        const rows = await engine.searchKeyword(query, { limit, orFallback: true, excludePrivate, onKeywordIncomplete: reason => incomplete.push(reason) });
        return { rows: rows.map(r => [r.slug, r.score, r.keyword_relaxed]), scored, incomplete };
      } finally {
        delete (target as { withScopedReadTransaction?: unknown }).withScopedReadTransaction;
      }
    }

    test('the same rows as scoring every chunk with any word, from a few hundred chunks', async () => {
      for (const excludePrivate of [false, true]) {
        for (const query of ['harbor lantern crane granite', 'lantern crane harbor']) {
          const every = await ask(query, Infinity, excludePrivate), now = await ask(query, 1, excludePrivate);
          expect(every.scored).toBeGreaterThan(EACH);
          expect(now.scored).toBeLessThan(EACH / 4);
          expect(now.rows).toEqual(every.rows);
          expect(now.rows).toHaveLength(30);
          expect(now.incomplete).toEqual([]);
        }
      }
    }, 120_000);

    test('titles with several of the words answer without ranking every title with one', async () => {
      const titles = async (query: string, leadingMinChunks: number, limit: number) => {
        Object.assign(engine, { leadingMinChunks });
        await engine.searchKeyword(query, { limit, excludePrivate: true }); // beside it in a search, and what knows the brain's size
        const target = engine as unknown as { withScopedReadTransaction: (ids: unknown, id: unknown, cb: (tx: object) => unknown, opts?: unknown) => unknown };
        const own = target.withScopedReadTransaction;
        let ranked = 0;
        target.withScopedReadTransaction = function (ids, id, cb, opts) {
          return own.call(this, ids, id, tx => cb(new Proxy(tx, {
            get(sqlTag, key) {
              const value = Reflect.get(sqlTag, key);
              if (key !== 'unsafe') return value;
              return async (sql: string, params?: unknown) => {
                const run = value as (s: string, p?: unknown) => Promise<Array<Record<string, unknown>>>;
                if (sql.includes('ts_rank')) {
                  const pagesRead = (node: Record<string, unknown>): number => Math.max(node['Node Type'] === 'Bitmap Index Scan' ? 0 : Number(node['Actual Rows']), ...(node.Plans as Array<Record<string, unknown>> ?? []).map(pagesRead));
                  ranked = Math.max(ranked, pagesRead(((await run.call(sqlTag, `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params))[0]['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>)[0].Plan));
                }
                return run.call(sqlTag, sql, params);
              };
            },
          })), opts);
        };
        try {
          const rows = await engine.searchTitles(query, { limit, orFallback: true, excludePrivate: true });
          return { slugs: rows.map(r => r.slug), ranked };
        } finally {
          delete (target as { withScopedReadTransaction?: unknown }).withScopedReadTransaction;
        }
      };
      const every = await titles('walnut cobalt meadow turbine', Infinity, 30), now = await titles('walnut cobalt meadow turbine', 1, 30);
      expect(every.ranked).toBeGreaterThan(EACH);
      expect(now.ranked).toBeLessThan(EACH / 4);
      expect(now.slugs).toEqual(every.slugs);
      expect(now.slugs.slice(0, 10).every(s => s.startsWith('title-three/'))).toBe(true);
      const wide = await titles('walnut cobalt meadow turbine', 1, 100);
      expect(wide.slugs).toHaveLength(100);
      expect(wide.slugs.filter(s => s.startsWith('title-one/'))).toHaveLength(30);
    }, 120_000);

    test('thousands of titles with one word of a long question leave the page titled with another its place', async () => {
      Object.assign(engine, { leadingMinChunks: 1 });
      const query = 'who looks after acme since the last walnut shipment arrived';
      await engine.searchKeyword(query, { limit: 30, excludePrivate: true });
      for (const excludePrivate of [false, true]) {
        const rows = await engine.searchTitles(query, { limit: 30, orFallback: true, excludePrivate });
        expect(rows[0].slug).toBe('companies/x-1');
        expect(rows).toHaveLength(30);
      }
    }, 120_000);

    test('a local question finds the page whose timeline alone holds its rare word', async () => {
      Object.assign(engine, { leadingMinChunks: 1 });
      for (const query of ['quillwort shipment', 'who shipped the quillwort vessel']) {
        await engine.searchKeyword(query, { limit: 30 });
        expect((await engine.searchTitles(query, { limit: 30, orFallback: true })).map(r => r.slug)).toEqual(['people/alice-example']);
        expect(await engine.searchTitles(query, { limit: 30, orFallback: true, excludePrivate: true })).toEqual([]);
      }
    }, 120_000);

    test('when few chunks hold several words, a page with a rare one still leads and the page fills up', async () => {
      const { rows } = await ask('zorbex lantern', 1, true, 10);
      expect(rows.slice(0, 4).map(r => String(r[0]).split('-')[0])).toEqual(Array(4).fill('few/x'));
      const wide = await ask('zorbex lantern granite', 1, true, 100);
      expect(wide.rows).toHaveLength(100);
      expect(wide.rows.filter(r => String(r[0]).startsWith('few/x'))).toHaveLength(4);
    }, 120_000);
  });
}
