import { afterEach, expect, test } from 'bun:test';
import type { GBrainConfig } from '../src/core/config.ts';
import { offsetsOf, rerankOf, stagesOf } from '../src/core/rust-next/query.ts';

const config = (more: object = {}) => ({ engine: 'rust-next', ...more }) as unknown as GBrainConfig;
const before = process.env.GBRAIN_SEARCH_STAGES;
afterEach(() => { if (before === undefined) delete process.env.GBRAIN_SEARCH_STAGES; else process.env.GBRAIN_SEARCH_STAGES = before; });

test('all stages run unless some are listed, and a wrong name is an error', () => {
  delete process.env.GBRAIN_SEARCH_STAGES;
  expect(stagesOf(config())).toBeUndefined();
  expect(stagesOf(config({ search_stages: ['links', 'time'] }))).toEqual(['links', 'time']);
  process.env.GBRAIN_SEARCH_STAGES = 'names, beliefs';
  expect(stagesOf(config({ search_stages: ['links'] }))).toEqual(['names', 'beliefs']);
  process.env.GBRAIN_SEARCH_STAGES = 'none';
  expect(stagesOf(config())).toEqual([]);
  for (const wrong of ['link', 'none,links', 'links;time']) {
    process.env.GBRAIN_SEARCH_STAGES = wrong;
    expect(() => stagesOf(config())).toThrow('search_stages');
  }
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

test('a reranker is off until a model on this machine is named, and a wrong name is refused', () => {
  const given = process.env.GBRAIN_SEARCH_RERANK;
  delete process.env.GBRAIN_SEARCH_RERANK;
  try {
    expect(rerankOf({ engine: 'rust-next' } as never)).toBeUndefined();
    expect(rerankOf({ search_rerank: 'none' } as never)).toBeUndefined();
    const config = { search_rerank: 'llama-server-reranker:tiny', provider_base_urls: { 'llama-server-reranker': 'http://127.0.0.1:9000/v1/' } };
    expect(rerankOf(config as never)).toMatchObject({ url: 'http://127.0.0.1:9000/v1/rerank', name: 'tiny' });
    for (const name of ['tiny', 'llama-server-reranker:', 'voyage:rerank-2.5']) expect(() => rerankOf({ search_rerank: name } as never)).toThrow('search_rerank must be');
  } finally {
    if (given !== undefined) process.env.GBRAIN_SEARCH_RERANK = given;
  }
});
