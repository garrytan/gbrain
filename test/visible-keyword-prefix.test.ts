/**
 * A remote or member-preview keyword page reads the caller's visible population only as deep as the page needs
 * (src/core/search/visible-keyword-prefix.ts), and its count stops at the cap. The pages must be exactly the pages
 * an exhaustive read gives: same rows, same order, same cursor, same total below the cap.
 *
 * The engine here is a fake that answers searchKeywordPages over a synthetic population in the statement's order
 * (score desc, page_id asc, keyset `after`), and its readable form (keyword-rescore.ts) over a redacted text that
 * carries its own lower score. The visible filter drops hidden-only rows and redacts others.
 */
import { afterEach, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SearchOpts, SearchResult } from '../src/core/types.ts';
import { __setVisibleKeywordCountCapForTests, readKeywordPage, visibleKeywordRows, type SearchPaging } from '../src/core/search/keyword-paging.ts';

type Row = SearchResult & { hidden?: boolean; readableScore?: number };

/** A seeded generator, so a failing population can be replayed. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0x100000000; };
}

function population(n: number, seed: number, opts: { hiddenShare?: number; redactShare?: number; rise?: boolean } = {}): Row[] {
  const r = rng(seed);
  const rows: Row[] = [];
  for (let i = 1; i <= n; i++) {
    // Few distinct scores, so ties at a batch bound are common.
    const score = Math.round(r() * 12) / 4;
    const roll = r();
    const hidden = roll < (opts.hiddenShare ?? 0.2);
    const redacted = !hidden && roll < (opts.hiddenShare ?? 0.2) + (opts.redactShare ?? 0.3);
    const readableScore = redacted ? (opts.rise && r() < 0.05 ? score + 1 : Math.round(r() * score * 4) / 4) : undefined;
    rows.push({ page_id: i, chunk_id: i, slug: `notes/p${i}`, title: `p${i}`, chunk_text: `text ${i}`, score, hidden, readableScore } as unknown as Row);
  }
  return rows.sort((a, b) => b.score - a.score || a.page_id - b.page_id);
}

/** The fake engine, counting the raw rows the page and count reads fetched (the readable rescore is not a population read). */
function fakeEngine(rows: Row[]) {
  const stats = { rawRows: 0, rawCalls: 0 };
  const engine = {
    kind: 'pglite',
    async searchKeywordPages(_q: string, _o: SearchOpts, page: { limit: number; offset?: number; after?: { score: number; page_id: number }; readable?: { chunkIds: number[]; texts: string[] } }) {
      if (page.readable) {
        return page.readable.chunkIds.map((id, i) => ({ chunk_id: id, page_id: id, score: Number(page.readable!.texts[i]!.split(':')[1]) }));
      }
      const after = page.after;
      const from = after ? rows.filter(row => row.score < after.score || (row.score === after.score && row.page_id > after.page_id)) : rows.slice(page.offset ?? 0);
      const out = from.slice(0, page.limit).map(row => ({ ...row }));
      stats.rawRows += out.length; stats.rawCalls++;
      return out;
    },
    async countKeywordPages() { return rows.length; },
  } as unknown as BrainEngine;
  return { engine, stats };
}

/** Hidden-only rows dropped; a redacted row's text carries its readable score for the fake readable statement. */
const visible = async (batch: SearchResult[]) => (batch as Row[]).filter(row => !row.hidden)
  .map(row => row.readableScore === undefined ? row : { ...row, chunk_text: `redacted:${row.readableScore}` });

const paging = (offset: number, cursor: SearchPaging['cursor'] = null): SearchPaging => ({ match: 'keyword', offset, cursor });
const key = (rows: SearchResult[]) => rows.map(row => `${row.page_id}@${row.score}`);

afterEach(() => __setVisibleKeywordCountCapForTests());

test('every page, by offset and by cursor, is the exhaustive read\'s window, with the same total', async () => {
  for (const [n, seed, limit] of [[0, 1, 3], [5, 2, 2], [70, 3, 1], [300, 4, 7], [700, 5, 25], [900, 6, 1]] as const) {
    const rows = population(n, seed);
    const { engine } = fakeEngine(rows);
    const all = await visibleKeywordRows(engine, 'w', {}, visible);
    // By offset.
    for (const offset of [0, 1, limit, Math.floor(all.length / 2), Math.max(0, all.length - 1), all.length]) {
      const page = await readKeywordPage(engine, { query: 'w' }, {}, paging(offset), limit, null, visible);
      expect(key(page.rows), `n=${n} offset=${offset}`).toEqual(key(all.slice(offset, offset + limit)));
      expect(page.meta.total, `n=${n} offset=${offset}`).toBe(all.length);
      expect(page.meta.truncated).toBe(all.length > offset + limit);
    }
    // By cursor, to the end.
    const walked: SearchResult[] = [];
    let cursor: SearchPaging['cursor'] = null;
    for (let guard = 0; guard <= all.length + 1; guard++) {
      const page = await readKeywordPage(engine, { query: 'w' }, {}, paging(0, cursor), limit, null, visible);
      walked.push(...page.rows);
      if (!page.meta.truncated) break;
      const last = page.rows.at(-1)!;
      cursor = { score: last.score, page_id: last.page_id, shown: walked.length } as SearchPaging['cursor'];
    }
    expect(key(walked), `n=${n} cursor walk`).toEqual(key(all));
  }
});

test('page one of a small limit reads a batch, not the population', async () => {
  const rows = population(2_000, 7);
  const { engine, stats } = fakeEngine(rows);
  // The count stops past its cap: without a lower cap it would read all 2,000 rows to count them.
  __setVisibleKeywordCountCapForTests(40);
  const page = await readKeywordPage(engine, { query: 'w' }, {}, paging(0), 1, null, visible);
  expect(page.rows.length).toBe(1);
  expect(page.meta.truncated).toBe(true);
  expect(page.meta.total).toBe(40);
  expect(page.meta.total_capped).toBe(true);
  // One first batch (32 rows) for the page and one count batch (256 rows) past the cap; the exhaustive read fetched 2,000.
  expect(stats.rawRows).toBeLessThanOrEqual(32 + 256);
  expect(stats.rawRows).toBeLessThan(rows.length / 4);
});

test('the count below the cap stays exact when the page read stops early', async () => {
  const rows = population(1_200, 8);
  const { engine, stats } = fakeEngine(rows);
  const all = await visibleKeywordRows(engine, 'w', {}, visible);
  const before = stats.rawRows;
  const page = await readKeywordPage(engine, { query: 'w' }, {}, paging(0), 2, null, visible);
  expect(page.meta.total).toBe(all.length);
  expect(page.meta.total_capped).toBeUndefined();
  // The count resumes where the page read stopped: one pass over the population in all, never two.
  expect(stats.rawRows - before).toBeLessThanOrEqual(rows.length + 32);
});

test('a readable score above its raw score falls back to the exhaustive read and still pages exactly', async () => {
  const rows = population(600, 9, { rise: true });
  expect(rows.some(row => row.readableScore !== undefined && row.readableScore > row.score)).toBe(true);
  const { engine } = fakeEngine(rows);
  const all = await visibleKeywordRows(engine, 'w', {}, visible);
  for (const offset of [0, 3, 50]) {
    const page = await readKeywordPage(engine, { query: 'w' }, {}, paging(offset), 5, null, visible);
    expect(key(page.rows), `offset=${offset}`).toEqual(key(all.slice(offset, offset + 5)));
    expect(page.meta.total).toBe(all.length);
  }
});
