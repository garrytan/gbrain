/**
 * Regression tests for garrytan/gbrain#12048:
 * OpenClaw core memory lane silently timed out at 600ms over Postgres/Supabase
 * transaction poolers because it reused CHECKPOINT_POLL_TIMEOUT_MS, awaited
 * independent DB reads sequentially, and dropped core memory with zero warning.
 *
 * 100% synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { CORE_CONFIG_KEYS } from '../src/core/core-memory.ts';
import * as openclawCore from '../src/core/context/openclaw-core.ts';
import { ipcSecretPath, resolveSocketPath } from '../src/core/context/resolve-ipc.ts';
import type { ContextEngine } from '../src/core/context-engine.ts';
import openclawPlugin from '../src/openclaw-context-engine.ts';
import { withEnv } from './helpers/with-env.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wrap a real PGLiteEngine with synthetic per-query network RTT latency and
 * concurrency / SQL ordering telemetry (simulates a remote Postgres/Supabase
 * transaction pooler without requiring Docker or external services).
 */
function wrapWithPoolerLatency(
  base: BrainEngine,
  latencyMs: number,
): {
  engine: BrainEngine;
  stats: {
    inFlight: number;
    peakInFlight: number;
    trustGenFinishedAt: number | null;
    corePagesStartedAt: number | null;
    queryCount: number;
  };
} {
  const stats = {
    inFlight: 0,
    peakInFlight: 0,
    trustGenFinishedAt: null as number | null,
    corePagesStartedAt: null as number | null,
    queryCount: 0,
  };

  async function timed<T>(tag: string, fn: () => Promise<T>): Promise<T> {
    stats.queryCount += 1;
    stats.inFlight += 1;
    if (stats.inFlight > stats.peakInFlight) stats.peakInFlight = stats.inFlight;
    if (tag === 'core_pages' && stats.corePagesStartedAt === null) {
      stats.corePagesStartedAt = performance.now();
    }
    try {
      await delay(latencyMs);
      return await fn();
    } finally {
      if (tag === 'trust_gen') {
        stats.trustGenFinishedAt = performance.now();
      }
      stats.inFlight -= 1;
    }
  }

  const engine = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') {
        return (sql: string, params?: unknown[], opts?: { signal?: AbortSignal }) => {
          const tag = sql.includes('trust_policy_state')
            ? 'trust_gen'
            : sql.includes('always_load')
              ? 'core_pages'
              : 'raw';
          return timed(tag, () => target.executeRaw(sql, params, opts));
        };
      }
      if (prop === 'getConfig') {
        return (key: string, opts?: { timeoutMs?: number }) =>
          timed('config', () => target.getConfig(key, opts));
      }
      if (prop === 'readPersistenceBrainId') {
        return () => timed('brain_id', () => target.readPersistenceBrainId());
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return { engine, stats };
}

