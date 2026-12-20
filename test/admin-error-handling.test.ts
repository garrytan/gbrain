/**
 * Admin UI error-handling and stale-response regression tests (MOCK).
 *
 * The admin SPA uses a separate Vite/React build without a DOM harness in the
 * Bun unit lane, so this executes the real transpiled React effects of
 * RequestLogPage, DashboardPage, CalibrationPage, and HarnessGuides
 * (ClientGrant.tsx) against deterministic mocks, matching
 * test/admin-dashboard-stream-reconnect.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

interface HookHarness {
  states: unknown[];
  setters: Array<(next: unknown) => void>;
  refs: Array<{ current: unknown }>;
  cleanups: Array<() => void>;
  run: () => void;
  unmount: () => void;
}

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = FakeEventSource.CONNECTING;
  closeCalls = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  close(): void { this.closeCalls++; this.readyState = FakeEventSource.CLOSED; }
}

function createHarness(
  filePath: string,
  exportName: string,
  props: Record<string, unknown>,
  apiMock: Record<string, unknown>,
): HookHarness {
  const states: unknown[] = [];
  const setters: Array<(next: unknown) => void> = [];
  const refs: Array<{ current: unknown }> = [];
  const cleanups: Array<() => void> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let renderedOnce = false;

  const react = {
    createElement: () => null,
    Fragment: 'fragment',
    useState: (initial: unknown) => {
      const idx = stateCursor++;
      if (!renderedOnce) {
        states[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
        setters[idx] = (next: unknown) => {
          states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next;
        };
      }
      return [states[idx], setters[idx]];
    },
    useRef: (initial: unknown) => {
      const idx = refCursor++;
      if (!renderedOnce) {
        refs[idx] = { current: initial };
      }
      return refs[idx];
    },
    useEffect: (effect: () => (() => void) | void) => {
      const cleanup = effect();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
  };

  // test-reads-source-ok[structural]: the admin app has no component harness in unit lanes, so real component effects are transpiled and run against mocks (browser E2E in admin/e2e/admin.pw.ts).
  const source = readFileSync(filePath, 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const modules: Record<string, unknown> = {
    react: { ...react, default: react },
    '../api': { api: apiMock, ApiError: Error, mutationOutcomeUnknown: () => false },
    '../lib/visibility-poll': { startVisibilityPoll: () => () => {} },
  };
  const mod = { exports: {} as Record<string, (p?: Record<string, unknown>) => unknown> };
  runInNewContext(js, {
    module: mod,
    exports: mod.exports,
    require: (id: string) => modules[id],
    React: react,
    EventSource: FakeEventSource,
    document: {},
    AbortController,
    Map,
    Date,
    JSON,
    Object,
    Array,
    Error,
    Promise,
    encodeURIComponent,
    setInterval: () => 0,
    clearInterval: () => {},
  });

  const run = () => {
    stateCursor = 0;
    refCursor = 0;
    mod.exports[exportName]!(props);
    renderedOnce = true;
  };
  const unmount = () => {
    for (const fn of cleanups.splice(0)) fn();
  };

  return { states, setters, refs, cleanups, run, unmount };
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe('Admin UI error handling and cleanup guards (MOCK)', () => {
  test('RequestLogPage surfaces request failures (including empty Error) and suppresses post-abort rejections', async () => {
    let rejectFirst!: (err: unknown) => void;
    let firstSignal: AbortSignal | undefined;
    const hAbort = createHarness('admin/src/pages/RequestLog.tsx', 'RequestLogPage', {}, {
      requests: (_p: number, _qs: string, opts?: { signal?: AbortSignal }) => {
        firstSignal = opts?.signal;
        return new Promise((_resolve, reject) => { rejectFirst = reject; });
      },
    });
    hAbort.run();
    expect(firstSignal?.aborted).toBe(false);
    hAbort.unmount();
    expect(firstSignal?.aborted).toBe(true);
    rejectFirst(new Error('aborted'));
    await flushMicrotasks();
    // loadError stays null after abort/unmount.
    expect(hAbort.states[6]).toBeNull();

    const hEmpty = createHarness('admin/src/pages/RequestLog.tsx', 'RequestLogPage', {}, {
      requests: () => Promise.reject(new Error('')),
    });
    hEmpty.run();
    await flushMicrotasks();
    expect(hEmpty.states[6]).toEqual({ key: '1:all', message: 'Failed to load request log.' });
  });

  test('RequestLogPage drops an older slow response when a newer filter request supersedes it', async () => {
    const pending: Array<{ qs: string; resolve: (v: unknown) => void; signal?: AbortSignal }> = [];
    const h = createHarness('admin/src/pages/RequestLog.tsx', 'RequestLogPage', {}, {
      requests: (_p: number, qs: string, opts?: { signal?: AbortSignal }) =>
        new Promise(resolve => { pending.push({ qs, resolve, signal: opts?.signal }); }),
    });
    h.run();
    expect(pending.length).toBe(1);

    // Switch agentFilter (state index 3) to beta and re-render.
    h.setters[3]('beta');
    h.run();
    expect(pending.length).toBe(2);
    expect(pending[1].qs).toBe('&agent=beta');

    // Newer beta request settles first.
    pending[1].resolve({ rows: [{ id: 20, token_name: 'beta', agent_name: 'Beta', operation: 'fresh_beta_op' }], total: 1, page: 1, pages: 1 });
    await flushMicrotasks();
    expect((h.states[0] as { rows: Array<{ operation: string }> }).rows[0]?.operation).toBe('fresh_beta_op');

    // Older slow request settles late even without checking abort -> must be dropped by seq guard.
    pending[0].resolve({ rows: [{ id: 10, token_name: 'alpha', agent_name: 'Alpha', operation: 'stale_alpha_op' }], total: 1, page: 1, pages: 1 });
    await flushMicrotasks();
    expect((h.states[0] as { rows: Array<{ operation: string }> }).rows[0]?.operation).toBe('fresh_beta_op');
    expect(h.states[1]).toBe('1:beta');
  });

  test('DashboardPage skips overlapping polls while slow metrics are in flight, surfaces healthError, and aborts on unmount', async () => {
    const statsCalls: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void; signal?: AbortSignal }> = [];
    const healthCalls: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void; signal?: AbortSignal }> = [];
    const h = createHarness('admin/src/pages/Dashboard.tsx', 'DashboardPage', {}, {
      stats: (opts?: { signal?: AbortSignal }) => new Promise((resolve, reject) => { statsCalls.push({ resolve, reject, signal: opts?.signal }); }),
      health: (opts?: { signal?: AbortSignal }) => new Promise((resolve, reject) => { healthCalls.push({ resolve, reject, signal: opts?.signal }); }),
    });
    h.run();
    expect(statsCalls.length).toBe(1);
    expect(healthCalls.length).toBe(1);

    // Overlapping poll tick while slow queries are still pending must not abort or duplicate them.
    (h.refs[3].current as () => void)();
    expect(statsCalls.length).toBe(1);
    expect(healthCalls.length).toBe(1);
    expect(statsCalls[0].signal?.aborted).toBe(false);
    expect(healthCalls[0].signal?.aborted).toBe(false);

    // Slow stats succeeds and health fails; both clear in-flight flags so the next refresh runs.
    statsCalls[0].resolve({ connected_agents: 2, requests_today: 77, active_tokens: 4 });
    healthCalls[0].reject(new Error('health backend down'));
    await flushMicrotasks();

    expect((h.states[0] as { requests_today: number }).requests_today).toBe(77);
    expect(h.states[2]).toBeNull();
    expect(h.states[3]).toBe('health backend down');

    // Subsequent refresh issues fresh requests, and unmount aborts them cleanly.
    (h.refs[3].current as () => void)();
    expect(statsCalls.length).toBe(2);
    expect(healthCalls.length).toBe(2);
    h.unmount();
    expect(statsCalls[1].signal?.aborted).toBe(true);
    expect(healthCalls[1].signal?.aborted).toBe(true);
  });

  test('CalibrationPage ignores late resolutions after unmount and handles empty Error fallback', async () => {
    let resolveProfile!: (v: unknown) => void;
    const hUnmount = createHarness('admin/src/pages/Calibration.tsx', 'CalibrationPage', {}, {
      calibrationProfile: () => new Promise(resolve => { resolveProfile = resolve; }),
    });
    hUnmount.run();
    hUnmount.unmount();
    resolveProfile({ holder: 'owner-example', source_id: 'default', generated_at: new Date().toISOString() });
    await flushMicrotasks();
    expect(hUnmount.states[0]).toBeNull();

    const hEmpty = createHarness('admin/src/pages/Calibration.tsx', 'CalibrationPage', {}, {
      calibrationProfile: () => Promise.reject(new Error('')),
    });
    hEmpty.run();
    await flushMicrotasks();
    expect(hEmpty.states).toContain('fetch failed');
  });

  test('ClientGrant HarnessGuides surfaces grantCatalog errors (including empty Error) and guards unmount', async () => {
    const hEmpty = createHarness(
      'admin/src/components/ClientGrant.tsx',
      'HarnessGuides',
      { serverUrl: 'http://127.0.0.1:8787', clientId: 'client-example' },
      { grantCatalog: () => Promise.reject(new Error('')) },
    );
    hEmpty.run();
    await flushMicrotasks();
    expect(hEmpty.states).toContain('Harness guides unavailable.');

    let resolveLate!: (v: unknown) => void;
    const hUnmount = createHarness(
      'admin/src/components/ClientGrant.tsx',
      'HarnessGuides',
      { serverUrl: 'http://127.0.0.1:8787', clientId: 'client-example' },
      { grantCatalog: () => new Promise(resolve => { resolveLate = resolve; }) },
    );
    hUnmount.run();
    hUnmount.unmount();
    resolveLate({ profiles: [], delegatedTools: [], operations: [], harnesses: [{ id: 'x', label: 'X', documentation: 'https://example.com' }] });
    await flushMicrotasks();
    expect(hUnmount.states[0]).toBeUndefined();
  });
});
