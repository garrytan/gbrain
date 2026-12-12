/**
 * `search match: "keyword"` for a caller whose rows pass a visibility filter reads the keyword matches in batches and
 * keeps the visible ones. The read stops after KEYWORD_COUNT_CAP raw rows (a work bound), but a stop is not the end of the
 * matches: a page that holds fewer visible rows than asked for at the bound must say there is more and carry a cursor that
 * continues after the last row read, never "No more keyword matches". Driven over a synthetic ranked engine, so the bound
 * is reached without ten thousand pages.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SearchResult } from '../src/core/types.ts';
import { KEYWORD_COUNT_CAP } from '../src/core/search/keyword-count-text.ts';
import { parseSearchPaging, readKeywordPage, searchCountLine, type KeywordPage } from '../src/core/search/keyword-paging.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

const QUERY = 'marigold ledger';
const ctx = { remote: false } as unknown as OperationContext;

/** `total` ranked keyword matches: page ids 1..total in rank order (score falls with the rank). */
function rankedEngine(total: number, calls: number[] = [], lengths: number[] = []): BrainEngine {
  return {
    searchKeywordPages: async (_q: string, _o: unknown, page: { limit: number; offset?: number; after?: { score: number; page_id: number } }) => {
      const start = page.after ? page.after.page_id : page.offset ?? 0;
      calls.push(start);
      const rows: SearchResult[] = [];
      for (let id = start + 1; id <= Math.min(total, start + page.limit); id++) rows.push({ page_id: id, score: total - id + 1, slug: `notes/p${id}`, chunk_text: '' } as unknown as SearchResult);
      lengths.push(rows.length);
      return rows;
    },
  } as unknown as BrainEngine;
}

const visibleOn = (ids: Set<number>) => async (rows: SearchResult[]) => rows.filter(r => ids.has(r.page_id));
const ids = (page: KeywordPage) => page.rows.map(r => r.page_id);

async function pageThrough(engine: BrainEngine, visible: (rows: SearchResult[]) => Promise<SearchResult[]>, limit: number): Promise<KeywordPage[]> {
  const pages: KeywordPage[] = [];
  let p: Record<string, unknown> = { query: QUERY, match: 'keyword', limit };
  for (let i = 0; i < 6; i++) {
    const paging = parseSearchPaging(ctx, p);
    const page = await readKeywordPage(engine, p, {}, paging, limit, null, visible);
    pages.push(page);
    if (!page.meta.next) return pages;
    p = page.meta.next as Record<string, unknown>;
  }
  throw new Error('paging did not end');
}

