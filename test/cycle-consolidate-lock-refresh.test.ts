/**
 * consolidate calls its yield hook once per entity bucket. The hook refreshes
 * the cycle lock row, so without a time gate a phase with N buckets sends N
 * UPDATEs of one row, and while any other write transaction is open each one
 * walks every dead version the previous ones left. The hook refreshes on a
 * clock instead: the TTL is 5 minutes.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildYieldDuringPhase, runCycle } from '../src/core/cycle.ts';

setDefaultTimeout(120_000);
let engine: PGLiteEngine;
const BUCKETS = 40;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (let b = 0; b < BUCKETS; b++) {
    const slug = `people/person-${b}-example`;
    await engine.putPage(slug, { type: 'person', title: `Person ${b}`, compiled_truth: 'A person.', timeline: '' } as never);
    for (let f = 0; f < 3; f++) {
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, valid_from, confidence)
         VALUES ('default', $1, $2, 'fact', 'test', '2025-01-01', 0.9)`,
        [slug, `claim ${f} about subject ${b}, unlike the others ${'xyz'[f]}${f}`],
      );
    }
  }
});
afterAll(async () => { await engine.disconnect(); });

describe('cycle lock refresh from a per-item yield hook', () => {
  test(`consolidate over ${BUCKETS} buckets does not send one lock UPDATE per bucket`, async () => {
    let refreshes = 0;
    let hooks = 0;
    const real = engine.refreshCycleLock.bind(engine);
    engine.refreshCycleLock = (async (...args: Parameters<typeof real>) => { refreshes++; return real(...args); }) as typeof real;
    try {
      const report = await runCycle(engine, { brainDir: null, phases: ['consolidate'], yieldDuringPhase: async () => { hooks++; } } as never);
      expect(report.phases.find(p => p.phase === 'consolidate')!.status).not.toBe('fail');
    } finally {
      engine.refreshCycleLock = real;
    }
    expect(hooks).toBeGreaterThanOrEqual(BUCKETS);
    expect(refreshes).toBeLessThan(5);
  });

  test('a gated hook refreshes again once the interval has passed, and calls the outer hook every time', async () => {
    let refreshes = 0, outer = 0, now = 1_000_000;
    const lock = { refresh: async () => { refreshes++; return true; }, release: async () => {} };
    const hook = buildYieldDuringPhase(lock, async () => { outer++; }, undefined, { minRefreshIntervalMs: 10_000, now: () => now })!;
    for (let i = 0; i < 100; i++) { await hook(); now += 50; }
    expect(refreshes).toBe(1);
    now += 10_000;
    await hook();
    expect(refreshes).toBe(2);
    expect(outer).toBe(101);
  });

  test('a refresh that threw is retried on the next call, and a steal is still reported', async () => {
    let calls = 0, stolen = 0;
    const lock = {
      refresh: async () => { calls++; if (calls === 1) throw new Error('blip'); return false; },
      release: async () => {},
    };
    const hook = buildYieldDuringPhase(lock, undefined, () => { stolen++; }, { minRefreshIntervalMs: 10_000, now: () => 1_000_000 })!;
    await hook();
    await hook();
    expect(calls).toBe(2);
    expect(stolen).toBe(1);
  });
});
