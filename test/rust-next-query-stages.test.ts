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
  const now = new Date('2026-12-22T00:00:00Z');
  expect(offsetsOf('UTC', now)).toEqual([]);
  for (const timeZone of ['America/Los_Angeles', 'Europe/Lisbon', 'Asia/Kolkata', 'Australia/Lord_Howe', 'Pacific/Apia']) {
    const offsets = offsetsOf(timeZone, now);
    const local = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' });
    for (let at = Date.UTC(1975, 0, 1); at < now.getTime(); at += 86_400_000 * 11 + 3_660_000) {
      const minutes = offsets.findLast(([from]) => from * 1000 <= at)![1];
      expect(new Date(at + minutes * 60_000).toISOString().slice(0, 16).replace('T', ' ')).toBe(local.format(at));
    }
  }
});

test('a reranker is off until a model is named, and a wrong name is refused', () => {
  expect(rerankOf({ engine: 'rust-next' } as never, {})).toBeUndefined();
  expect(rerankOf({ search_rerank: 'none' } as never, {})).toBeUndefined();
  const config = { search_rerank: 'llama-server-reranker:tiny', provider_base_urls: { 'llama-server-reranker': 'http://127.0.0.1:9000/v1/' } };
  expect(rerankOf(config as never, {})).toMatchObject({ url: 'http://127.0.0.1:9000/v1/rerank', name: 'tiny' });
  expect(rerankOf(config as never, { LLAMA_SERVER_RERANKER_BASE_URL: 'http://192.0.2.1:8081/v1' })).toMatchObject({ url: 'http://192.0.2.1:8081/v1/rerank' });
  for (const name of ['tiny', 'llama-server-reranker:', 'voyage:rerank-2.5']) expect(() => rerankOf({ search_rerank: name } as never, {})).toThrow('search_rerank must be');
});
