import { expect, test } from 'bun:test';
import type { GBrainConfig } from '../src/core/config.ts';
import { offsetsOf, rerankOf, stagesOf } from '../src/cli/rust-next/query.ts';

const config = (more: object = {}) => ({ engine: 'rust-next', ...more }) as unknown as GBrainConfig;

test('other names are searched unless that is turned off, and any other stage is an error', () => {
  expect(stagesOf(config(), {})).toBeUndefined();
  expect(stagesOf(config({ search_stages: 'none' }), {})).toEqual([]);
  expect(stagesOf(config({ search_stages: ['none'] }), { GBRAIN_SEARCH_STAGES: 'names' })).toEqual(['names']);
  for (const wrong of ['name', 'links', 'none,names']) expect(() => stagesOf(config(), { GBRAIN_SEARCH_STAGES: wrong })).toThrow('search_stages');
});

test('the offsets give the same local day as the time zone itself', () => {
  expect(offsetsOf('UTC')).toEqual([]);
  for (const timeZone of ['America/Los_Angeles', 'Europe/Lisbon', 'Asia/Kolkata', 'Australia/Lord_Howe', 'Pacific/Apia']) {
    const offsets = offsetsOf(timeZone);
    const local = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' });
    for (let at = Date.UTC(1975, 0, 1); at < Date.UTC(2099, 0, 1); at += 86_400_000 * 11 + 3_660_000) {
      const minutes = offsets.findLast(([from]) => from * 1000 <= at)![1];
      expect(new Date(at + minutes * 60_000).toISOString().slice(0, 16).replace('T', ' ')).toBe(local.format(at));
    }
  }
});

test('the reranker follows the search settings, as on the other engines', () => {
  const settings = (search: object, more: object = {}) => config({ search, ...more });
  expect(rerankOf(config(), 10, {})).toEqual({ model: 'voyage:rerank-3-lite', topNIn: 25, timeoutMs: 5000 });
  expect(rerankOf(config(), 40, {})?.topNIn).toBe(40);
  expect(rerankOf(config(), 100, {})?.topNIn).toBe(50);
  expect(rerankOf(settings({ mode: 'tokenmax' }), 10, {})?.topNIn).toBe(50);
  expect(rerankOf(settings({ mode: 'conservative' }), 10, {})).toBeUndefined();
  expect(rerankOf(settings({ mode: 'conservative', reranker: { enabled: true } }), 10, {})?.model).toBe('voyage:rerank-3-lite');
  for (const off of [false, 'false', 'off', '0']) expect(rerankOf(settings({ reranker: { enabled: off } }), 10, {})).toBeUndefined();
  expect(rerankOf(settings({ reranker: { model: 'voyage:rerank-2.5', top_n_in: 7, timeout_ms: 900 } }), 40, {})).toEqual({ model: 'voyage:rerank-2.5', topNIn: 7, timeoutMs: 900 });
  for (const wrong of [{ enabled: 'of' }, { enabled: '' }, { model: 'voyage:' }, { model: 'rerank-2.5' }, { model: 'openai:gpt-5' }, { top_n_in: 0 }, { top_n_in: '7x' }, { timeout_ms: -1 }]) {
    expect(() => rerankOf(settings({ reranker: wrong }), 10, {})).toThrow('search.reranker.');
  }
  expect(() => rerankOf(settings({ mode: 'max' }), 10, {})).toThrow('search.mode');
});

test('search_rerank stands above the settings', () => {
  const off = config({ search: { reranker: { enabled: false } }, search_rerank: 'llama-server-reranker:tiny' });
  // A model on the user's own machine gets the time that Postgres gives it.
  expect(rerankOf(off, 10, {})).toEqual({ model: 'llama-server-reranker:tiny', topNIn: 25, timeoutMs: 30_000 });
  expect(rerankOf(off, 10, { GBRAIN_SEARCH_RERANK: 'none' })).toBeUndefined();
  for (const name of ['tiny', 'llama-server-reranker:', 'openai:gpt-5', 7]) expect(() => rerankOf(config({ search_rerank: name }), 10, {})).toThrow('search_rerank must be');
});
