/**
 * Tests for probeHealth(), probeLiveness(), and HEALTH_TIMEOUT_MS in
 * src/commands/serve-http.ts.
 *
 * v0.28.10 split: /health now calls probeLiveness (engine.executeRaw('SELECT 1'));
 * the heavier
 * probeHealth (engine.getStats()) moved behind requireAdmin at
 * /admin/api/full-stats. Both share ProbeHealthResult so the route handlers
 * stay 2-line dispatches.
 *
 * Calls each probe directly with a mock — no Express test client, no module
 * mocking. Each probe gets happy / timeout / db-error coverage.
 *
 * Express-layer wiring (timeout actually propagates through the route, body
 * shape after JSON serialization) is covered by /health + /admin/api/full-stats
 * cases in test/e2e/serve-http-oauth.test.ts.
 */

import { describe, test, expect } from 'bun:test';
import { HEALTH_TIMEOUT_MS, probeHealth, probeLiveness } from '../src/commands/serve-http.ts';
import type { BrainEngine } from '../src/core/engine.ts';

/**
 * Minimal mock engine: only `getStats()` is exercised by probeHealth.
 * Cast to BrainEngine is safe — probeHealth doesn't touch other methods.
 */
function makeMockEngine(getStats: () => Promise<unknown>): BrainEngine {
  return { getStats } as unknown as BrainEngine;
}

/**
 * Minimal liveness engine: probeLiveness only exercises executeRaw.
 */
function makeMockLivenessEngine(
  executeRaw: (
    sql: string,
    params?: unknown[],
    opts?: { signal?: AbortSignal },
  ) => Promise<unknown>,
): BrainEngine {
  return { executeRaw } as unknown as BrainEngine;
}

describe('HEALTH_TIMEOUT_MS', () => {
  test('exported as 3000 (Fly.io headroom over the 5s default)', () => {
    expect(HEALTH_TIMEOUT_MS).toBe(3000);
  });
});

describe('probeHealth', () => {
  test('happy path: returns 200 + status:ok + spread stats', async () => {
    const engine = makeMockEngine(async () => ({ pages: 42, links: 10 }));
    const result = await probeHealth(engine, 'pglite', '0.27.1', 100);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    if (result.ok) {
      expect(result.body.status).toBe('ok');
      expect(result.body.version).toBe('0.27.1');
      expect(result.body.engine).toBe('pglite');
      expect(result.body.pages).toBe(42);
      expect(result.body.links).toBe(10);
    }
  });

  test('timeout path: getStats() hangs forever → 503 with health_timeout description within 1s', async () => {
    const engine = makeMockEngine(() => new Promise(() => { /* never resolves */ }));
    const start = Date.now();
    const result = await probeHealth(engine, 'pglite', '0.27.1', 100);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(503);
    if (!result.ok) {
      expect(result.body.error).toBe('service_unavailable');
      expect(result.body.error_description).toBe(
        'Health check timed out (database pool may be saturated)',
      );
    }
  });

  test('db-error path: getStats() rejects → 503 with database_failed description', async () => {
    const engine = makeMockEngine(() => Promise.reject(new Error('ECONNREFUSED')));
    const result = await probeHealth(engine, 'postgres', '0.27.1', 100);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(503);
    if (!result.ok) {
      expect(result.body.error).toBe('service_unavailable');
      expect(result.body.error_description).toBe('Database connection failed');
    }
  });
});

