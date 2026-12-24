/**
 * The facts drain scheduler and its stdio serve wiring (Foundations 2, Lane D).
 * Protects: a quiet resident serve drains within two ticks with zero commands;
 * sustained MCP traffic still drains every 30 minutes; shutdown aborts the
 * in-flight run before the engine closes; the owner's veto (delegated sync,
 * degraded engine) skips a tick; Postgres registers no timer; nothing is
 * written to stdout. A real PGLite + stub chat case covers the acceptance
 * path end to end (start serve, write after startup, restart with a backlog).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { runServe, type ServeOptions } from '../src/commands/serve.ts';
import { _resetStdoutRedirectForTests } from '../src/core/console-prefix.ts';
import { FACTS_DRAIN_MAX_GAP_MS, FACTS_DRAIN_TICK_MS, startFactsDrainScheduler } from '../src/core/facts/drain-scheduler.ts';
import { factsJobWillRun, signalFactsJobQueued } from '../src/core/facts/drain-signal.ts';
import { capabilitiesForEngineKind, type SqlEngineKind } from '../src/core/engine-capabilities.ts';
import type { FactsDrainRunResult } from '../src/core/facts/drain.ts';
import { __resetFactsDrainNoticesForTests, runFactsDrain } from '../src/core/facts/drain.ts';
import type { ChatResult } from '../src/core/ai/gateway.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';

const settle = () => new Promise<void>(r => setTimeout(r, 0));
// runServe's stdio path redirects console to stderr for the process; put it back after every test.
afterEach(() => _resetStdoutRedirectForTests());
const fakeResult = (owner: FactsDrainRunResult['owner']) => ({ owner, outcome: 'drained' } as FactsDrainRunResult);

function intervalStub() {
  const registered: Array<{ fn: () => unknown; ms: number; handle: { unrefCalled: boolean; unref(): void } }> = [];
  return {
    registered,
    setInterval: (fn: () => unknown, ms: number) => {
      const handle = { unrefCalled: false, unref() { this.unrefCalled = true; } };
      registered.push({ fn, ms, handle });
      return handle;
    },
    clearInterval: (h: unknown) => {
      const i = registered.findIndex(r => r.handle === h);
      if (i >= 0) registered.splice(i, 1);
    },
  };
}

describe('startFactsDrainScheduler', () => {
  test('quiet ticks run, busy ticks wait for the 30-minute gap, one run at a time', async () => {
    let clock = 0;
    let activity = 0;
    const runs: number[] = [];
    let release!: () => void;
    const timers = intervalStub();
    const s = startFactsDrainScheduler({ kind: 'pglite' } as BrainEngine, {
      owner: 'serve', now: () => clock, lastActivityAt: () => activity, ...timers,
      run: async () => { runs.push(clock); await new Promise<void>(r => { release = r; }); return fakeResult('serve'); },
    });
    expect(timers.registered.map(r => r.ms)).toEqual([FACTS_DRAIN_TICK_MS]);
    expect(timers.registered[0].handle.unrefCalled).toBe(true);
    clock = FACTS_DRAIN_TICK_MS; activity = clock - 1;
    expect(await s.tick()).toBeNull();
    clock += FACTS_DRAIN_TICK_MS;
    void s.tick();
    await settle();
    expect(runs).toEqual([2 * FACTS_DRAIN_TICK_MS]);
    expect(s.running).toBe(true);
    clock += FACTS_DRAIN_TICK_MS;
    expect(await s.tick()).toBeNull();
    release();
    await settle();
    clock += FACTS_DRAIN_TICK_MS; activity = clock;
    expect(await s.tick()).toBeNull();
    clock += FACTS_DRAIN_TICK_MS; activity = clock;
    void s.tick();
    await settle();
    expect(runs.length).toBe(2);
    expect(runs[1] - runs[0]).toBeGreaterThanOrEqual(FACTS_DRAIN_MAX_GAP_MS);
    release();
    await s.stop();
    expect(timers.registered).toEqual([]);
  });

  test('stop aborts the in-flight run; the owner veto skips a tick', async () => {
    let signal: AbortSignal | undefined;
    let veto = true;
    const s = startFactsDrainScheduler({ kind: 'pglite' } as BrainEngine, {
      owner: 'serve_http', ...intervalStub(), canRun: () => !veto,
      run: async (_e, o) => { signal = o.signal; await new Promise(r => o.signal.addEventListener('abort', r, { once: true })); return fakeResult('serve_http'); },
    });
    expect(await s.tick()).toBeNull();
    veto = false;
    void s.tick();
    await settle();
    expect(signal?.aborted).toBe(false);
    await s.stop();
    expect(signal?.aborted).toBe(true);
  });

  test('a Postgres engine registers no timer and never runs', async () => {
    const timers = intervalStub();
    let ran = false;
    const s = startFactsDrainScheduler({ kind: 'postgres' } as BrainEngine, { owner: 'serve', ...timers, run: async () => { ran = true; return fakeResult('serve'); } });
    expect(timers.registered).toEqual([]);
    expect(await s.tick()).toBeNull();
    expect(ran).toBe(false);
    expect((await runFactsDrain({ kind: 'postgres' } as BrainEngine, { owner: 'serve' })).outcome).toBe('not_applicable');
  });

  test('#12057: GBRAIN_SWEEP=0 registers no timer and never runs on PGLite', async () => {
    const timers = intervalStub();
    let ran = false;
    const s = startFactsDrainScheduler({ kind: 'pglite' } as BrainEngine, { owner: 'serve_http', env: { GBRAIN_SWEEP: '0' }, ...timers, run: async () => { ran = true; return fakeResult('serve_http'); } });
    expect(timers.registered).toEqual([]);
    expect(await s.tick()).toBeNull();
    await s.stop();
    expect(ran).toBe(false);
  });
});

describe('stdio serve wiring', () => {
  function harness(engine: BrainEngine, factsDrain: ServeOptions['factsDrain']) {
    const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
    const timers = intervalStub();
    const logs: string[] = [];
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(r => { resolveExit = r; });
    const opts: ServeOptions = {
      stdin: stdin as never, signals: new EventEmitter() as never, exit: code => resolveExit(code ?? 0), log: m => { logs.push(m); },
      startMcpServer: async () => {}, getParentPid: () => 1, probeWatchdog: () => true, mcpStdio: false, bootTimeoutMs: 0,
      setInterval: timers.setInterval, clearInterval: timers.clearInterval, sweepEnabled: false, eofDrainMs: 0, factsDrain,
    };
    return { stdin, timers, logs, exited, opts };
  }

  test('serve registers the drain timer, drains on the second quiet tick, re-arms on stdin data, and aborts it on shutdown', async () => {
    let calls = 0;
    let signal: AbortSignal | undefined;
    const engine = { kind: 'pglite', disconnect: async () => {} } as unknown as BrainEngine;
    const h = harness(engine, { run: async (_e, o) => { calls++; signal = o.signal; expect(o.owner).toBe('serve'); return fakeResult('serve'); } });
    await runServe(engine, [], h.opts);
    _resetStdoutRedirectForTests();
    expect(h.timers.registered.map(r => r.ms)).toEqual([FACTS_DRAIN_TICK_MS]);
    const tick = h.timers.registered[0].fn;
    await tick();
    expect(calls).toBe(0);
    await tick();
    expect(calls).toBe(1);
    h.stdin.emit('data', Buffer.from('{}'));
    await tick();
    expect(calls).toBe(1);
    h.stdin.emit('end');
    expect(await h.exited).toBe(0);
    expect(signal?.aborted).toBe(true);
    expect(h.timers.registered).toEqual([]);
  });

  test('factsDrain: false and a Postgres engine install nothing', async () => {
    for (const [kind, drain] of [['pglite', false], ['postgres', { run: async () => fakeResult('serve') }]] as const) {
      const engine = { kind, disconnect: async () => {} } as unknown as BrainEngine;
      const h = harness(engine, drain);
      await runServe(engine, [], h.opts);
      _resetStdoutRedirectForTests();
      expect({ kind, timers: h.timers.registered.filter(t => t.ms === FACTS_DRAIN_TICK_MS) }).toEqual({ kind, timers: [] });
      h.stdin.emit('end'); await h.exited;
    }
  });

  test('#12057: stdio serve honors GBRAIN_SWEEP=0 and installs no facts drain timer', async () => {
    let calls = 0;
    const engine = { kind: 'pglite', disconnect: async () => {} } as unknown as BrainEngine;
    const h = harness(engine, { run: async () => { calls++; return fakeResult('serve'); } });
    await withEnv({ GBRAIN_SWEEP: '0' }, async () => {
      await runServe(engine, [], h.opts);
      _resetStdoutRedirectForTests();
      expect(h.timers.registered).toEqual([]);
      h.stdin.emit('end');
      expect(await h.exited).toBe(0);
    });
    expect(calls).toBe(0);
  });
});

describe('#13122: a job queued in this process is drained soon', () => {
  const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
  const until = async (done: () => boolean) => { while (!done()) await wait(2); };
  const start = (over: Partial<Parameters<typeof startFactsDrainScheduler>[1]> = {}, kind: SqlEngineKind = 'pglite') => {
    const runs: unknown[] = [];
    const lock = new AsyncLocalStorage<string>();
    const engine = { kind, capabilities: capabilitiesForEngineKind(kind) } as unknown as BrainEngine;
    const s = startFactsDrainScheduler(engine, {
      owner: 'serve', nudgeMs: 5, ...intervalStub(), lastActivityAt: () => Number.MAX_SAFE_INTEGER,
      run: async () => { runs.push(lock.getStore() ?? null); return fakeResult('serve'); }, ...over,
    });
    return { s, runs, lock, signal: () => signalFactsJobQueued(engine), engine };
  };

  test('a burst of signals starts one run, outside the async context of the sync that queued the jobs', async () => {
    const { s, runs, lock, signal } = start();
    lock.run('worktree-lock', () => { signal(); signal(); });
    await until(() => runs.length > 0);
    await wait(40);
    expect(runs).toEqual([null]);
    signal();
    await until(() => runs.length > 1);
    expect(runs).toEqual([null, null]);
    await s.stop();
  });

  test('a vetoed nudge waits for the veto to clear', async () => {
    let syncRunning = true;
    let vetoed = 0;
    const { s, runs, signal } = start({ canRun: () => { if (syncRunning) vetoed++; return !syncRunning; } });
    signal();
    await until(() => vetoed > 1);
    expect(runs).toEqual([]);
    syncRunning = false;
    await until(() => runs.length > 0);
    expect(runs).toEqual([null]);
    await s.stop();
  });

  test('stop cancels a pending nudge; Postgres and GBRAIN_SWEEP=0 never run one', async () => {
    const stopped = start();
    stopped.signal();
    await stopped.s.stop();
    stopped.signal();
    const pg = start({}, 'postgres');
    const off = start({ env: { GBRAIN_SWEEP: '0' } });
    pg.signal();
    off.signal();
    await wait(60);
    expect([stopped.runs, pg.runs, off.runs]).toEqual([[], [], []]);
    expect([factsJobWillRun(stopped.engine), factsJobWillRun(off.engine)]).toEqual([true, false]);
    await pg.s.stop();
    await off.s.stop();
  });

  test('a signal wakes only its own brain, and one from a transaction engine reaches the root engine', async () => {
    const a = start();
    const b = start();
    signalFactsJobQueued(Object.create(a.engine) as BrainEngine);
    await until(() => a.runs.length > 0);
    await wait(40);
    expect([a.runs, b.runs]).toEqual([[null], []]);
    await a.s.stop();
    await b.s.stop();
  });
});

describe('acceptance: a resident serve on a real PGLite brain', () => {
  let engine: PGLiteEngine;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-serve-drain-'));
  const KEYS = { ANTHROPIC_API_KEY: 'sk-test-drain', OPENAI_API_KEY: 'sk-test-drain' };
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
  afterAll(async () => { __setChatTransportForTests(null); resetGateway(); __resetFactsDrainNoticesForTests(); await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });
  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.setConfig('version', String(LATEST_VERSION));
    await engine.setConfig('facts.extraction_model', 'anthropic:claude-sonnet-4-6');
    __resetFactsDrainNoticesForTests();
    configureGateway({ embedding_disabled: true, env: KEYS } as never);
    // #5275: an exact repeat with no resolved entity is a duplicate, so each extraction yields a distinct claim.
    let extraction = 0;
    __setChatTransportForTests(async () => ({ text: JSON.stringify({ facts: [{ fact: `Acme Example shipped the beta in 2026 (extraction ${++extraction})`, kind: 'fact', entity: 'companies/acme-example', confidence: 0.9, notability: 'high' }] }),
      blocks: [], stopReason: 'end', model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
      usage: { input_tokens: 900, output_tokens: 120, cache_read_tokens: 0, cache_creation_tokens: 0 } } as ChatResult));
  });

  async function write(slug: string) {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Acme Example shipped the beta in 2026. ${'A substantive project record. '.repeat(6)}`, timeline: '', frontmatter: {} } as never);
    await new MinionQueue(engine).add('facts-absorb', { slug, sourceId: 'default', source: 'mcp:put_page', notabilityFilter: 'all', visibility: 'private' });
  }
  const facts = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM facts'))[0].n);

  test('pages written after startup are extracted within two ticks; a restart drains the backlog', () => withEnv({ GBRAIN_HOME: home, ...KEYS }, async () => {
    const view = Object.create(engine, { disconnect: { value: async () => {} } }) as BrainEngine;
    const boot = async () => {
      const stdin = new EventEmitter();
      const timers = intervalStub();
      let resolveExit!: (n: number) => void;
      const exited = new Promise<number>(r => { resolveExit = r; });
      await runServe(view, [], { stdin: stdin as never, signals: new EventEmitter() as never, exit: c => resolveExit(c ?? 0), log: () => {},
        startMcpServer: async () => {}, getParentPid: () => 1, probeWatchdog: () => true, mcpStdio: false, bootTimeoutMs: 0,
        setInterval: timers.setInterval, clearInterval: timers.clearInterval, sweepEnabled: false, eofDrainMs: 0 });
      _resetStdoutRedirectForTests();
      const tick = async () => { timers.registered.find(r => r.ms === FACTS_DRAIN_TICK_MS)!.fn(); for (let i = 0; i < 400 && (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE name='facts-absorb' AND status IN ('waiting','active')"))[0].n > 0; i++) await new Promise(r => setTimeout(r, 10)); };
      return { stdin, tick, exited };
    };
    const first = await boot();
    await write('notes/after-startup-1');
    await write('notes/after-startup-2');
    expect(await facts()).toBe(0);
    await first.tick();
    await first.tick();
    await new Promise(r => setTimeout(r, 50));
    expect(await facts()).toBe(2);
    await write('notes/backlog-1');
    first.stdin.emit('end'); await first.exited;
    const second = await boot();
    await second.tick();
    await second.tick();
    await new Promise(r => setTimeout(r, 50));
    expect(await facts()).toBe(3);
    second.stdin.emit('end'); await second.exited;
  }), 60_000);
});
