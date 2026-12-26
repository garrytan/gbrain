/**
 * GST-6295: deterministic regression suite for the teardown race between an
 * exiting stdio `gbrain serve` MCP child process and post-ticket
 * `gbrain transcripts archive run` on PGLite.
 *
 * Covers both sides of the race:
 *   1. `gbrain serve` teardown: unified stdio shutdown (in-flight RPC drain not
 *      short-circuited by duplicate server.ts listeners), clean SIGTERM
 *      disconnect + lock removal, fast parent-PID watchdog, and bounded forced
 *      exit without stacking a second stdout-drain wait while holding the lock.
 *   2. PGLite lock acquisition / `transcripts archive run`: waiting cleanly for
 *      a closing or exiting `gbrain serve` with bounded adaptive backoff while
 *      preserving fast-fail and strict mutual exclusion against a genuinely
 *      live, non-closing `gbrain serve`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { acquireLock, LiveServeLockError, readMetadata, releaseLock, type LockHandle } from '../src/core/pglite-lock.ts';
import { markPgliteClosing, registerPgliteClosingMarker, withPgliteClosingWaitCap } from '../src/core/pglite-lifecycle.ts';
import { ENGINE_ROOT } from '../src/core/engine-root.ts';
import { DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS, liveServeWaitMsForCliCommand, MAX_LIVE_SERVE_WAIT_MS, resolveLiveServeWaitMs, retryOnLiveServeLock } from '../src/core/engine-connect.ts';
import { BrainRegistry, __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { PARENT_WATCHDOG_INTERVAL_MS, readLiveParentPid, probeWatchdogAvailable } from '../src/mcp/stdio-lifecycle.ts';
import { runServe } from '../src/commands/serve.ts';
import { _resetStdoutRedirectForTests } from '../src/core/console-prefix.ts';
import { __resetDelegatedSyncForTests } from '../src/core/serve-sync-runner.ts';
import { setKeywordTimeoutReruns } from '../src/core/postgres-engine/keyword-timeout-cache.ts';
import { registerCleanup } from '../src/core/process-cleanup.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import type { BrainEngine } from '../src/core/engine.ts';

function recallTextViaCli(home: string, query: string): string {
  const res = Bun.spawnSync([process.execPath, '--no-env-file', CLI, 'recall', query, '--json'], {
    env: isolatedEnv(home),
    cwd: home,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (res.exitCode !== 0) {
    throw new Error(`gbrain recall failed (${res.exitCode}): ${res.stderr.toString()}`);
  }
  return res.stdout.toString();
}

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const LOCK_FIXTURE = resolve(import.meta.dir, 'fixtures/pglite-lock-process.ts');

const roots: string[] = [];
const children: Bun.Subprocess[] = [];
const locks: LockHandle[] = [];

const __realConsoleLog = console.log;
const __realConsoleInfo = console.info;
const __realConsoleDebug = console.debug;

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-gst6295-'));
  roots.push(dir);
  return dir;
}

function isolatedEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    GBRAIN_HOME: home,
    TZ: 'UTC',
    ...extra,
  };
}

function initPgliteBrain(home: string): string {
  const res = Bun.spawnSync([process.execPath, '--no-env-file', CLI, 'init', '--pglite', '--no-embedding'], {
    env: isolatedEnv(home),
    cwd: home,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (res.exitCode !== 0) {
    throw new Error(`gbrain init failed (${res.exitCode}): ${res.stderr.toString()}`);
  }
  const cfg = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as { database_path: string };
  return cfg.database_path;
}

function spawnServe(home: string, extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, '--no-env-file', CLI, 'serve', '--surface', 'starter', '--advertise', 'verbs'], {
    env: isolatedEnv(home, extraEnv),
    cwd: home,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  children.push(proc);
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const readLine = async (timeoutMs = 30_000): Promise<string | null> => {
    const deadline = performance.now() + timeoutMs;
    while (!buf.includes('\n')) {
      const left = deadline - performance.now();
      if (left <= 0) throw new Error('timed out waiting for MCP JSON-RPC line');
      const chunk = await Promise.race([
        reader.read(),
        Bun.sleep(left).then(() => ({ timeout: true as const })),
      ]);
      if ('timeout' in chunk) throw new Error('timed out waiting for MCP JSON-RPC line');
      if (chunk.done) return buf.length > 0 ? buf : null;
      buf += decoder.decode(chunk.value);
    }
    const idx = buf.indexOf('\n');
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    return line;
  };
  const send = (msg: object) => {
    proc.stdin.write(JSON.stringify(msg) + '\n');
  };
  const handshake = async () => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gst6295-test', version: '1' } } });
    const initLine = await readLine();
    expect(initLine).toContain('"id":1');
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  };
  return { proc, send, readLine, handshake };
}

afterEach(async () => {
  console.log = __realConsoleLog;
  console.info = __realConsoleInfo;
  console.debug = __realConsoleDebug;
  _resetStdoutRedirectForTests();
  __resetDelegatedSyncForTests();
  __resetMountedBrainForTests();
  setKeywordTimeoutReruns(false);
  for (const lock of locks.splice(0)) await releaseLock(lock).catch(() => {});
  for (const child of children.splice(0)) {
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
    }
    await child.exited.catch(() => {});
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('GST-6295: gbrain serve teardown vs transcripts archive run race', () => {
  test('transcripts archive run succeeds instead of hitting pglite_busy while exiting gbrain serve releases the lock', async () => {
    const home = makeTempHome();
    const dataDir = initPgliteBrain(home);
    const serve = spawnServe(home);
    await serve.handshake();

    serve.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'remember', arguments: { fact: 'Alpha gateway listens on port 8443', provenance: 'gst6295-test' } },
    });
    const rememberLine = await serve.readLine();
    expect(rememberLine).toContain('"id":2');

    // Start transcripts archive run right as the coding CLI begins tearing down
    // gbrain serve: close stdin 800ms after spawning archive so archive enters
    // acquireLock while serve is still live/exiting (deterministic race).
    const arch = Bun.spawn(
      [process.execPath, '--no-env-file', CLI, 'transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json'],
      { env: isolatedEnv(home), cwd: home, stdout: 'pipe', stderr: 'pipe' },
    );
    children.push(arch);

    // Hold serve open well past cold Bun startup (~730ms) so archive run
    // deterministically enters acquireLock while serve still holds the lock.
    await Bun.sleep(2_000);
    serve.proc.stdin.end();

    const [serveCode, archCode, archOut, archErr] = await Promise.all([
      serve.proc.exited,
      arch.exited,
      new Response(arch.stdout).text(),
      new Response(arch.stderr).text(),
    ]);

    expect(serveCode).toBe(0);
    expect({ archCode, archErr }).toEqual({ archCode: 0, archErr: expect.any(String) });
    expect(archErr).not.toContain('pglite_busy');
    const doc = JSON.parse(archOut) as { mode: string; enabled: boolean };
    expect(doc.mode).toBe('run');
    expect(doc.enabled).toBe(true);

    // Verify the write committed before lock release survived cleanly and the lock is free.
    expect(existsSync(join(dataDir, '.gbrain-lock'))).toBe(false);
    expect(recallTextViaCli(home, '8443')).toContain('8443');
  }, 60_000);

  test('SIGTERM on stdio gbrain serve runs graceful disconnect, removes .gbrain-lock, and unblocks transcripts archive run', async () => {
    const home = makeTempHome();
    const dataDir = initPgliteBrain(home);
    const serve = spawnServe(home);
    await serve.handshake();

    serve.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'remember', arguments: { fact: 'Beta worker uses queue-07', provenance: 'gst6295-sigterm' } },
    });
    expect(await serve.readLine()).toContain('"id":2');
    expect(existsSync(join(dataDir, '.gbrain-lock'))).toBe(true);

    serve.proc.kill('SIGTERM');
    const [serveCode, serveErr] = await Promise.all([
      serve.proc.exited,
      new Response(serve.proc.stderr).text(),
    ]);

    // Graceful disconnect removes .gbrain-lock cleanly instead of process-cleanup
    // killing the process mid-disconnect with exit 143 and leaving .gbrain-lock behind.
    expect(serveCode).toBe(0);
    expect(serveErr).toContain('graceful exit (SIGTERM)');
    expect(existsSync(join(dataDir, '.gbrain-lock'))).toBe(false);

    const arch = Bun.spawn(
      [process.execPath, '--no-env-file', CLI, 'transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json'],
      { env: isolatedEnv(home), cwd: home, stdout: 'pipe', stderr: 'pipe' },
    );
    children.push(arch);
    const [archCode, archErr] = await Promise.all([arch.exited, new Response(arch.stderr).text()]);
    expect({ archCode, archErr }).toEqual({ archCode: 0, archErr: expect.any(String) });
  }, 60_000);

  test('stdin EOF immediately after an MCP tool call drains the in-flight RPC before disconnecting (unified shutdown)', async () => {
    const home = makeTempHome();
    const dataDir = initPgliteBrain(home);
    const serve = spawnServe(home);
    await serve.handshake();

    // Complete one RPC first so deferred bootEngineDependents() has finished
    // before we close stdin (where duplicate server.ts listeners used to race).
    serve.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(await serve.readLine()).toContain('"id":2');
    await Bun.sleep(150);

    // Send a write RPC and immediately close stdin without waiting for the reply.
    serve.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'remember', arguments: { fact: 'Gamma service timeout is 4200ms', provenance: 'gst6295-eof' } },
    });
    serve.proc.stdin.end();

    const replyLine = await serve.readLine(15_000);
    const [serveCode, serveErr] = await Promise.all([
      serve.proc.exited,
      new Response(serve.proc.stderr).text(),
    ]);

    expect(serveCode).toBe(0);
    expect(replyLine).not.toBeNull();
    expect(replyLine).toContain('"id":3');
    expect(serveErr).toContain('graceful exit (stdin-');
    expect(serveErr).not.toContain('[gbrain-serve] shutdown:');
    expect(existsSync(join(dataDir, '.gbrain-lock'))).toBe(false);

    expect(recallTextViaCli(home, '4200ms')).toContain('4200ms');
  }, 60_000);

  test('genuinely live non-closing gbrain serve still refuses with pglite_busy (mutual exclusion intact)', async () => {
    const home = makeTempHome();
    const dataDir = initPgliteBrain(home);
    const serve = spawnServe(home);
    await serve.handshake();

    // Default acquireLock fails fast against a live non-closing serve.
    const t0 = performance.now();
    await expect(acquireLock(dataDir, { timeoutMs: 4_000 })).rejects.toBeInstanceOf(LiveServeLockError);
    // gstack-timing-ok: verifies fast-fail (<1s vs 5s timeout) is preserved for a live non-closing serve
    expect(performance.now() - t0).toBeLessThan(1_000);

    // transcripts archive run honors bounded wait and refuses with pglite_busy when serve never exits.
    const arch = Bun.spawn(
      [process.execPath, '--no-env-file', CLI, 'transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json'],
      { env: isolatedEnv(home, { GBRAIN_SERVE_TEARDOWN_WAIT_MS: '300' }), cwd: home, stdout: 'pipe', stderr: 'pipe' },
    );
    children.push(arch);
    const [archCode, archOut, archErr] = await Promise.all([
      arch.exited,
      new Response(arch.stdout).text(),
      new Response(arch.stderr).text(),
    ]);
    expect(archCode).not.toBe(0);
    expect(archOut + archErr).toContain('pglite_busy');

    serve.proc.stdin.end();
    await serve.proc.exited;
  }, 60_000);

  test('parent-PID watchdog cadence uses 1s on Linux /proc and 5s on ps fallback', () => {
    if (process.platform === 'linux') {
      expect(PARENT_WATCHDOG_INTERVAL_MS).toBe(1_000);
      expect(probeWatchdogAvailable('linux')).toBe(true);
      expect(readLiveParentPid('linux')).toBe(process.ppid);
    } else {
      expect(PARENT_WATCHDOG_INTERVAL_MS).toBe(5_000);
    }
  });

  test('already-ended stdin with eofDrainMs=0 defers shutdown so callers avoid const-TDZ ReferenceError', async () => {
    const { installStdioShutdownTriggers } = await import('../src/mcp/stdio-lifecycle.ts');
    const stdin = Object.assign(new EventEmitter(), { isTTY: false, readableEnded: true });
    const reasons: string[] = [];
    let stopCalls = 0;
    const triggers = installStdioShutdownTriggers(
      {
        stdin: stdin as never,
        signals: new EventEmitter() as never,
        exit: () => {},
        log: () => {},
        setInterval: () => 0 as never,
        clearInterval: () => {},
        getParentPid: () => 1,
        probeWatchdog: () => false,
      },
      {
        beginShutdown: (reason) => {
          triggers.stopWatchdog();
          stopCalls++;
          reasons.push(reason);
        },
        isShuttingDown: () => reasons.length > 0,
        pendingRpcs: () => 0,
        eofDrainMs: 0,
        mcpStdio: false,
      },
    );
    expect(reasons).toEqual([]);
    await new Promise<void>((r) => queueMicrotask(r));
    expect(reasons).toEqual(['stdin-closed']);
    expect(stopCalls).toBe(1);
  });

  test('hung pre-disconnect MCP cleanup yields under sub-budget so engine.disconnect() still runs', async () => {
    const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
    const handlers = new Map<string, Array<() => void>>();
    const signals = {
      on(sig: string, fn: () => void) {
        const list = handlers.get(sig) ?? [];
        list.push(fn);
        handlers.set(sig, list);
        return signals;
      },
      emit(sig: string) {
        for (const fn of handlers.get(sig) ?? []) fn();
      },
    };
    let disconnected = false;
    let resolveExit!: (info: { code: number; forced: boolean }) => void;
    const exited = new Promise<{ code: number; forced: boolean }>((r) => { resolveExit = r; });
    const engine = {
      kind: 'pglite' as const,
      disconnect: async () => { disconnected = true; },
    };
    await runServe(engine as unknown as BrainEngine, [], {
      stdin: stdin as never,
      signals: signals as never,
      exit: (code) => resolveExit({ code: code ?? 0, forced: false }),
      forceExit: (code) => resolveExit({ code: code ?? 0, forced: true }),
      log: () => {},
      cleanupDeadlineMs: 400,
      eofDrainMs: 0,
      getParentPid: () => 1,
      probeWatchdog: () => false,
      startMcpServer: async (_eng, _srvOpts) => {
        _srvOpts?.lifecycle?.onShutdown(() => new Promise<void>(() => {}));
      },
    });
    signals.emit('SIGTERM');
    const res = await exited;
    expect(disconnected).toBe(true);
    expect(res).toEqual({ code: 0, forced: false });
  }, 10_000);

  test('parent watchdog joins an active stdin-EOF drain instead of interrupting a pending RPC', async () => {
    const { installStdioShutdownTriggers } = await import('../src/mcp/stdio-lifecycle.ts');
    const stdin = Object.assign(new EventEmitter(), { isTTY: false });
    let pending = 1;
    let ppid = 9001;
    const ticks: Array<() => void> = [];
    const shutdowns: string[] = [];
    installStdioShutdownTriggers(
      {
        stdin: stdin as never,
        signals: new EventEmitter() as never,
        exit: () => {},
        log: () => {},
        setInterval: (fn) => { ticks.push(fn); return 1 as never; },
        clearInterval: () => {},
        getParentPid: () => ppid,
        probeWatchdog: () => true,
      },
      {
        beginShutdown: (reason) => { shutdowns.push(reason); },
        isShuttingDown: () => shutdowns.length > 0,
        pendingRpcs: () => pending,
        eofDrainMs: 2_000,
        mcpStdio: false,
      },
    );
    stdin.emit('end');
    await Bun.sleep(20);
    ppid = 1;
    ticks[0]?.();
    await Bun.sleep(50);
    expect(shutdowns).toEqual([]);
    pending = 0;
    const dl = Date.now() + 2_000;
    while (shutdowns.length === 0 && Date.now() < dl) await Bun.sleep(15);
    expect(shutdowns).toEqual(['stdin-end']);
  });

  test('drainRegisteredCleanups pops callbacks so a subsequent drain does not double-run them', async () => {
    const { registerCleanup, drainRegisteredCleanups } = await import('../src/core/process-cleanup.ts');
    let runs = 0;
    registerCleanup('gst6295-once', async () => { runs++; });
    await drainRegisteredCleanups();
    await drainRegisteredCleanups();
    expect(runs).toBe(1);
  });

  test('cleanup deadline expiry does not wait an extra stdout-drain window while lock is still held', async () => {
    const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
    const logs: string[] = [];
    const handlers = new Map<string, Array<() => void>>();
    const signals = {
      on(sig: string, fn: () => void) {
        const list = handlers.get(sig) ?? [];
        list.push(fn);
        handlers.set(sig, list);
        return signals;
      },
      emit(sig: string) {
        for (const fn of handlers.get(sig) ?? []) fn();
      },
    };
    // Simulate a wedged stdout stream whose end() callback never fires (like a dead reader).
    const stuckStdout = Object.assign(new PassThrough(), { end: () => stuckStdout });
    let resolveExit!: (info: { code: number; at: number; forced: boolean }) => void;
    const exited = new Promise<{ code: number; at: number; forced: boolean }>((r) => { resolveExit = r; });
    const wedgedEngine = {
      kind: 'pglite' as const,
      disconnect: () => new Promise<void>(() => {}),
    };
    const { exitAfterStdoutDrains } = await import('../src/mcp/stdio-lifecycle.ts');
    const slowExit = exitAfterStdoutDrains((code) => resolveExit({ code: code ?? 0, at: performance.now(), forced: false }), stuckStdout as never, 4_000);

    await runServe(wedgedEngine as unknown as BrainEngine, [], {
      stdin: stdin as never,
      signals: signals as never,
      exit: slowExit,
      forceExit: (code) => resolveExit({ code: code ?? 0, at: performance.now(), forced: true }),
      cleanupDeadlineMs: 200,
      log: (m) => logs.push(m),
      startMcpServer: async () => {},
      getParentPid: () => 1,
      setInterval: () => 0,
      clearInterval: () => {},
      probeWatchdog: () => false,
      sweepEnabled: false,
      factsDrain: false,
      mcpLogPrune: false,
    });
    const t0 = performance.now();
    signals.emit('SIGTERM');
    const res = await exited;
    expect(res.code).toBe(0);
    expect(res.forced).toBe(true);
    expect(logs.some((l) => l.includes('cleanup deadline'))).toBe(true);
    // gstack-timing-ok: verifies cleanup deadline (200ms) bypasses slowExit's 4000ms stdout drain
    expect(res.at - t0).toBeLessThan(1_500);
  }, 15_000);

  test('closing marker lets acquireLock wait cleanly for an exiting serve, while stale/mismatched markers still fail fast', async () => {
    const dir = makeTempHome();
    const dataDir = join(dir, 'closing-race.pglite');
    mkdirSync(dataDir, { recursive: true });

    // Hold a real kernel lock in a child process wearing subcommand='serve'.
    const readyFile = join(dir, 'held.flag');
    const holder = Bun.spawn(
      [process.execPath, '--no-env-file', LOCK_FIXTURE, dataDir, readyFile, 'serve'],
      { env: isolatedEnv(dir), cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    );
    children.push(holder);
    const readyDeadline = Date.now() + 10_000;
    while (!existsSync(readyFile)) {
      if (Date.now() > readyDeadline) throw new Error('lock holder exited before ready');
      await Bun.sleep(20);
    }

    const lockDir = join(dataDir, '.gbrain-lock');
    const meta = readMetadata(lockDir)!;
    expect(meta.subcommand).toBe('serve');
    expect(meta.owner_token).toBeTruthy();

    // 1. Mismatched owner_token closing marker is ignored -> still fails fast with LiveServeLockError.
    writeFileSync(
      join(lockDir, 'closing'),
      JSON.stringify({ pid: meta.pid, owner_token: 'wrong-token', closing_at: Date.now() }),
    );
    const tBad = performance.now();
    await expect(acquireLock(dataDir, { timeoutMs: 4_000 })).rejects.toBeInstanceOf(LiveServeLockError);
    // gstack-timing-ok: verifies mismatched closing marker still fails fast (<1s vs 5s timeout)
    expect(performance.now() - tBad).toBeLessThan(1_000);

    // 2. Stale closing marker (>40s old) is ignored -> still fails fast with LiveServeLockError.
    writeFileSync(
      join(lockDir, 'closing'),
      JSON.stringify({ pid: meta.pid, owner_token: meta.owner_token, closing_at: Date.now() - 60_000 }),
    );
    const tStale = performance.now();
    await expect(acquireLock(dataDir, { timeoutMs: 4_000 })).rejects.toBeInstanceOf(LiveServeLockError);
    // gstack-timing-ok: verifies stale closing marker still fails fast (<1s vs 5s timeout)
    expect(performance.now() - tStale).toBeLessThan(1_000);

    // 3. Fresh owner-matched closing marker with closingCap=0 (--no-retry-connect / wait=0) fails fast.
    writeFileSync(
      join(lockDir, 'closing'),
      JSON.stringify({ pid: meta.pid, owner_token: meta.owner_token, closing_at: Date.now() }),
    );
    const tCap0 = performance.now();
    await expect(acquireLock(dataDir, withPgliteClosingWaitCap({ timeoutMs: 4_000 }, 0))).rejects.toBeInstanceOf(LiveServeLockError);
    // gstack-timing-ok: verifies explicit closingWaitCap=0 bypasses closing wait (<1s vs 4s timeout)
    expect(performance.now() - tCap0).toBeLessThan(1_000);

    // 4. Fresh owner-matched closing marker with closingCap=200 stops waiting at ~200ms instead of 4s/30s.
    const tCap200 = performance.now();
    await expect(acquireLock(dataDir, withPgliteClosingWaitCap({ timeoutMs: 4_000 }, 200))).rejects.toBeInstanceOf(LiveServeLockError);
    // gstack-timing-ok: verifies explicit closingWaitCap=200 caps closing wait well below 4s timeout
    expect(performance.now() - tCap200).toBeLessThan(1_500);

    // 4b. Mounted PGLite brain via BrainRegistry.getBrain forwards closingWaitCapMs=0 cleanly (no 6s default cap overshoot).
    const mountReg = new BrainRegistry([{ id: 'mount-a', path: dir, engine: 'pglite', database_path: dataDir, enabled: true }]);
    const tMount = performance.now();
    await expect(mountReg.getBrain('mount-a', { closingWaitCapMs: 0 })).rejects.toBeInstanceOf(LiveServeLockError);
    // gstack-timing-ok: verifies mounted PGLite brain honors closingWaitCapMs=0 (<1.5s vs 6s default cap)
    expect(performance.now() - tMount).toBeLessThan(1_500);

    // 5. Fresh owner-matched closing marker (default cap) -> acquireLock waits cleanly until holder releases.
    const acquirePromise = acquireLock(dataDir, { timeoutMs: 4_000 });
    await Bun.sleep(250);
    holder.stdin.write('release\n');
    holder.stdin.end();
    const acquired = await acquirePromise;
    locks.push(acquired);
    expect(acquired.acquired).toBe(true);
    // Acquired lock cleared any leftover closing marker and registered its own closing marker hook.
    expect(existsSync(join(lockDir, 'closing'))).toBe(false);
    markPgliteClosing(acquired);
    expect(existsSync(join(lockDir, 'closing'))).toBe(true);
    await releaseLock(acquired);
    locks.pop();
    await holder.exited;
  }, 30_000);

  test('runMaintenanceSweep aborts promptly when AbortSignal fires during shutdown', async () => {
    const controller = new AbortController();
    controller.abort();
    const fakeEngine = {
      kind: 'pglite' as const,
      getConfig: async () => null,
      listPages: async () => { throw new Error('should not query after abort'); },
    };
    const res = await runMaintenanceSweep(fakeEngine as unknown as BrainEngine, {
      budgetMs: 4_000,
      signal: controller.signal,
    });
    expect(res.corpusIngested).toBe(0);
    expect(res.factsReconciled).toBe(0);
    expect(res.linksExtracted).toBe(0);
    expect(res.skipped.some((s) => s.reason.startsWith('budget_exhausted'))).toBe(true);
  });

  test('engine-connect helpers bound liveServeWaitMs cleanly and unwrap ENGINE_ROOT for closing markers', async () => {
    expect(resolveLiveServeWaitMs(DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS, {})).toBe(DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS);
    expect(resolveLiveServeWaitMs(DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS, { GBRAIN_SERVE_TEARDOWN_WAIT_MS: '0' })).toBe(0);
    expect(resolveLiveServeWaitMs(DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS, { GBRAIN_SERVE_TEARDOWN_WAIT_MS: '250' })).toBe(250);
    expect(resolveLiveServeWaitMs(DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS, { GBRAIN_SERVE_TEARDOWN_WAIT_MS: '999999' })).toBe(MAX_LIVE_SERVE_WAIT_MS);
    expect(resolveLiveServeWaitMs(DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS, { GBRAIN_SERVE_TEARDOWN_WAIT_MS: 'bad' })).toBe(DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS);
    expect(liveServeWaitMsForCliCommand('transcripts', ['archive', 'run'], {})).toBe(DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS);
    expect(liveServeWaitMsForCliCommand('transcripts', ['archive', 'run'], { GBRAIN_SERVE_TEARDOWN_WAIT_MS: '0' })).toBe(0);
    expect(liveServeWaitMsForCliCommand('search', ['hello'], {})).toBeUndefined();

    // retryOnLiveServeLock recovers when serve releases and passes decreasing remaining budget.
    const budgets: number[] = [];
    let calls = 0;
    const val = await retryOnLiveServeLock(async (remaining) => {
      budgets.push(remaining);
      if (++calls < 3) throw new LiveServeLockError('busy', { pid: 4242, transport: 'stdio' });
      return 'connected';
    }, 1_000);
    expect(val).toBe('connected');
    expect(calls).toBe(3);
    expect(budgets[0]).toBeGreaterThanOrEqual(budgets[1]!);

    // Non-LiveServeLockError propagates immediately without retrying.
    let otherCalls = 0;
    await expect(retryOnLiveServeLock(async () => {
      otherCalls++;
      throw new Error('unrelated failure');
    }, 1_000)).rejects.toThrow('unrelated failure');
    expect(otherCalls).toBe(1);

    // Non-finite waitMs (NaN) fails fast instead of looping indefinitely.
    let nanCalls = 0;
    await expect(retryOnLiveServeLock(async () => {
      nanCalls++;
      throw new LiveServeLockError('busy', { pid: 4242, transport: 'stdio' });
    }, Number.NaN)).rejects.toBeInstanceOf(LiveServeLockError);
    expect(nanCalls).toBe(1);
    expect(resolveLiveServeWaitMs(Number.NaN, {})).toBe(0);

    // markPgliteClosing unwraps ENGINE_ROOT wrappers (e.g. degraded/proxied engines).
    let marked = 0;
    const rootEngine = {};
    registerPgliteClosingMarker(rootEngine, () => { marked++; });
    const wrapper = { [ENGINE_ROOT]: rootEngine };
    markPgliteClosing(wrapper);
    expect(marked).toBe(1);
  });

  test('disconnect failure and SIGPIPE invoke forceExit directly while clean disconnect invokes graceful exit', async () => {
    const runCase = async (mode: 'clean' | 'disconnect-error' | 'sigpipe') => {
      const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
      const handlers = new Map<string, Array<() => void>>();
      const signals = {
        on(sig: string, fn: () => void) {
          const list = handlers.get(sig) ?? [];
          list.push(fn);
          handlers.set(sig, list);
          return signals;
        },
        emit(sig: string) {
          for (const fn of handlers.get(sig) ?? []) fn();
        },
      };
      let resolveExit!: (via: 'exit' | 'forceExit') => void;
      const done = new Promise<'exit' | 'forceExit'>((r) => { resolveExit = r; });
      const engine = {
        kind: 'pglite' as const,
        disconnect: async () => { if (mode === 'disconnect-error') throw new Error('close failed'); },
      };
      await runServe(engine as unknown as BrainEngine, [], {
        stdin: stdin as never,
        signals: signals as never,
        exit: () => resolveExit('exit'),
        forceExit: () => resolveExit('forceExit'),
        log: () => {},
        startMcpServer: async () => {},
        getParentPid: () => 1,
        setInterval: () => 0,
        clearInterval: () => {},
        probeWatchdog: () => false,
        sweepEnabled: false,
        factsDrain: false,
        mcpLogPrune: false,
      });
      signals.emit(mode === 'sigpipe' ? 'SIGPIPE' : 'SIGTERM');
      return done;
    };

    expect(await runCase('clean')).toBe('exit');
    expect(await runCase('disconnect-error')).toBe('forceExit');
    if (process.platform !== 'win32') expect(await runCase('sigpipe')).toBe('forceExit');
  });

  test('late SIGPIPE during stdout drain and mid-disconnect SIGPIPE invoke forceExit immediately, and disposeOnBootFailure cleans up on boot failure', async () => {
    const makeSignals = () => {
      const handlers = new Map<string, Array<() => void>>();
      const signals = {
        on(sig: string, fn: () => void) {
          const list = handlers.get(sig) ?? [];
          list.push(fn);
          handlers.set(sig, list);
          return signals;
        },
        emit(sig: string) {
          for (const fn of handlers.get(sig) ?? []) fn();
        },
      };
      return signals;
    };

    // 1. SIGPIPE arriving after disconnect while stdout is draining invokes forceExit immediately (POSIX).
    if (process.platform !== 'win32') {
      const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
      const signals = makeSignals();
      const endCbs: Array<() => void> = [];
      const stuckStdout = Object.assign(new PassThrough(), { end: (cb?: () => void) => { if (cb) endCbs.push(cb); return stuckStdout; } });
      let resolveExit!: (via: 'exit' | 'forceExit') => void;
      const done = new Promise<'exit' | 'forceExit'>((r) => { resolveExit = r; });
      const { exitAfterStdoutDrains } = await import('../src/mcp/stdio-lifecycle.ts');
      let resolveDisconnected!: () => void;
      const disconnected = new Promise<void>((r) => { resolveDisconnected = r; });
      await runServe({ kind: 'pglite', disconnect: async () => { resolveDisconnected(); } } as unknown as BrainEngine, [], {
        stdin: stdin as never,
        signals: signals as never,
        exit: exitAfterStdoutDrains(() => resolveExit('exit'), stuckStdout as never, 4_000),
        forceExit: () => resolveExit('forceExit'),
        log: () => {},
        startMcpServer: async () => {},
        getParentPid: () => 1,
        setInterval: () => 0,
        clearInterval: () => {},
        probeWatchdog: () => false,
        sweepEnabled: false,
        factsDrain: false,
        mcpLogPrune: false,
      });
      signals.emit('SIGTERM');
      await disconnected;
      await Bun.sleep(20);
      const t0 = performance.now();
      signals.emit('SIGPIPE');
      expect(await done).toBe('forceExit');
      // gstack-timing-ok: verifies late SIGPIPE during stdout drain exits immediately without waiting for 4s drain
      expect(performance.now() - t0).toBeLessThan(1_000);
      for (const cb of endCbs) cb();
    }

    // 2. SIGPIPE arriving mid-disconnect marks sawSigpipe so .finally() uses forceExit instead of stdout drain (POSIX).
    if (process.platform !== 'win32') {
      const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
      const signals = makeSignals();
      let resolveExit!: (via: 'exit' | 'forceExit') => void;
      const done = new Promise<'exit' | 'forceExit'>((r) => { resolveExit = r; });
      let releaseDisconnect!: () => void;
      await runServe({ kind: 'pglite', disconnect: () => new Promise<void>((r) => { releaseDisconnect = r; }) } as unknown as BrainEngine, [], {
        stdin: stdin as never,
        signals: signals as never,
        exit: () => resolveExit('exit'),
        forceExit: () => resolveExit('forceExit'),
        log: () => {},
        startMcpServer: async () => {},
        getParentPid: () => 1,
        setInterval: () => 0,
        clearInterval: () => {},
        probeWatchdog: () => false,
        sweepEnabled: false,
        factsDrain: false,
        mcpLogPrune: false,
      });
      signals.emit('SIGTERM');
      await Bun.sleep(20);
      signals.emit('SIGPIPE');
      releaseDisconnect();
      expect(await done).toBe('forceExit');
    }

    // 3. Boot failure invokes disposeOnBootFailure: runs registered MCP cleanups and clears timers.
    {
      const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
      const signals = makeSignals();
      let cleaned = false;
      let cleared = 0;
      await expect(runServe({ kind: 'pglite', disconnect: async () => {} } as unknown as BrainEngine, [], {
        stdin: stdin as never,
        signals: signals as never,
        exit: () => {},
        log: () => {},
        startMcpServer: async (_e, o) => {
          o?.lifecycle?.onShutdown(() => { cleaned = true; });
          throw new Error('boot boom');
        },
        getParentPid: () => 99999,
        setInterval: () => 123,
        clearInterval: () => { cleared++; },
        probeWatchdog: () => true,
        sweepEnabled: false,
        factsDrain: false,
        mcpLogPrune: false,
      })).rejects.toThrow('boot boom');
      expect(cleaned).toBe(true);
      expect(cleared).toBeGreaterThanOrEqual(1);
    }

    // 4. SIGTERM during startMcpServer boot lets beginShutdown finish disconnect cleanly instead of rethrowing into exit(1).
    {
      const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
      const signals = makeSignals();
      let disconnectResolved = false;
      let exitCode: number | undefined;
      let resolveExit!: () => void;
      const exited = new Promise<void>((r) => { resolveExit = r; });
      let rejectBoot!: (err: Error) => void;
      await runServe({
        kind: 'pglite',
        disconnect: async () => {
          rejectBoot(new Error('PGLite not connected: datastore is closing'));
          await Bun.sleep(20);
          disconnectResolved = true;
        },
      } as unknown as BrainEngine, [], {
        stdin: stdin as never,
        signals: signals as never,
        exit: (c) => { exitCode = c; resolveExit(); },
        log: () => {},
        startMcpServer: async () => new Promise<void>((_res, rej) => {
          rejectBoot = rej;
          queueMicrotask(() => signals.emit('SIGTERM'));
        }),
        getParentPid: () => 1,
        setInterval: () => 0,
        clearInterval: () => {},
        probeWatchdog: () => false,
        sweepEnabled: false,
        factsDrain: false,
        mcpLogPrune: false,
      });
      await exited;
      expect(disconnectResolved).toBe(true);
      expect(exitCode).toBe(0);
    }

    // 5. Graceful shutdown drains process-cleanup callbacks (e.g. db-lock:transcripts-archive:*) BEFORE engine.disconnect().
    {
      const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
      const signals = makeSignals();
      const order: string[] = [];
      let resolveExit!: () => void;
      const exited = new Promise<void>((r) => { resolveExit = r; });
      const deregister = registerCleanup('db-lock:transcripts-archive:default', async () => {
        order.push('cleanup');
        deregister();
      });
      try {
        await runServe({
          kind: 'pglite',
          disconnect: async () => { order.push('disconnect'); },
        } as unknown as BrainEngine, [], {
          stdin: stdin as never,
          signals: signals as never,
          exit: () => resolveExit(),
          log: () => {},
          startMcpServer: async () => {},
          getParentPid: () => 1,
          setInterval: () => 0,
          clearInterval: () => {},
          probeWatchdog: () => false,
          sweepEnabled: false,
          factsDrain: false,
          mcpLogPrune: false,
        });
        signals.emit('SIGTERM');
        await exited;
        expect(order).toEqual(['cleanup', 'disconnect']);
      } finally {
        deregister();
      }
    }

    // 6. Parent that died during boot (reparented before lifecycle install) or already-closed stdin triggers shutdown immediately.
    {
      const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean; readableEnded?: boolean };
      const signals = makeSignals();
      const logs: string[] = [];
      let resolveExit!: () => void;
      const exited = new Promise<void>((r) => { resolveExit = r; });
      const { installStdioShutdownTriggers } = await import('../src/mcp/stdio-lifecycle.ts');
      let reason = '';
      installStdioShutdownTriggers(
        {
          stdin: stdin as never,
          signals: signals as never,
          exit: () => {},
          log: (m) => logs.push(m),
          getParentPid: () => 1,
          setInterval: () => 0,
          clearInterval: () => {},
          probeWatchdog: () => true,
        },
        {
          beginShutdown: (r) => { reason = r; resolveExit(); },
          isShuttingDown: () => reason !== '',
          pendingRpcs: () => 0,
          eofDrainMs: 0,
          mcpStdio: true,
          launchParentPid: 42424,
        },
      );
      await exited;
      expect(reason).toBe('parent-died-during-boot');
    }

    // 7. Already-closed stdin (readableEnded=true, mcpStdio=false) triggers stdin-closed and skips startMcpServer with zero leaked intervals.
    {
      const stdin = Object.assign(new EventEmitter(), { isTTY: false, readableEnded: true });
      const signals = makeSignals();
      let started = false;
      let createdIntervals = 0;
      let clearedIntervals = 0;
      let resolveExit!: () => void;
      const exited = new Promise<void>((r) => { resolveExit = r; });
      await runServe({ kind: 'pglite', disconnect: async () => {} } as unknown as BrainEngine, [], {
        stdin: stdin as never,
        signals: signals as never,
        exit: () => resolveExit(),
        log: () => {},
        eofDrainMs: 0,
        mcpStdio: false,
        startMcpServer: async () => { started = true; },
        getParentPid: () => 1,
        setInterval: () => { createdIntervals++; return createdIntervals; },
        clearInterval: () => { clearedIntervals++; },
        probeWatchdog: () => false,
        sweepEnabled: true,
        factsDrain: false,
        mcpLogPrune: false,
      });
      await exited;
      expect(started).toBe(false);
      expect(createdIntervals).toBe(clearedIntervals);
    }

    // 8. In-flight idleUpkeep settles cleanly before engine.disconnect() on shutdown.
    {
      const stdin = new EventEmitter() as EventEmitter & { isTTY?: boolean };
      const signals = makeSignals();
      const order: string[] = [];
      let tickFn: (() => void) | null = null;
      let resolveUpkeepStarted!: () => void;
      const upkeepStarted = new Promise<void>((r) => { resolveUpkeepStarted = r; });
      let resolveExit!: () => void;
      const exited = new Promise<void>((r) => { resolveExit = r; });
      await runServe({
        kind: 'pglite',
        disconnect: async () => { order.push('disconnect'); },
      } as unknown as BrainEngine, [], {
        stdin: stdin as never,
        signals: signals as never,
        exit: () => resolveExit(),
        log: () => {},
        startMcpServer: async () => {},
        getParentPid: () => 1,
        setInterval: (fn) => { tickFn = fn; return 7; },
        clearInterval: () => {},
        probeWatchdog: () => false,
        sweepEnabled: true,
        sweep: async () => {},
        upkeep: async (_e, signal) => {
          resolveUpkeepStarted();
          await new Promise<void>((r) => signal.addEventListener('abort', () => setTimeout(r, 15), { once: true }));
          order.push('upkeep:done');
        },
        factsDrain: false,
        mcpLogPrune: false,
      });
      tickFn!();
      tickFn!();
      await upkeepStarted;
      signals.emit('SIGTERM');
      await exited;
      expect(order).toEqual(['upkeep:done', 'disconnect']);
    }
  });

  const runOrphanCase = async (extraChildEnv: Record<string, string>) => {
      const home = makeTempHome();
      const dataDir = initPgliteBrain(home);
      const pidFile = join(home, 'serve.pid');
      const parentFile = join(home, 'orphan-parent.ts');
      const childEnv = { PATH: '', HOME: home, GBRAIN_HOME: home, TZ: 'UTC', ...extraChildEnv };
      writeFileSync(parentFile, [
        'import { writeFileSync } from "node:fs";',
        'const NL = String.fromCharCode(10);',
        `const child = Bun.spawn([process.execPath, "--no-env-file", ${JSON.stringify(CLI)}, "serve", "--surface", "starter", "--advertise", "verbs"], { env: ${JSON.stringify(childEnv)}, cwd: ${JSON.stringify(home)}, stdin: "pipe", stdout: "pipe", stderr: "pipe" });`,
        'child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "orphan-parent", version: "1" } } }) + NL);',
        'const reader = child.stdout.getReader(); const dec = new TextDecoder(); let buf = "";',
        'const readLine = async () => { while (!buf.includes(NL)) { const c = await reader.read(); if (c.done) return null; buf += dec.decode(c.value); } const i = buf.indexOf(NL); const line = buf.slice(0, i); buf = buf.slice(i + 1); return line; };',
        'await readLine();',
        'child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + NL);',
        'child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "remember", arguments: { fact: "Orphan marker 9911 persisted", provenance: "gst6295-orphan" } } }) + NL);',
        'await readLine();',
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        'await new Promise(() => {});',
      ].join('\n'));

      const parent = Bun.spawn([process.execPath, '--no-env-file', parentFile], {
        env: isolatedEnv(home),
        cwd: home,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      children.push(parent);

      const readyDeadline = Date.now() + 25_000;
      while (!existsSync(pidFile) && Date.now() < readyDeadline) await Bun.sleep(50);
      if (!existsSync(pidFile)) {
        throw new Error('parent did not write serve.pid: ' + await new Response(parent.stderr).text());
      }
      const servePid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(existsSync(join(dataDir, '.gbrain-lock'))).toBe(true);

      try {
        // Simulate Harbor 1200s timeout abruptly SIGKILLing the parent coding CLI.
        parent.kill('SIGKILL');
        await parent.exited;

        // Immediately invoke transcripts archive run (no delay, no manual kill).
        const arch = Bun.spawn(
          [process.execPath, '--no-env-file', CLI, 'transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json'],
          { env: isolatedEnv(home), cwd: home, stdout: 'pipe', stderr: 'pipe' },
        );
        children.push(arch);
        const [archCode, archOut, archErr] = await Promise.all([
          arch.exited,
          new Response(arch.stdout).text(),
          new Response(arch.stderr).text(),
        ]);

        expect({ archCode, archErr }).toEqual({ archCode: 0, archErr: expect.any(String) });
        expect(archErr).not.toContain('pglite_busy');
        expect(JSON.parse(archOut)).toMatchObject({ mode: 'run', enabled: true });
        expect(existsSync(join(dataDir, '.gbrain-lock'))).toBe(false);
        const isPidRunning = (pid: number): boolean => {
          if (process.platform === 'linux') {
            try {
              const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
              const rparen = stat.lastIndexOf(')');
              const state = rparen >= 0 ? stat.slice(rparen + 2, rparen + 3) : '';
              if (state === 'Z' || state === 'X') return false;
              return true;
            } catch {
              return false;
            }
          }
          try { process.kill(pid, 0); return true; } catch { return false; }
        };
        let serveAlive = isPidRunning(servePid);
        const settleDl = Date.now() + 5_000;
        while (serveAlive && Date.now() < settleDl) {
          await Bun.sleep(50);
          serveAlive = isPidRunning(servePid);
        }
        expect(serveAlive).toBe(false);
        expect(recallTextViaCli(home, '9911')).toContain('9911');
      } finally {
        // Only terminate if the child is still running; never signal a dead/recycled PID.
        let stillUp = false;
        if (process.platform === 'linux') {
          try {
            const stat = readFileSync(`/proc/${servePid}/stat`, 'utf8');
            const rparen = stat.lastIndexOf(')');
            const state = rparen >= 0 ? stat.slice(rparen + 2, rparen + 3) : '';
            stillUp = state !== 'Z' && state !== 'X';
          } catch { stillUp = false; }
        } else {
          try { process.kill(servePid, 0); stillUp = true; } catch { stillUp = false; }
        }
        if (stillUp) {
          try { process.kill(servePid, 'SIGKILL'); } catch { /* exited concurrently */ }
        }
      }
  };

  test('orphaned gbrain serve after abrupt parent SIGKILL with no ps binary exits cleanly and unblocks transcripts archive run', async () => {
    await runOrphanCase({});
  }, 90_000);

  test('orphaned gbrain serve with MCP_STDIO=1 exits cleanly and unblocks transcripts archive run', async () => {
    if (process.platform !== 'linux') return;
    await runOrphanCase({ MCP_STDIO: '1' });
  }, 90_000);

  test('parent SIGKILLed during boot after .gbrain-lock appears exits cleanly and releases the lock', async () => {
    if (process.platform !== 'linux') return;
    // Case C: parent SIGKILLed DURING boot right after .gbrain-lock appears (tests eager PROCESS_LAUNCH_PPID capture).
    if (process.platform === 'linux') {
      const home = makeTempHome();
      const dataDir = initPgliteBrain(home);
      const pidFile = join(home, 'boot-serve.pid');
      const errFile = join(home, 'boot-serve.err');
      const parentFile = join(home, 'boot-orphan-parent.ts');
      const childEnv = { PATH: '', HOME: home, GBRAIN_HOME: home, TZ: 'UTC', MCP_STDIO: '1' };
      writeFileSync(parentFile, [
        'import { writeFileSync } from "node:fs";',
        `const child = Bun.spawn([process.execPath, "--no-env-file", ${JSON.stringify(CLI)}, "serve", "--surface", "starter", "--advertise", "verbs"], { env: ${JSON.stringify(childEnv)}, cwd: ${JSON.stringify(home)}, stdin: "pipe", stdout: "pipe", stderr: Bun.file(${JSON.stringify(errFile)}) });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        'await new Promise(() => {});',
      ].join('\n'));
      const parent = Bun.spawn([process.execPath, '--no-env-file', parentFile], { env: isolatedEnv(home), cwd: home, stdout: 'pipe', stderr: 'pipe' });
      children.push(parent);
      const lockPath = join(dataDir, '.gbrain-lock');
      const dl = Date.now() + 20_000;
      while ((!existsSync(pidFile) || !existsSync(lockPath)) && Date.now() < dl) await Bun.sleep(15);
      expect(existsSync(pidFile)).toBe(true);
      expect(existsSync(lockPath)).toBe(true);
      const servePid = Number(readFileSync(pidFile, 'utf8').trim());
      let alive = true;
      const isLinuxRunning = (pid: number): boolean => {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          const rparen = stat.lastIndexOf(')');
          const state = rparen >= 0 ? stat.slice(rparen + 2, rparen + 3) : '';
          return state !== 'Z' && state !== 'X';
        } catch {
          return false;
        }
      };
      try {
        parent.kill('SIGKILL');
        await parent.exited;
        const exitDl = Date.now() + 15_000;
        while (alive && Date.now() < exitDl) {
          alive = isLinuxRunning(servePid);
          if (alive) await Bun.sleep(50);
        }
        expect(alive).toBe(false);
        expect(existsSync(lockPath)).toBe(false);
        expect(readFileSync(errFile, 'utf8')).toMatch(/graceful exit \(parent-died(?:-during-boot)?\)/);
      } finally {
        if (alive) {
          try { process.kill(servePid, 'SIGKILL'); } catch { /* exited concurrently */ }
        }
      }
    }
  }, 60_000);
});
