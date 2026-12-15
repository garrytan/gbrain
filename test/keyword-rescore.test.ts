/**
 * rescoreReadable (search/keyword-rescore.ts): a row whose text the caller sees changed is shown only with the score
 * read again over that text.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: every requested row takes its finite replacement score; a requested row with no finite replacement
 *    (the chunk is gone, or the engine answered NaN or Infinity) is dropped, never shown with the score its hidden
 *    text earned. Rows not requested keep their score and order. One effective query (`opts.rankQuery`, else the
 *    given rank query) decides both the CJK rule and the replacement read.
 *  - Regression: a requested row without a finite replacement kept its old score, and the CJK rule read the given
 *    rank query while the replacement read used `opts.rankQuery`.
 *  - Why existing coverage misses it: the parity cases in test/engine-parity/remote-keyword-visible.test.ts call
 *    searchKeywordPages directly and never reach this helper's fallback.
 *  - Seam: an engine double that answers searchKeywordPages with a scripted batch and records each call.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SearchOpts, SearchResult } from '../src/core/types.ts';
import { rescoreReadable } from '../src/core/search/keyword-rescore.ts';

type Call = { query: string; chunkIds: number[]; texts: string[]; handles?: boolean };

function engineAnswering(scores: Record<number, number>): { engine: BrainEngine; calls: Call[] } {
  const calls: Call[] = [];
  const engine = {
    async searchKeywordPages(query: string, _opts: SearchOpts | undefined, window: { readable?: { chunkIds: number[]; texts: string[]; handles?: boolean } }) {
      calls.push({ query, chunkIds: window.readable!.chunkIds, texts: window.readable!.texts, handles: window.readable!.handles });
      return window.readable!.chunkIds.filter(id => id in scores).map(id => ({ chunk_id: id, score: scores[id] }) as SearchResult);
    },
  } as unknown as BrainEngine;
  return { engine, calls };
}

const row = (id: number, score: number, text: string) => ({ page_id: id, chunk_id: id, slug: `notes/r${id}`, score, chunk_text: text }) as SearchResult;
const BEFORE = [row(1, 0.9, 'alpha hidden'), row(2, 0.8, 'alpha hidden'), row(3, 0.7, 'alpha'), row(4, 0.6, 'alpha hidden')];
const SHOWN = [row(1, 0.9, 'alpha'), row(2, 0.8, 'alpha'), row(3, 0.7, 'alpha'), row(4, 0.6, 'alpha')];
const ids = (rows: SearchResult[]) => rows.map(r => [r.chunk_id, r.score]);

describe('rescoreReadable', () => {
  test('a full replacement batch rescores the changed rows and keeps the unchanged one', async () => {
    const { engine, calls } = engineAnswering({ 1: 0.2, 2: 0.5, 4: 0.6 });
    const out = await rescoreReadable(engine, 'alpha', {}, BEFORE, SHOWN);
    expect(calls.map(c => c.chunkIds)).toEqual([[1, 2, 4]]);
    expect(ids(out)).toEqual([[3, 0.7], [4, 0.6], [2, 0.5], [1, 0.2]]);
  });

  test('a partial batch drops each requested row it does not score', async () => {
    const { engine } = engineAnswering({ 2: 0.5 });
    const out = await rescoreReadable(engine, 'alpha', {}, BEFORE, SHOWN);
    expect(ids(out)).toEqual([[3, 0.7], [2, 0.5]]);
  });

  test('an empty batch drops every requested row and keeps the unchanged one', async () => {
    const { engine } = engineAnswering({});
    expect(ids(await rescoreReadable(engine, 'alpha', {}, BEFORE, SHOWN))).toEqual([[3, 0.7]]);
  });

  test('a score that is not finite drops its row', async () => {
    const { engine } = engineAnswering({ 1: Number.NaN, 2: Number.POSITIVE_INFINITY, 4: 0.6 });
    expect(ids(await rescoreReadable(engine, 'alpha', {}, BEFORE, SHOWN))).toEqual([[3, 0.7], [4, 0.6]]);
  });

  test('when no score moves and none is dropped, the order is kept as given', async () => {
    const { engine } = engineAnswering({ 1: 0.9, 2: 0.8, 4: 0.6 });
    const out = await rescoreReadable(engine, 'alpha', {}, BEFORE, SHOWN);
    expect(out).toEqual(SHOWN);
  });

  test('ties after rescoring keep the given order', async () => {
    const { engine } = engineAnswering({ 1: 0.5, 2: 0.5, 4: 0.5 });
    expect(ids(await rescoreReadable(engine, 'alpha', {}, BEFORE, SHOWN))).toEqual([[3, 0.7], [1, 0.5], [2, 0.5], [4, 0.5]]);
  });

  test('`all` requests every row, and an unscored one is dropped', async () => {
    const { engine, calls } = engineAnswering({ 1: 0.9, 2: 0.8, 4: 0.6 });
    const out = await rescoreReadable(engine, 'alpha', {}, BEFORE, SHOWN, true);
    expect(calls.map(c => c.chunkIds)).toEqual([[1, 2, 3, 4]]);
    expect(ids(out)).toEqual([[1, 0.9], [2, 0.8], [4, 0.6]]);
  });

  test('`handles` asks for the handle score of the pages statement, and is not sent otherwise', async () => {
    const { engine, calls } = engineAnswering({ 1: 1, 2: 0.5, 4: 0.6 });
    await rescoreReadable(engine, 'alpha', {}, BEFORE, SHOWN, false, true);
    await rescoreReadable(engine, 'alpha', {}, BEFORE, SHOWN);
    expect(calls.map(c => c.handles)).toEqual([true, undefined]);
  });

  test('opts.rankQuery wins for the replacement read', async () => {
    const { engine, calls } = engineAnswering({ 1: 0.2, 2: 0.5, 4: 0.6 });
    await rescoreReadable(engine, 'alpha', { rankQuery: 'alpha beta' }, BEFORE, SHOWN);
    expect(calls.map(c => c.query)).toEqual(['alpha beta']);
  });

  test('opts.rankQuery also decides the CJK rule: a CJK rank query fails closed on changed rows', async () => {
    const { engine, calls } = engineAnswering({ 1: 0.2, 2: 0.5, 4: 0.6 });
    const out = await rescoreReadable(engine, 'alpha', { rankQuery: '東京' }, BEFORE, SHOWN);
    expect(calls).toEqual([]);
    expect(ids(out)).toEqual([[3, 0.7]]);
  });

  test('a plain rank query in opts lifts the CJK rule of the given query', async () => {
    const { engine, calls } = engineAnswering({ 1: 0.2, 2: 0.5, 4: 0.6 });
    const out = await rescoreReadable(engine, '東京', { rankQuery: 'alpha' }, BEFORE, SHOWN);
    expect(calls.map(c => c.query)).toEqual(['alpha']);
    expect(ids(out)).toEqual([[3, 0.7], [4, 0.6], [2, 0.5], [1, 0.2]]);
  });

  test('a row with no text or no chunk id is never requested and keeps its score', async () => {
    const { engine, calls } = engineAnswering({});
    const bare = { page_id: 9, slug: 'notes/r9', score: 0.4 } as SearchResult;
    const out = await rescoreReadable(engine, 'alpha', {}, [], [bare]);
    expect(calls).toEqual([]);
    expect(out).toEqual([bare]);
  });
});