describe('probeHealth single-flight + cancellation', () => {
  test('timeout aborts getStats and forwards timeoutMs; repeated timed-out probes do not stack scans', async () => {
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    let aborts = 0;
    let lastOpts: { signal?: AbortSignal; timeoutMs?: number } | undefined;
    let recover = false;
    const engine = makeMockEngine((opts?: { signal?: AbortSignal; timeoutMs?: number }) => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      lastOpts = opts;
      return new Promise((resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          aborts += 1;
          active -= 1;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
        // During the timeout loop the scan is cancelled by its probe timeout;
        // after `recover` is set, the fresh scan resolves so recovery is covered too.
        if (recover) { active -= 1; resolve({ page_count: 7 }); }
      });
    }) as unknown as BrainEngine;

    // Three probes in a row (1 per timeout window, like every 3 s at the default).
    for (let i = 0; i < 3; i++) {
      const start = Date.now();
      const result = await probeHealth(engine, 'postgres', '0.28.10', 40);
      expect(Date.now() - start).toBeLessThan(500);
      expect(result.ok).toBe(false);
      expect(result.status).toBe(503);
      if (!result.ok) expect(result.body.error_description).toBe('Health check timed out (database pool may be saturated)');
      // Let the aborted scan settle and leave the pending map before the next probe.
      await new Promise(r => setTimeout(r, 5));
    }
    expect(aborts).toBe(3);
    expect(maxActive).toBe(1);
    expect(lastOpts?.timeoutMs).toBe(40);

    recover = true;
    const recovered = await probeHealth(engine, 'postgres', '0.28.10', 40);
    expect(recovered.ok).toBe(true);
    if (recovered.ok) expect(recovered.body.page_count).toBe(7);
    expect(maxActive).toBe(1);
    expect(active).toBe(0);
  });

  test('concurrent probes share one getStats call', async () => {
    let calls = 0;
    let release!: () => void;
    const engine = makeMockEngine(() => {
      calls += 1;
      return new Promise(resolve => { release = () => resolve({ page_count: 3 }); });
    });
    const probes = Promise.all([
      probeHealth(engine, 'postgres', '0.28.10', 100),
      probeHealth(engine, 'postgres', '0.28.10', 100),
      probeHealth(engine, 'postgres', '0.28.10', 100),
    ]);
    await new Promise(r => setTimeout(r, 10));
    expect(calls).toBe(1);
    release();
    const results = await probes;
    expect(results.every(r => r.ok)).toBe(true);
    expect(calls).toBe(1);
  });

  test('hung engine that ignores abort: repeated probes stay 503 within timeout and never start a second scan', async () => {
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    const engine = makeMockEngine(() => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise(() => { /* never resolves, ignores signal */ });
    });
    for (let i = 0; i < 3; i++) {
      const start = Date.now();
      const result = await probeHealth(engine, 'postgres', '0.28.10', 40);
      expect(Date.now() - start).toBeLessThan(500);
      expect(result.status).toBe(503);
    }
    expect(calls).toBe(1);
    expect(maxActive).toBe(1);
    expect(active).toBe(1);
  });

  test('delayed resolution clears single-flight so a later probe recovers with fresh stats', async () => {
    let calls = 0;
    let resolveFirst!: (stats: unknown) => void;
    const engine = makeMockEngine(() => {
      calls += 1;
      if (calls === 1) return new Promise(resolve => { resolveFirst = resolve; });
      return Promise.resolve({ page_count: 9 });
    });
    const first = await probeHealth(engine, 'postgres', '0.28.10', 40);
    expect(first.status).toBe(503);
    // Still pending: a second probe joins the same slow scan rather than starting another.
    const joined = await probeHealth(engine, 'postgres', '0.28.10', 40);
    expect(joined.status).toBe(503);
    expect(calls).toBe(1);
    resolveFirst({ page_count: 1 });
    await new Promise(r => setTimeout(r, 10));
    const fresh = await probeHealth(engine, 'postgres', '0.28.10', 40);
    expect(fresh.ok).toBe(true);
    expect(fresh.status).toBe(200);
    if (fresh.ok) expect(fresh.body.page_count).toBe(9);
    expect(calls).toBe(2);
  });

  test('fast response returns 200 immediately and starts no extra scan', async () => {
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    const engine = makeMockEngine(async () => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(r => setTimeout(r, 5));
      active -= 1;
      return { page_count: 12 };
    });
    for (let i = 0; i < 3; i++) {
      const start = Date.now();
      const result = await probeHealth(engine, 'postgres', '0.28.10', 200);
      expect(Date.now() - start).toBeLessThan(100);
      expect(result.ok).toBe(true);
      expect(result.status).toBe(200);
    }
    expect(calls).toBe(3);
    expect(maxActive).toBe(1);
  });
});

describe('probeLiveness (v0.28.10)', () => {
  test('happy path: returns 200 + status:ok with NO engine-stats fields', async () => {
    const engine = makeMockLivenessEngine(async () => [{ '?column?': 1 }]);
    const result = await probeLiveness(engine, 'postgres', '0.28.10', 100);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    if (result.ok) {
      expect(result.body.status).toBe('ok');
      expect(result.body.version).toBe('0.28.10');
      expect(result.body.engine).toBe('postgres');
      // Regression: the lightweight body must NOT spread getStats() fields.
      // The original PR's pre-refactor /health leaked page_count etc.;
      // tightening this assertion is the iron-rule regression test.
      expect(Object.keys(result.body).sort()).toEqual(['engine', 'status', 'version']);
      expect((result.body as Record<string, unknown>).page_count).toBeUndefined();
      expect((result.body as Record<string, unknown>).chunk_count).toBeUndefined();
    }
  });

  test('timeout path: aborts the live query before returning 503', async () => {
    let querySignal: AbortSignal | undefined;
    let abortObserved = false;
    const engine = makeMockLivenessEngine((
      _sql: string,
      _params?: unknown[],
      opts?: { signal?: AbortSignal },
    ) => {
      querySignal = opts?.signal;
      return new Promise((_resolve, reject) => {
        querySignal?.addEventListener('abort', () => {
          abortObserved = true;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    });
    const start = Date.now();
    const result = await probeLiveness(engine, 'postgres', '0.28.10', 100);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1000);
    expect(querySignal?.aborted).toBe(true);
    expect(abortObserved).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(503);
    if (!result.ok) {
      expect(result.body.error).toBe('service_unavailable');
      expect(result.body.error_description).toBe(
        'Health check timed out (database pool may be saturated)',
      );
    }
  });

  test('db-error path: query throws → 503 with database_failed description', async () => {
    const engine = makeMockLivenessEngine(() => Promise.reject(new Error('ECONNREFUSED')));
    const result = await probeLiveness(engine, 'postgres', '0.28.10', 100);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(503);
    if (!result.ok) {
      expect(result.body.error).toBe('service_unavailable');
      expect(result.body.error_description).toBe('Database connection failed');
    }
  });

  test('timer-cleanup: 100 fast successful probes do not leak pending timers', async () => {
    const engine = makeMockLivenessEngine(async () => [{ '?column?': 1 }]);
    // Snapshot active handles before; same after. If the finally-block
    // clearTimeout regressed, every probe would leak a 100ms-pending timer.
    const beforeHandles = (process as any)._getActiveHandles?.()?.length ?? 0;
    await Promise.all(
      Array.from({ length: 100 }, () => probeLiveness(engine, 'postgres', '0.28.10', 100)),
    );
    // Allow microtask + process tick drain to let any leaked timers settle.
    await new Promise(r => setImmediate(r));
    const afterHandles = (process as any)._getActiveHandles?.()?.length ?? 0;
    // Loose bound: bun's internal handles can drift by a small amount across
    // many fetches; we only care that we don't ramp by ~100 leaked timers.
    expect(afterHandles - beforeHandles).toBeLessThan(20);
  });
});
