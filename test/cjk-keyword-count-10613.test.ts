/**
 * #10613: on a large Postgres brain a CJK query's keyword count is the same
 * unindexed LIKE scan as the bounded CJK keyword arm (#5989). Started beside
 * the search, it scanned the chunk table at the same time as the arm, so the
 * arm missed a deadline it met alone (synthetic 1M-chunk corpus: full scoring
 * 1.6-1.8 s alone, timed out at 3 s with the count running, rows 10 -> 0), and
 * it ran to the 8 s keyword statement timeout after the response had given up
 * on it, holding a pooled connection through CLI exit and scanning on after
 * the client left.
 *
 * Contract: a CJK count starts only once the search it reports on has
 * settled, and its statement is bounded by the time the response still waits
 * for it (the floor, or the grace when the floor has passed). An ASCII count
 * still starts at once under the operator bound. Stub engine: no database.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { KEYWORD_COUNT_GRACE_MS, KEYWORD_COUNT_TIMEOUT_MS, startKeywordCount } from '../src/core/search/keyword-paging.ts';
import { countKeywordPages } from '../src/core/engine-sql/keyword-pages.ts';

interface Call { at: number; opts: Record<string, unknown> | undefined }

function recordingEngine(count: (call: Call) => Promise<number>): { engine: BrainEngine; calls: Call[] } {
  const calls: Call[] = [];
  const engine = {
    countKeywordPages: (_q: string, opts?: Record<string, unknown>) => {
      const call = { at: performance.now(), opts };
      calls.push(call);
      return count(call);
    },
  } as unknown as BrainEngine;
  return { engine, calls };
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

describe('#10613: a CJK keyword count never scans beside its search', () => {
  test('the count statement starts only after the search settles', async () => {
    const { engine, calls } = recordingEngine(async () => 3);
    const search = Promise.withResolvers<void>();
    const counted = startKeywordCount(engine, '予算 見直し', undefined, {}, search.promise);
    await sleep(150);
    expect(calls).toHaveLength(0);
    const settledAt = performance.now();
    search.resolve();
    expect(await counted).toEqual({ total: 3, capped: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.at).toBeGreaterThanOrEqual(settledAt);
  });

  test('a failed search still gets its count, started after the failure', async () => {
    const { engine, calls } = recordingEngine(async () => 2);
    const search = Promise.withResolvers<void>();
    const counted = startKeywordCount(engine, '会議', undefined, {}, search.promise);
    await sleep(50);
    expect(calls).toHaveLength(0);
    search.reject(new Error('search failed'));
    expect(await counted).toEqual({ total: 2, capped: false });
  });

  test('the statement is bounded by the wait left before the floor', async () => {
    const { engine, calls } = recordingEngine(async () => 1);
    await startKeywordCount(engine, '予算', undefined, {}, Promise.resolve());
    const timeoutMs = calls[0]!.opts?.timeoutMs as number;
    expect(timeoutMs).toBeLessThanOrEqual(KEYWORD_COUNT_TIMEOUT_MS);
    expect(timeoutMs).toBeGreaterThan(KEYWORD_COUNT_TIMEOUT_MS - 500);
  });

  test('a search that ends past the floor leaves the count the grace, and the statement no more', async () => {
    const { engine, calls } = recordingEngine(() => new Promise(() => {}));
    const started = performance.now();
    const counted = await startKeywordCount(engine, '予算', undefined, {}, sleep(KEYWORD_COUNT_TIMEOUT_MS + 100));
    const elapsed = performance.now() - started;
    expect(counted).toEqual({ unavailable: 'timeout' });
    expect(calls[0]!.opts?.timeoutMs).toBe(KEYWORD_COUNT_GRACE_MS);
    expect(elapsed).toBeGreaterThanOrEqual(KEYWORD_COUNT_TIMEOUT_MS + 100 + KEYWORD_COUNT_GRACE_MS - 5);
    expect(elapsed).toBeLessThan(KEYWORD_COUNT_TIMEOUT_MS + 100 + KEYWORD_COUNT_GRACE_MS + 1000);
  }, 10_000);

  test('an ASCII count still starts beside the search under the operator bound', async () => {
    const { engine, calls } = recordingEngine(async () => 4);
    const search = Promise.withResolvers<void>();
    const counted = startKeywordCount(engine, 'budget review', undefined, {}, search.promise);
    await sleep(50);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.opts?.timeoutMs).toBeUndefined();
    search.resolve();
    expect(await counted).toEqual({ total: 4, capped: false });
  });
});

describe('the count statement bound (#10613)', () => {
  const settingsFor = async (statementTimeout: string, timeoutMs: number) => {
    let seen: Record<string, string> | undefined;
    const scoped = (async (run: (exec: unknown) => Promise<unknown>, settings?: Record<string, string>) => {
      seen = settings;
      return run({ unsafe: async () => ({ rows: [{ n: 0 }] }) });
    }) as unknown as Parameters<typeof countKeywordPages>[0];
    await countKeywordPages(scoped, '予算 見直し', {}, { statementTimeout, timeoutMs });
    return seen?.statement_timeout;
  };

  test('the wait left shortens the configured keyword statement timeout and never lengthens it', async () => {
    expect(await settingsFor('8000ms', 1800)).toBe('1800ms');
    expect(await settingsFor('1000ms', 1800)).toBe('1000ms');
  });
});
