import { describe, expect, test } from 'bun:test';
import { createVectorCascadeState, INDEX_WALK_ATTEMPT_BUDGET_MS, INDEX_WALK_ESCALATIONS, indexWalkMaxScanTuples, POOL_MAX_SCAN_TUPLES, readVectorPool, searchIndexWalk, searchVectorPool, VectorFallbackAdmission, type VectorPoolAttempt, type VectorPoolBatch } from '../../src/core/search/vector-pool.ts';
import { supportsHnswIterativeScan } from '../../src/core/vector-index.ts';
import type { SearchOpts } from '../../src/core/types.ts';

type PoolMeta = Parameters<NonNullable<SearchOpts['onVectorPoolMeta']>>[0];

describe('bounded vector candidate safety', () => {
  test('extension capability comes from the installed version, including older releases', () => {
    for (const version of [undefined, '', 'invalid', '0.7.4', '0.6.2']) expect(supportsHnswIterativeScan(version)).toBe(false);
    for (const version of ['0.8.0', '0.8.1', '0.10.0', '1.0.0']) expect(supportsHnswIterativeScan(version)).toBe(true);
  });

  test('empty OFFSET pages preserve the candidate count without exposing a sentinel result', () => {
    expect(readVectorPool([{ page_id: null, candidate_pool: 375 }])).toEqual({ rows: [], candidatePool: 375 });
    expect(readVectorPool([{ page_id: 2, candidate_pool: 8 }])).toEqual({ rows: [{ page_id: 2, candidate_pool: 8 }], candidatePool: 8 });
  });

  test('a filtered short ANN pool is not mistaken for corpus exhaustion', async () => {
    const attempts: VectorPoolAttempt[] = [];
    const events: PoolMeta[] = [];
    const rows = await searchVectorPool(75, 375, true, true, 'pglite', async attempt => {
      attempts.push(attempt);
      return { rows: Array.from({ length: attempts.length === 1 ? 8 : 75 }, (_, page_id) => ({ page_id })), candidatePool: attempts.length === 1 ? 8 : 375 };
    }, async () => true, meta => events.push(meta));
    expect(rows).toHaveLength(75);
    expect(attempts.map(a => a.innerLimit)).toEqual([375, 1500]);
    expect(attempts.every(a => !a.exact)).toBe(true);
    expect(events).toEqual([]);
  });

  test('a zero-row ANN pool remains visibly incomplete when eligible rows exist', async () => {
    const events: PoolMeta[] = [];
    const attempts: VectorPoolAttempt[] = [];
    const rows = await searchVectorPool(10, 1100, true, true, 'pglite', async attempt => {
      attempts.push(attempt);
      return { rows: [], candidatePool: 0 };
    }, async () => true, meta => events.push(meta));
    expect(rows).toEqual([]);
    expect(attempts).toHaveLength(4);
    expect(attempts.every(a => a.maxScanTuples <= 20_000 && !a.exact)).toBe(true);
    expect(events).toEqual([{ underfilled: true, incomplete: true, reason: 'candidate_budget', escalations: 3, innerLimit: 20_000, candidatePool: 0, exactFallback: false }]);
  });

  test('proved empty and small corpora do not emit degraded metadata', async () => {
    for (const candidatePool of [0, 2]) {
      const events: PoolMeta[] = [];
      let calls = 0;
      await searchVectorPool(10, 100, true, true, 'pglite', async () => {
        calls++;
        return { rows: [], candidatePool };
      }, async () => false, meta => events.push(meta));
      expect(calls).toBe(1);
      expect(events).toEqual([]);
    }
  });

  test('older pgvector on PGLite reports capability limits without an exact fallback', async () => {
    const events: PoolMeta[] = [];
    const attempts: VectorPoolAttempt[] = [];
    await searchVectorPool(10, 100, false, true, 'pglite', async attempt => {
      attempts.push(attempt);
      return { rows: [], candidatePool: 0 };
    }, async () => true, meta => events.push(meta));
    expect(attempts).toHaveLength(1);
    expect(events[0].reason).toBe('iterative_scan_unavailable');
    expect(events[0].exactFallback).toBe(false);
  });

  test('Postgres allows one exact fallback with a remaining server budget', async () => {
    const events: PoolMeta[] = [];
    const attempts: VectorPoolAttempt[] = [];
    const result = await searchVectorPool(10, 100, false, true, 'postgres', async attempt => {
      attempts.push(attempt);
      return { rows: attempt.exact ? [{ page_id: 7 }] : [], candidatePool: attempt.exact ? 1 : 0, exhausted: attempt.exact };
    }, async () => true, meta => events.push(meta));
    expect(result).toEqual([{ page_id: 7 }]);
    expect(attempts.map(a => a.exact)).toEqual([false, true]);
    expect(attempts[1].remainingMs).toBeGreaterThan(0);
    expect(attempts[1].remainingMs).toBeLessThanOrEqual(attempts[0].remainingMs);
    expect(events).toEqual([]);
  });

  test('an exact fallback with a still-capped dense pool cannot claim completeness', async () => {
    const events: PoolMeta[] = [];
    const rows = await searchVectorPool(10, 100, false, true, 'postgres', async () => ({ rows: [{ page_id: 1 }], candidatePool: 100 }), async () => true, meta => events.push(meta));
    expect(rows).toEqual([{ page_id: 1 }]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reason: 'candidate_budget', incomplete: true, exactFallback: true, candidatePool: 100 });
  });

  test('server cancellation preserves prior rows and reports the deadline', async () => {
    const events: PoolMeta[] = [];
    await searchVectorPool(10, 100, false, true, 'postgres', async attempt => {
      if (attempt.exact) throw Object.assign(new Error('query canceled'), { code: '57014' });
      return { rows: [{ page_id: 4 }], candidatePool: 1 };
    }, async () => true, meta => events.push(meta));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reason: 'deadline', candidatePool: 1, incomplete: true, exactFallback: true });
  });
  test('#5824: a short raw window with stale rows asks hasMore about the fresh count, not the raw count', async () => {
    // 60 raw candidates came back (window cut short), 4 of them fresh. The
    // guarded witness sees 30 fresh eligible rows: more than the 4 seen, but
    // fewer than the 60 raw rows, so comparing against the raw count would
    // stop here with 4 rows and no metadata.
    const asked: number[] = [];
    const attempts: VectorPoolAttempt[] = [];
    const events: PoolMeta[] = [];
    const rows = await searchVectorPool(10, 100, true, true, 'pglite', async attempt => {
      attempts.push(attempt);
      const first = attempts.length === 1;
      return { rows: Array.from({ length: first ? 4 : 10 }, (_, page_id) => ({ page_id })), candidatePool: first ? 60 : 400, eligiblePool: first ? 4 : 30 };
    }, async pool => { asked.push(pool); return 30 > pool; }, meta => events.push(meta));
    expect(asked).toEqual([4]);
    expect(attempts.map(a => a.innerLimit)).toEqual([100, 400]);
    expect(rows).toHaveLength(10);
    expect(events).toEqual([]);
  });

  test('a 10% filter fills its first pooled window instead of accepting a short one (E5.4)', async () => {
    // A fake HNSW scan under a 10% filter: it visits at most maxScanTuples
    // tuples, so it finds a tenth of that many eligible chunks, and four of
    // them share a page. At 2,000 tuples the window comes back at 200 of 250
    // chunks, which already covers 50 pages, so the pool used to accept it.
    const attempts: VectorPoolAttempt[] = [];
    const rows = await searchVectorPool(50, 250, true, true, 'postgres', async attempt => {
      attempts.push(attempt);
      const eligible = Math.min(attempt.innerLimit, Math.floor(attempt.maxScanTuples * 0.1));
      return { rows: Array.from({ length: Math.min(50, Math.floor(eligible / 4)) }, (_, page_id) => ({ page_id })), candidatePool: eligible };
    }, async () => true, () => {});
    expect(rows).toHaveLength(50);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.maxScanTuples).toBe(POOL_MAX_SCAN_TUPLES);
    expect(attempts[0]!.maxScanTuples * 0.1).toBeGreaterThanOrEqual(attempts[0]!.innerLimit);
  });

  test('#14616: a short HNSW window can fill the page limit and still miss nearer pages', async () => {
    const ann = [1, 2, 3, 4, 5, 6].map(page_id => ({ page_id }));
    const nearest = [1, 7, 8, 9, 10, 11].map(page_id => ({ page_id }));
    const search = async (available: number, pool = 38, ordered = true) => {
      const attempts: boolean[] = [];
      const probes: number[] = [];
      const rows = await searchVectorPool(6, 100, true, true, 'postgres', async attempt => {
        attempts.push(attempt.exact);
        return attempt.exact
          ? { rows: nearest, candidatePool: available, exhausted: true }
          : { rows: ann, candidatePool: pool };
      }, async n => { probes.push(n); return available > n; }, undefined, ordered);
      return { rows, attempts, probes };
    };
    expect(await search(133)).toEqual({ rows: nearest, attempts: [false, true], probes: [38] });
    expect(await search(38)).toEqual({ rows: ann, attempts: [false], probes: [38] });
    expect(await search(133, 100)).toEqual({ rows: ann, attempts: [false], probes: [] });
    expect(await search(133, 38, false)).toEqual({ rows: ann, attempts: [false], probes: [] });
  });

  test('#14616: a filled page needs no extra probe after a walk timeout or under pressure', async () => {
    for (const flag of ['walkTimedOut', 'walkBypassed', 'walkOverran'] as const) {
      const cascade = createVectorCascadeState({});
      cascade[flag] = true;
      const page = [{ page_id: 1 }, { page_id: 2 }];
      const rows = await searchVectorPool(2, 100, true, true, 'postgres', async attempt => {
        expect(attempt.exact).toBe(false);
        return { rows: page, candidatePool: 38 };
      }, async () => { throw new Error('unexpected exhaustion probe'); }, undefined, true, cascade);
      expect(rows).toEqual(page);
    }
  });

  test('#14616: a filled pool stays usable when the extra check times out or is shed', async () => {
    for (const [stop, lastEvent] of [
      ['probe', 'pool_timeout'], ['exact', 'exact_timeout'], ['admission', 'exact_admission_shed'],
    ] as const) {
      const admission = new VectorFallbackAdmission({ maxExact: stop === 'admission' ? 0 : 1 });
      const events: string[] = [];
      const cascade = createVectorCascadeState({}, { admission, onEvent: e => events.push(e.kind) });
      const metas: PoolMeta[] = [];
      const page = [{ page_id: 1 }, { page_id: 2 }];
      const timeout = Object.assign(new Error('statement timeout'), { code: '57014' });
      const rows = await searchVectorPool(2, 100, true, true, 'postgres', async attempt => {
        if (attempt.exact) throw timeout;
        return { rows: page, candidatePool: 38 };
      }, async () => {
        if (stop === 'probe') throw timeout;
        return true;
      }, m => metas.push(m), true, cascade);
      expect(rows).toEqual(page);
      expect(metas).toEqual([]);
      expect(events.at(-1)).toBe(lastEvent);
      expect(admission.snapshot().activeExact).toBe(0);
    }
  });

  test('#14616: the probe and exact scan share at most one second after filling a page', async () => {
    const budgets: number[] = [];
    const page = [{ page_id: 1 }];
    await searchVectorPool(1, 100, true, true, 'postgres', async attempt => {
      if (attempt.exact) budgets.push(attempt.remainingMs);
      return { rows: page, candidatePool: 38 };
    }, async (_, ms) => { budgets.push(ms); return true; }, undefined, true, createVectorCascadeState({}));
    expect(budgets).toHaveLength(2);
    expect(budgets[0]!).toBeLessThanOrEqual(1_000);
    expect(budgets[1]!).toBeLessThanOrEqual(budgets[0]!);
  });

  test('#10500: an HNSW-ordered window that comes back short goes straight to the exact fallback instead of widening', async () => {
    const attempts: VectorPoolAttempt[] = [];
    const events: PoolMeta[] = [];
    const rows = await searchVectorPool(50, 250, true, true, 'postgres', async attempt => {
      attempts.push(attempt);
      return attempt.exact
        ? { rows: Array.from({ length: 50 }, (_, page_id) => ({ page_id })), candidatePool: 50, exhausted: true }
        : { rows: Array.from({ length: 27 }, (_, page_id) => ({ page_id })), candidatePool: 27 };
    }, async () => true, meta => events.push(meta), true);
    expect(rows).toHaveLength(50);
    expect(attempts.map(a => [a.innerLimit, a.exact])).toEqual([[250, false], [250, true]]);
    expect(events).toEqual([]);
    const widened: VectorPoolAttempt[] = [];
    await searchVectorPool(50, 250, true, true, 'postgres', async attempt => {
      widened.push(attempt);
      return { rows: [], candidatePool: attempt.exact ? 0 : 27, exhausted: attempt.exact };
    }, async () => true, () => {});
    expect(widened.map(a => [a.innerLimit, a.exact])).toEqual([[250, false], [1000, false], [4000, false], [16000, false], [16000, true]]);
  });

  test('#10500: an HNSW-ordered short window keeps its rows when the exact fallback runs out of deadline', async () => {
    const events: PoolMeta[] = [];
    const rows = await searchVectorPool(50, 250, true, true, 'postgres', async attempt => {
      if (attempt.exact) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      return { rows: Array.from({ length: 27 }, (_, page_id) => ({ page_id })), candidatePool: 27 };
    }, async () => true, meta => events.push(meta), true);
    expect(rows).toHaveLength(27);
    expect(events).toEqual([{ underfilled: true, incomplete: true, reason: 'deadline', escalations: 0, innerLimit: 250, candidatePool: 27, exactFallback: true }]);
  });

  test('#5824: eligible_pool is read next to the raw candidate_pool', () => {
    expect(readVectorPool([{ page_id: 3, candidate_pool: 100, eligible_pool: 12 }])).toEqual({
      rows: [{ page_id: 3, candidate_pool: 100, eligible_pool: 12 }], candidatePool: 100, eligiblePool: 12 });
  });
});

