/**
 * Admin UI error-handling and stale-response regression tests (MOCK).
 *
 * The admin SPA uses a separate Vite/React build without a DOM harness in the
 * Bun unit lane, so this executes the real transpiled React effects of
 * RequestLogPage, CalibrationPage, and HarnessGuides (ClientGrant.tsx) against
 * deterministic mocks, matching test/admin-dashboard-stream-reconnect.test.ts.
 * Full browser coverage lives in admin/e2e/request-log.pw.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  cleanups: Array<() => void>;
  run: () => void;
  unmount: () => void;
}

function createHarness(
  filePath: string,
  exportName: string,
  props: Record<string, unknown>,
  apiMock: Record<string, unknown>,
): HookHarness {
  const states: unknown[] = [];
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
      }
      const setter = (next: unknown) => {
        states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next;
      };
      return [states[idx], setter];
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

  // test-reads-source-ok[structural]: the admin app has no component harness in unit lanes, so real component effects are transpiled and run against mocks (browser E2E in admin/e2e/request-log.pw.ts).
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
  };
  const mod = { exports: {} as Record<string, (p?: Record<string, unknown>) => unknown> };
  runInNewContext(js, {
    module: mod,
    exports: mod.exports,
    require: (id: string) => modules[id],
    React: react,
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

  return { states, refs, cleanups, run, unmount };
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe('Admin UI error handling and cleanup guards (MOCK)', () => {
  test('RequestLogPage surfaces request failures into loadError and aborts in-flight requests on unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    const h = createHarness('admin/src/pages/RequestLog.tsx', 'RequestLogPage', {}, {
      requests: (_p: number, _qs: string, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return Promise.reject(new Error('database timeout'));
      },
    });
    h.run();
    await flushMicrotasks();
    expect(h.states).toContain('database timeout');
    expect(capturedSignal?.aborted).toBe(false);
    h.unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });

  test('CalibrationPage ignores late profile resolutions after unmount and records errors when mounted', async () => {
    let resolveProfile!: (v: unknown) => void;
    const hUnmount = createHarness('admin/src/pages/Calibration.tsx', 'CalibrationPage', {}, {
      calibrationProfile: () => new Promise(resolve => { resolveProfile = resolve; }),
    });
    hUnmount.run();
    hUnmount.unmount();
    resolveProfile({ holder: 'owner-example', source_id: 'default', generated_at: new Date().toISOString() });
    await flushMicrotasks();
    expect(hUnmount.states[0]).toBeNull();

    const hError = createHarness('admin/src/pages/Calibration.tsx', 'CalibrationPage', {}, {
      calibrationProfile: () => Promise.reject(new Error('calibration unavailable')),
    });
    hError.run();
    await flushMicrotasks();
    expect(hError.states).toContain('calibration unavailable');
  });

  test('ClientGrant HarnessGuides surfaces grantCatalog errors instead of dropping them silently', async () => {
    const h = createHarness(
      'admin/src/components/ClientGrant.tsx',
      'HarnessGuides',
      { serverUrl: 'http://127.0.0.1:8787', clientId: 'client-example' },
      { grantCatalog: () => Promise.reject(new Error('catalog offline')) },
    );
    h.run();
    await flushMicrotasks();
    expect(h.states).toContain('catalog offline');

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

  test('Playwright MOCK regression suite exists at admin/e2e/request-log.pw.ts', () => {
    // test-reads-source-ok[structural]: links the browser Playwright spec to the Bun unit lane.
    const spec = readFileSync('admin/e2e/request-log.pw.ts', 'utf8');
    expect(spec).toContain('failed load displays an actionable error and retry distinct from an empty log');
    expect(spec).toContain('an older slow response never overwrites a newer filter selection');
  });
});