describe('keyword paging read bound', () => {
  test('nine visible rows inside the bound and a tenth past it: the first page says there is more, the next page returns it', async () => {
    const early = Array.from({ length: 9 }, (_, i) => 1 + i * 1000);
    const late = KEYWORD_COUNT_CAP + 5;
    const pages = await pageThrough(rankedEngine(KEYWORD_COUNT_CAP + 100), visibleOn(new Set([...early, late])), 9);
    expect(ids(pages[0]!)).toEqual(early);
    expect(pages[0]!.meta.truncated).toBe(true);
    expect(pages[0]!.meta.next).toBeDefined();
    expect(pages.flatMap(ids)).toEqual([...early, late]);
    const last = pages[pages.length - 1]!;
    expect(last.meta.truncated).toBe(false);
    expect(last.meta.next).toBeUndefined();
  });

  test('no visible row inside the bound: the page is empty but not the end, and its cursor reaches the visible row beyond it', async () => {
    const late = KEYWORD_COUNT_CAP + 7;
    const pages = await pageThrough(rankedEngine(KEYWORD_COUNT_CAP + 100), visibleOn(new Set([late])), 5);
    expect(ids(pages[0]!)).toEqual([]);
    expect(pages[0]!.meta.truncated).toBe(true);
    expect(pages[0]!.meta.next).toBeDefined();
    expect(searchCountLine(pages[0]!.rows, { match: 'keyword', ...pages[0]!.meta })).not.toContain('No more keyword matches');
    expect(pages.flatMap(ids)).toEqual([late]);
  });

  test('an offset that the bound ends inside is not read as the end either', async () => {
    const late = KEYWORD_COUNT_CAP + 3;
    const engine = rankedEngine(KEYWORD_COUNT_CAP + 100);
    const p = { query: QUERY, match: 'keyword', limit: 5 };
    const page = await readKeywordPage(engine, { ...p, offset: 2 }, {}, { match: 'keyword', offset: 2, cursor: null }, 5, null, visibleOn(new Set([1, late])));
    expect(page.meta.truncated).toBe(true);
    expect(page.meta.next).toBeDefined();
  });

  test('an offset the bound ends inside keeps its unconsumed skip in the cursor: following next never returns a row the offset skips', async () => {
    const late = KEYWORD_COUNT_CAP + 3;
    const engine = rankedEngine(KEYWORD_COUNT_CAP + 100);
    const visible = visibleOn(new Set([1, late]));
    // The complete visible list is [1, late]; offset 2 skips both, so the whole enumeration is empty.
    let p: Record<string, unknown> = { query: QUERY, match: 'keyword', limit: 5, offset: 2 };
    const pages: KeywordPage[] = [];
    for (let i = 0; i < 6; i++) {
      const page = await readKeywordPage(engine, p, {}, parseSearchPaging(ctx, p), 5, null, visible);
      pages.push(page);
      if (!page.meta.next) break;
      p = page.meta.next as Record<string, unknown>;
    }
    expect(pages.flatMap(ids)).toEqual([]);
    expect(pages[pages.length - 1]!.meta.next).toBeUndefined();
  });

  test('an offset of one over two visible rows split by the bound returns the second row once, numbered as the second', async () => {
    const late = KEYWORD_COUNT_CAP + 3;
    const engine = rankedEngine(KEYWORD_COUNT_CAP + 100);
    const visible = visibleOn(new Set([1, late]));
    let p: Record<string, unknown> = { query: QUERY, match: 'keyword', limit: 5, offset: 1 };
    const pages: KeywordPage[] = [];
    for (let i = 0; i < 6; i++) {
      const page = await readKeywordPage(engine, p, {}, parseSearchPaging(ctx, p), 5, null, visible);
      pages.push(page);
      if (!page.meta.next) break;
      p = page.meta.next as Record<string, unknown>;
    }
    expect(pages.flatMap(ids)).toEqual([late]);
    const hit = pages.find(page => page.rows.length > 0)!;
    expect(hit.meta.shown_from).toBe(2);
    expect(hit.meta.shown_to).toBe(2);
  });

  test('controls: matches that end inside the bound end the listing; a full page under the bound still pages by its own last row', async () => {
    const some = new Set([2, 4, 6, 8, 10, 12]);
    const done = await pageThrough(rankedEngine(40), visibleOn(some), 4);
    expect(done.map(ids)).toEqual([[2, 4, 6, 8], [10, 12]]);
    expect(done.map(p => p.meta.truncated)).toEqual([true, false]);
    expect(done[1]!.meta.next).toBeUndefined();
    const exact = await pageThrough(rankedEngine(40), visibleOn(some), 6);
    expect(exact).toHaveLength(1);
    expect(exact[0]!.meta.truncated).toBe(false);
  });

  test('the read stops at the bound: it does not read the whole match set to look for a visible row', async () => {
    const calls: number[] = [];
    await readKeywordPage(rankedEngine(KEYWORD_COUNT_CAP * 3, calls), { query: QUERY, match: 'keyword' }, {}, { match: 'keyword', offset: 0, cursor: null }, 5, null, visibleOn(new Set()));
    expect(Math.max(...calls)).toBeLessThan(KEYWORD_COUNT_CAP + 6);
  });

  test('the bound counts raw rows read, not batch starts: a deep offset reads at most KEYWORD_COUNT_CAP rows before it stops', async () => {
    const lengths: number[] = [];
    const offset = KEYWORD_COUNT_CAP - 7;
    const page = await readKeywordPage(rankedEngine(KEYWORD_COUNT_CAP * 3, [], lengths), { query: QUERY, match: 'keyword', limit: 5, offset },
      {}, { match: 'keyword', offset, cursor: null }, 5, null, visibleOn(new Set()));
    expect(lengths.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(KEYWORD_COUNT_CAP);
    // The stop is a bound, not the end: the page still says there is more.
    expect(page.meta.next).toBeDefined();
  });
});