describe('first attempts: index walk, then scope scan', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, page_id) => ({ page_id }));
  async function run(stmt: { indexWalkSql?: string; scopeScanSql?: string }, batches: Partial<Record<'walk' | 'scan', VectorPoolBatch | Error>>, limit = 10) {
    const kinds: Array<'walk' | 'scan'> = [];
    const attempts: VectorPoolAttempt[] = [];
    const result = await searchIndexWalk({ innerLimit: 100, indexWalkOverfetch: 50, ...stmt }, limit, async attempt => {
      const kind = attempt.scopeScan ? 'scan' : 'walk';
      kinds.push(kind);
      attempts.push(attempt);
      const batch = batches[kind]!;
      if (batch instanceof Error) throw batch;
      return batch;
    });
    return { result, kinds, attempts };
  }
  const timeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

  test('no walk and no scan leaves the pool to the caller', async () => {
    expect(await run({}, {})).toEqual({ result: null, kinds: [], attempts: [] });
  });

  test('a full walk window answers; its tuple budget covers the over-fetched window', async () => {
    const { result, kinds, attempts } = await run({ indexWalkSql: 'w', scopeScanSql: 's' }, { walk: { rows: rows(10), candidatePool: 100 } });
    expect(result).toHaveLength(10);
    expect(kinds).toEqual(['walk']);
    expect(attempts[0]).toMatchObject({ indexWalk: true, maxScanTuples: 5000, remainingMs: 2000, exact: false });
  });

  test('a short walk falls through to the scope scan, which answers when it fills the limit or the scope ran out', async () => {
    const short = { rows: rows(4), candidatePool: 40 };
    expect((await run({ indexWalkSql: 'w', scopeScanSql: 's' }, { walk: short, scan: { rows: rows(10), candidatePool: 100 } })).kinds).toEqual(['walk', 'scan']);
    const exhausted = await run({ scopeScanSql: 's' }, { scan: { rows: rows(3), candidatePool: 6 } });
    expect(exhausted.result).toHaveLength(3);
    expect(exhausted.kinds).toEqual(['scan']);
    expect(exhausted.attempts[0]).toMatchObject({ scopeScan: true, exact: false });
  });

  test('a full walk window whose fresh chunks crowd into too few pages widens the walk before any pool attempt', async () => {
    const windows: number[] = [];
    const result = await searchIndexWalk({ indexWalkSql: 'w', innerLimit: 250, indexWalkOverfetch: 2 }, 50, async attempt => {
      windows.push(attempt.innerLimit);
      expect(attempt).toMatchObject({ indexWalk: true, maxScanTuples: Math.max(2_000, attempt.innerLimit * 2), remainingMs: 2_000, exact: false });
      return { rows: rows(attempt.innerLimit >= 1_000 ? 50 : 49), candidatePool: attempt.innerLimit, eligiblePool: attempt.innerLimit };
    });
    expect(result).toHaveLength(50);
    expect(windows).toEqual([250, 1_000]);
  });

  test('the walk widens at most INDEX_WALK_ESCALATIONS times, and never for a stale-short or short window', async () => {
    const widen = async (batch: (innerLimit: number) => VectorPoolBatch, scopeScanSql?: string) => {
      const windows: number[] = [];
      const result = await searchIndexWalk({ indexWalkSql: 'w', ...(scopeScanSql ? { scopeScanSql } : {}), innerLimit: 250, indexWalkOverfetch: 2 }, 50, async attempt => {
        if (attempt.scopeScan) return { rows: rows(50), candidatePool: 250 };
        windows.push(attempt.innerLimit);
        return batch(attempt.innerLimit);
      });
      return { result, windows };
    };
    expect(INDEX_WALK_ESCALATIONS).toBe(2);
    expect(await widen(n => ({ rows: rows(10), candidatePool: n, eligiblePool: n }))).toEqual({ result: null, windows: [250, 1_000, 4_000] });
    expect(await widen(n => ({ rows: rows(10), candidatePool: n, eligiblePool: 40 }))).toEqual({ result: null, windows: [250] });
    expect(await widen(() => ({ rows: rows(10), candidatePool: 200, eligiblePool: 200 }))).toEqual({ result: null, windows: [250] });
    expect((await widen(n => ({ rows: rows(10), candidatePool: n, eligiblePool: n }), 's')).result).toHaveLength(50);
  });

  test('a full scan window that stale rows left short, or a timed-out attempt, falls back to the pool', async () => {
    expect((await run({ scopeScanSql: 's' }, { scan: { rows: rows(8), candidatePool: 100, eligiblePool: 90 } })).result).toBeNull();
    expect((await run({ indexWalkSql: 'w' }, { walk: { rows: rows(4), candidatePool: 40 } })).result).toBeNull();
    const timedOut = await run({ indexWalkSql: 'w', scopeScanSql: 's' }, { walk: timeout(), scan: timeout() });
    expect(timedOut).toMatchObject({ result: null, kinds: ['walk', 'scan'] });
    await expect(run({ scopeScanSql: 's' }, { scan: new Error('boom') })).rejects.toThrow('boom');
  });

  test('indexWalkMaxScanTuples caps escalated narrow-scope tuple budgets at POOL_MAX_SCAN_TUPLES (GST-7032)', async () => {
    expect(indexWalkMaxScanTuples(100, 50)).toBe(5_000);
    expect(indexWalkMaxScanTuples(250, 2)).toBe(2_000);
    expect(indexWalkMaxScanTuples(1_000, 50)).toBe(POOL_MAX_SCAN_TUPLES);
    expect(indexWalkMaxScanTuples(4_000, 50)).toBe(POOL_MAX_SCAN_TUPLES);
    const seenMaxTuples: number[] = [];
    const result = await searchIndexWalk({ indexWalkSql: 'w', innerLimit: 250, indexWalkOverfetch: 50 }, 50, async attempt => {
      seenMaxTuples.push(attempt.maxScanTuples);
      return { rows: rows(attempt.innerLimit === 4_000 ? 50 : 20), candidatePool: attempt.innerLimit, eligiblePool: attempt.innerLimit };
    });
    expect(result).toHaveLength(50);
    expect(seenMaxTuples).toEqual([12_500, POOL_MAX_SCAN_TUPLES, POOL_MAX_SCAN_TUPLES]);

    // Deep-offset walks clamp widened innerLimit at POOL_MAX_SCAN_TUPLES and stop once capped.
    const deepWindows: number[] = [];
    const deepRes = await searchIndexWalk({ indexWalkSql: 'w', innerLimit: 6_000, indexWalkOverfetch: 2 }, 50, async attempt => {
      deepWindows.push(attempt.innerLimit);
      return { rows: rows(20), candidatePool: attempt.innerLimit, eligiblePool: attempt.innerLimit };
    });
    expect(deepRes).toBeNull();
    expect(deepWindows).toEqual([6_000, POOL_MAX_SCAN_TUPLES]);
  });

  test('under contention, a slow underfilled walk still widens within the 2 s budget instead of spilling early to the pool (GST-7032)', async () => {
    expect(INDEX_WALK_ATTEMPT_BUDGET_MS).toBe(2_000);
    const origNow = performance.now;
    let fakeNow = 10_000;
    performance.now = () => fakeNow;
    try {
      const windows: number[] = [];
      const res = await searchIndexWalk({ indexWalkSql: 'w', innerLimit: 250, indexWalkOverfetch: 10 }, 50, async attempt => {
        windows.push(attempt.innerLimit);
        fakeNow += 600;
        return { rows: rows(attempt.innerLimit >= 1_000 ? 50 : 42), candidatePool: attempt.innerLimit, eligiblePool: attempt.innerLimit };
      });
      expect(res).toHaveLength(50);
      expect(windows).toEqual([250, 1_000]);
    } finally {
      performance.now = origNow;
    }
  });
});
