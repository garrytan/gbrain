/**
 * The Rust engine's `backfillSearchVectors` member (src/core/rust-engine/store-members/link-temporal.ts) keeps the SQL
 * engines' keyset loop: it resumes after the saved `backfill.<checkpoint>.last_id`, walks id windows of `range` (50,000
 * by default), takes at most 5,000 rows per window, ticks each batch, saves the cursor after every batch, stops at the
 * highest id the first batch reported, and returns the rows covered. The store side (`searchVectorBackfillBatch`) is a
 * stub here that answers as the store does; the store itself is pinned in rust/crates/gbrain-store/tests/link_temporal.rs
 * and the engines are compared in test/engine-parity/search-vector-backfill.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { backfillSearchVectors as backfillMember } from '../src/core/rust-engine/store-members/link-temporal.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import type { RustEngine } from '../src/core/rust-engine.ts';

// The member reads a sealed snapshot through its engine only for batch pages; these stub batches carry none.
const NO_ENGINE = {} as RustEngine;
const backfillSearchVectors = (...args: Parameters<typeof backfillMember>) => backfillMember.call(NO_ENGINE, ...args);

const CAP = 5_000;

function stubBrain(ids: number[], saved?: string) {
  const config = new Map<string, string>(saved === undefined ? [] : [['backfill.t.last_id', saved]]);
  const batches: Array<{ target: string; cursor: number; end: number }> = [];
  const saves: string[] = [];
  const brain = {
    getConfig: async (key: string) => config.get(key) ?? null,
    setConfig: async (key: string, value: string) => { config.set(key, value); saves.push(value); },
    searchVectorBackfillBatch: async (target: string, cursor: number, end: number) => {
      batches.push({ target, cursor, end });
      // A loop that never ends (a window that does not move the cursor) fails here instead of hanging the run.
      if (batches.length > 1_000) throw new Error('the backfill loop did not end');
      const hi = ids.reduce((m, id) => Math.max(m, id), 0);
      const inside = ids.filter(id => id > cursor && id <= end).sort((a, b) => a - b).slice(0, CAP);
      return { hi, n: inside.length, last: inside.length ? inside[inside.length - 1]! : 0 };
    },
  };
  return { brain: brain as unknown as StoreBrain, config, batches, saves };
}

async function run(ids: number[], opts: { saved?: string; range?: number; lang?: string } = {}) {
  const s = stubBrain(ids, opts.saved);
  const ticks: number[] = [];
  const rows = await backfillSearchVectors(s.brain, 'pages', {
    lang: opts.lang ?? 'english', checkpoint: 't', ...(opts.range !== undefined ? { range: opts.range } : {}), tick: n => ticks.push(n),
  });
  return { rows, ticks, ...s };
}

describe('backfillSearchVectors on the Rust engine', () => {
  test('covers more rows than one batch holds, ticking and saving the cursor after each batch', async () => {
    const ids = Array.from({ length: 12_001 }, (_, i) => i + 1);
    const r = await run(ids);
    expect(r.rows).toBe(12_001);
    expect(r.ticks).toEqual([5_000, 5_000, 2_001]);
    // A full batch continues from its last id; a short one jumps to the window end.
    expect(r.batches.map(b => [b.cursor, b.end])).toEqual([[0, 50_000], [5_000, 55_000], [10_000, 60_000]]);
    expect(r.saves).toEqual(['5000', '10000', '60000']);
    expect(r.config.get('backfill.t.last_id')).toBe('60000');
  });

  test('walks sparse ids window by window and ticks only the windows that held rows', async () => {
    const r = await run([10, 60_000, 130_000], { range: 50_000 });
    expect(r.rows).toBe(3);
    expect(r.ticks).toEqual([1, 1, 1]);
    expect(r.batches.map(b => b.cursor)).toEqual([0, 50_000, 100_000]);
    expect(r.config.get('backfill.t.last_id')).toBe('150000');
  });

  test('a small range bounds each window', async () => {
    const r = await run([1, 2, 3, 4, 5], { range: 2 });
    expect(r.rows).toBe(5);
    expect(r.batches.map(b => b.end - b.cursor)).toEqual([2, 2, 2]);
    expect(r.config.get('backfill.t.last_id')).toBe('6');
  });

  test('starts after a saved cursor and covers only the later rows', async () => {
    const r = await run([1, 2, 3, 4, 5], { saved: '3' });
    expect(r.rows).toBe(2);
    expect(r.ticks).toEqual([2]);
    expect(r.batches[0]!.cursor).toBe(3);
  });

  test('a saved cursor that is not a positive number starts from the first row', async () => {
    for (const saved of ['abc', '-4', '0', '']) {
      const r = await run([1, 2, 3], { saved });
      expect({ saved, rows: r.rows, first: r.batches[0]!.cursor }).toEqual({ saved, rows: 3, first: 0 });
    }
  });

  test('an empty table covers nothing, ticks nothing and still saves its cursor once', async () => {
    const r = await run([]);
    expect(r.rows).toBe(0);
    expect(r.ticks).toEqual([]);
    expect(r.saves).toEqual(['50000']);
  });

  test('a range that is not a positive whole number refuses invalid_argument before reading anything', async () => {
    // Range 0 would never move the cursor, so the loop would never end; a fraction or a non-number would name no id window.
    for (const range of [0, -1, -50_000, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      const s = stubBrain([1, 2, 3]);
      const error = await backfillSearchVectors(s.brain, 'pages', { lang: 'english', checkpoint: 't', range }).then(() => null, (e: { code?: string }) => e);
      expect({ range, code: error?.code, batches: s.batches.length, saves: s.saves.length }).toEqual({ range, code: 'invalid_argument', batches: 0, saves: 0 });
    }
  });

  test('a language the store does not index refuses before reading anything', async () => {
    const s = stubBrain([1]);
    await expect(backfillSearchVectors(s.brain, 'pages', { lang: 'german', checkpoint: 't' })).rejects.toThrow();
    expect(s.batches).toEqual([]);
  });
});