describe('OpenClaw core lane timeout and parallel fetch (#12048)', () => {
  let db: PGLiteEngine;

  beforeAll(async () => {
    db = new PGLiteEngine();
    await db.connect({});
    await db.initSchema();
    await db.setConfig('trust.agent_activation', 'allow');
    await db.setConfig(CORE_CONFIG_KEYS.enabled, 'true');
    await db.executeRaw(
      `INSERT INTO pages(slug,type,title,compiled_truth,source_id,frontmatter)
       VALUES($1,'note','Synthetic Core Profile',$2,'default','{"always_load": true}'::jsonb)`,
      ['core/alice-example-profile', 'Alice Example prefers deterministic builds and short release notes.'],
    );
  }, 60_000);

  afterAll(async () => {
    await db.disconnect();
  });

  test('exports a dedicated core-lane timeout ceiling >= 2000ms decoupled from 600ms checkpoint polling', () => {
    expect(openclawCore.CORE_FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(2000);
  });

  test('simulated pooler latency (~140ms/query) succeeds via parallel reads + dedicated ceiling while preserving trust-before-content ordering', async () => {
    const { engine } = wrapWithPoolerLatency(db, 140);

    // Confirm that under the old 600ms ceiling this pooler-latency fetch timed out and now warns.
    const oldBudgetWarnings: string[] = [];
    const oldLane = openclawCore.createOpenClawCoreLane({
      timeoutMs: 600,
      fetcher: (_sid, memo) => openclawCore.refreshCoreFromEngine(engine, 'default', memo),
      logger: { warn: (m: string) => oldBudgetWarnings.push(m) },
    });
    const oldParts = await oldLane.parts({ sessionId: 'sess-pooler-old', messages: [] });
    expect(oldParts.failed).toBe(true);
    expect(oldParts.coreText).toBe('');
    expect(oldBudgetWarnings).toHaveLength(1);

    // Run under the dedicated core-lane timeout ceiling.
    const fresh = wrapWithPoolerLatency(db, 140);
    const warnings: string[] = [];
    const lane = openclawCore.createOpenClawCoreLane({
      timeoutMs: openclawCore.CORE_FETCH_TIMEOUT_MS,
      fetcher: (_sid, memo) => openclawCore.refreshCoreFromEngine(fresh.engine, 'default', memo),
      logger: { warn: (m: string) => warnings.push(m) },
    });

    const parts = await lane.parts({ sessionId: 'sess-pooler-new', messages: [] });
    expect(parts.failed).toBe(false);
    expect(parts.coreText).toContain('Alice Example prefers deterministic builds');
    expect(parts.identity).not.toBeNull();
    expect(warnings).toEqual([]);

    // Parallelized Stage-1 reads must run concurrently (peakInFlight > 1).
    expect(fresh.stats.peakInFlight).toBeGreaterThan(1);
    // #5575 ENG-11 invariant: trust generation must finish strictly BEFORE core pages are read.
    expect(fresh.stats.trustGenFinishedAt).not.toBeNull();
    expect(fresh.stats.corePagesStartedAt).not.toBeNull();
    expect(fresh.stats.trustGenFinishedAt!).toBeLessThanOrEqual(fresh.stats.corePagesStartedAt!);

    // Warm revalidation with matching memo identity skips loadCoreBlock and stays fast.
    const warm = wrapWithPoolerLatency(db, 140);
    const warmRefresh = await openclawCore.refreshCoreFromEngine(warm.engine, 'default', parts.identity);
    expect(warmRefresh?.kind).toBe('unchanged');
    expect(warm.stats.corePagesStartedAt).toBeNull();
    expect(warm.stats.peakInFlight).toBeGreaterThan(1);

    // If deadlineHit() fires during Phase 1, refreshCoreFromEngine bails before starting Phase 2 loadCoreBlock.
    const aborted = wrapWithPoolerLatency(db, 10);
    const abortedRefresh = await openclawCore.refreshCoreFromEngine(aborted.engine, 'default', null, {
      deadlineHit: () => true,
    });
    expect(abortedRefresh).toBeNull();
    expect(aborted.stats.corePagesStartedAt).toBeNull();
  });

  test('genuine over-ceiling timeout fails open, clears memo, and emits rate-limited sanitized warnings', async () => {
    let fakeNow = 1_000_000;
    let shouldTimeout = false;
    let shouldReturnNull = false;
    const warnings: string[] = [];

    const lane = openclawCore.createOpenClawCoreLane({
      timeoutMs: 2500,
      logger: { warn: (msg: string) => warnings.push(msg) },
      now: () => fakeNow,
      later: (_ms, fire) => {
        if (shouldTimeout) fire();
      },
      fetcher: async (_sid, memo) => {
        if (shouldTimeout) return new Promise<never>(() => {});
        if (shouldReturnNull) return null;
        return openclawCore.refreshCoreFromEngine(db, 'default', memo);
      },
    });

    // Warm the memo first.
    const secretUserText = 'sensitive-query-token-998877';
    const warmed = await lane.parts({
      sessionId: 'sess-private-abc',
      messages: [{ content: secretUserText }],
    });
    expect(warmed.failed).toBe(false);
    expect(warmed.coreText).toContain('Alice Example');
    expect(warnings).toEqual([]);

    // Non-timeout null failure must fail open without emitting a timeout warning.
    shouldReturnNull = true;
    const nullFail = await lane.parts({
      sessionId: 'sess-private-abc',
      messages: [{ content: secretUserText }],
    });
    expect(nullFail.failed).toBe(true);
    expect(nullFail.coreText).toBe('');
    expect(warnings).toEqual([]);
    shouldReturnNull = false;

    // Re-warm memo, then trigger three consecutive timeouts inside the cooldown window.
    expect((await lane.parts({ sessionId: 'sess-private-abc', messages: [] })).failed).toBe(false);

    shouldTimeout = true;
    const t1 = await lane.parts({
      sessionId: 'sess-private-abc',
      messages: [{ content: secretUserText }],
    });
    expect(t1.failed).toBe(true);
    expect(t1.coreText).toBe('');
    expect(t1.identity).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('2500ms');
    expect(warnings[0]).not.toContain(secretUserText);
    expect(warnings[0]).not.toContain('sess-private-abc');

    // Second and third timeouts within 60s cooldown are suppressed.
    fakeNow += 10_000;
    expect((await lane.parts({ sessionId: 'sess-private-abc', messages: [] })).failed).toBe(true);
    fakeNow += 10_000;
    expect((await lane.parts({ sessionId: 'sess-private-abc', messages: [] })).failed).toBe(true);
    expect(warnings).toHaveLength(1);

    // Past cooldown: next timeout emits a fresh warning noting suppressed timeouts.
    fakeNow += 60_000;
    expect((await lane.parts({ sessionId: 'sess-private-abc', messages: [] })).failed).toBe(true);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain('2 earlier timeouts suppressed');

    // A throwing logger must never break fail-open delivery.
    const throwingLane = openclawCore.createOpenClawCoreLane({
      timeoutMs: 2500,
      logger: {
        warn() {
          throw new Error('logger boom');
        },
      },
      later: (_ms, fire) => fire(),
      fetcher: () => new Promise<never>(() => {}),
    });
    const safeRes = await throwingLane.parts({ sessionId: 'sess-throw', messages: [] });
    expect(safeRes.failed).toBe(true);
    expect(safeRes.coreText).toBe('');
  });

  test('plugin register(api) wires api.logger.warn and dedicated >=2000ms ceiling end-to-end on stalling IPC', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-oc-core-timeout-'));
    const wsDir = join(root, 'workspace');
    const dataDir = join(root, 'pglite-data');
    const homeDir = join(root, 'gbrain-home');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(homeDir, '.gbrain'), { recursive: true });

    const sockPath = resolveSocketPath(dataDir);
    writeFileSync(ipcSecretPath(dataDir), 'synthetic-test-ipc-secret', { mode: 0o600 });
    writeFileSync(
      join(homeDir, '.gbrain', 'config.json'),
      JSON.stringify({ engine: 'pglite', database_path: dataDir, retrieval_reflex: false }),
    );

    const openSockets: Array<{ destroy(): void }> = [];
    const server = createServer((socket) => {
      // Hold connection open without responding so the core lane hits its timeout ceiling.
      openSockets.push(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, () => resolve());
    });

    try {
      await withEnv({ GBRAIN_HOME: homeDir }, async () => {
        const warnings: string[] = [];
        let factory: ((ctx?: { workspaceDir?: string }) => ContextEngine) | null = null;

        openclawPlugin.register({
          registerContextEngine(id, fn) {
            if (id === 'gbrain-context-engine') factory = fn;
          },
          pluginConfig: { workspaceDir: wsDir, promptCacheMode: 'legacy' },
          logger: { warn: (msg: string) => warnings.push(msg) },
        });
        expect(factory).not.toBeNull();

        const engine = factory!({ workspaceDir: wsDir });
        const t0 = performance.now();
        const res = await engine.assemble({
          sessionId: 'sess-e2e-timeout',
          sessionKey: 'agent:main:main',
          messages: [{ role: 'user', content: 'private-prompt-phrase-xyz' }],
        });
        const elapsedMs = performance.now() - t0;

        // gstack-timing-ok: verifies dedicated 2500ms core-lane timeout ceiling vs 600ms checkpoint poll on stalling IPC
        expect(elapsedMs).toBeGreaterThanOrEqual(2400);
        // gstack-timing-ok: confirms checkpoint poll stayed at 600ms rather than inheriting 2500ms
        expect(elapsedMs).toBeLessThan(4500);
        expect(res.messages).toHaveLength(1);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/core memory fetch timed out after \d+ms/i);
        expect(warnings[0]).not.toContain('private-prompt-phrase-xyz');
        expect(warnings[0]).not.toContain(wsDir);
      });
    } finally {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  test('server_budget IPC degradation from serve also surfaces rate-limited timeout warning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-oc-core-budget-'));
    const wsDir = join(root, 'workspace');
    const dataDir = join(root, 'pglite-data');
    const homeDir = join(root, 'gbrain-home');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(homeDir, '.gbrain'), { recursive: true });

    const sockPath = resolveSocketPath(dataDir);
    writeFileSync(ipcSecretPath(dataDir), 'synthetic-test-ipc-secret', { mode: 0o600 });
    writeFileSync(
      join(homeDir, '.gbrain', 'config.json'),
      JSON.stringify({ engine: 'pglite', database_path: dataDir, retrieval_reflex: false }),
    );

    const server = createServer((socket) => {
      socket.once('data', () => {
        socket.end(JSON.stringify({ ok: true, protocol: 2, block: null, degradedReason: 'server_budget' }) + '\n');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, () => resolve());
    });

    try {
      await withEnv({ GBRAIN_HOME: homeDir }, async () => {
        const warnings: string[] = [];
        const lane = openclawCore.createOpenClawCoreLane({
          workspaceDir: wsDir,
          timeoutMs: openclawCore.CORE_FETCH_TIMEOUT_MS,
          logger: { warn: (msg: string) => warnings.push(msg) },
        });
        const res = await lane.parts({ sessionId: 'sess-budget-1', messages: [] });
        expect(res.failed).toBe(true);
        expect(res.coreText).toBe('');
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/core memory fetch timed out/i);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
