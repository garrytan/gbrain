/**
 * #11278 (GST-5875): Remote Postgres hooks must not degrade to server_budget
 * when a cold reconnect (DNS + TCP/TLS + pooler auth after idle_timeout) pushes
 * turn_context past 400ms or context_pack past 600ms/800ms.
 *
 * Local PGLite and loopback Postgres keep the tight local budgets unchanged.
 */

import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:net';
import {
  isRemotePostgresUrl,
  isRemotePostgresConfig,
  ensureIpcSecretForConfig,
  resolveSocketPathForConfig,
  startResolveIpcServer,
  REMOTE_TURN_CONTEXT_SERVER_BUDGET_MS,
  REMOTE_CONTEXT_PACK_SERVER_BUDGET_MS,
  type IpcPathConfig,
} from '../src/core/context/resolve-ipc.ts';
import { runHook, readHeartbeatTail, type HookIo } from '../src/commands/hook.ts';
import { resolveServeIpcBudgets } from '../src/mcp/resolve-ipc-binding.ts';
import {
  TURN_CONTEXT_SERVER_BUDGET_MS,
  CONTEXT_PACK_SERVER_BUDGET_MS,
} from '../src/core/context/resolve-ipc.ts';

const REMOTE_PG_URL = 'postgresql://postgres@aws-0-us-west-1.pooler.supabase.com:6543/postgres';
const LOCAL_PG_URL = 'postgresql://postgres@127.0.0.1:5432/gbrain';

describe('isRemotePostgresUrl / isRemotePostgresConfig', () => {
  test('classifies loopback, unix-socket, and PGHOST-local URLs as local (false)', () => {
    expect(isRemotePostgresUrl(undefined, {})).toBe(false);
    expect(isRemotePostgresUrl('', {})).toBe(false);
    expect(isRemotePostgresUrl('postgresql://user@localhost:5432/db', {})).toBe(false);
    expect(isRemotePostgresUrl('postgresql://user@127.0.0.1:5432/db', {})).toBe(false);
    expect(isRemotePostgresUrl('postgresql://user@[::1]:5432/db', {})).toBe(false);
    expect(isRemotePostgresUrl('postgresql:///db', {})).toBe(false);
    expect(isRemotePostgresUrl('postgresql:///db', { PGHOST: 'localhost' })).toBe(false);
    expect(isRemotePostgresUrl('postgresql:///db', { PGHOST: '/var/run/postgresql' })).toBe(false);
    // Matches postgres.js precedence: authority host wins over ?host= query param.
    expect(isRemotePostgresUrl('postgresql://localhost/db?host=db.example.com', {})).toBe(false);
    expect(isRemotePostgresConfig({ engine: 'pglite', database_path: '/tmp/db' }, {})).toBe(false);
    expect(isRemotePostgresConfig({ engine: 'postgres', database_url: LOCAL_PG_URL }, {})).toBe(false);
  });

  test('classifies remote Postgres hosts (including PGHOST fallback) as remote (true)', () => {
    expect(isRemotePostgresUrl(REMOTE_PG_URL, {})).toBe(true);
    expect(isRemotePostgresUrl('postgresql://user@ep-example-123.us-east-2.aws.neon.tech/neondb', {})).toBe(true);
    expect(isRemotePostgresUrl('postgresql://u@127.0.0.1:5432,10.0.0.5:5432/db', {})).toBe(true);
    expect(isRemotePostgresUrl('postgresql:///brain', { PGHOST: 'db.example.test' })).toBe(true);
    expect(isRemotePostgresConfig({ engine: 'postgres', database_url: REMOTE_PG_URL }, {})).toBe(true);
  });

  test('resolveServeIpcBudgets aligns with shared host cfg and selects remote budgets only for remote Postgres', () => {
    expect(resolveServeIpcBudgets({ kind: 'postgres', connectedDatabaseUrl: REMOTE_PG_URL })).toEqual({
      turnContextBudgetMs: REMOTE_TURN_CONTEXT_SERVER_BUDGET_MS,
      contextPackBudgetMs: REMOTE_CONTEXT_PACK_SERVER_BUDGET_MS,
    });
    expect(resolveServeIpcBudgets({ kind: 'postgres' }, { engine: 'postgres', database_url: REMOTE_PG_URL })).toEqual({
      turnContextBudgetMs: REMOTE_TURN_CONTEXT_SERVER_BUDGET_MS,
      contextPackBudgetMs: REMOTE_CONTEXT_PACK_SERVER_BUDGET_MS,
    });
    // Mounted remote engine on a local host brain keeps host budgets so server never outlasts client timeout.
    expect(resolveServeIpcBudgets({ kind: 'postgres', connectedDatabaseUrl: REMOTE_PG_URL }, { engine: 'pglite' })).toEqual({
      turnContextBudgetMs: TURN_CONTEXT_SERVER_BUDGET_MS,
      contextPackBudgetMs: CONTEXT_PACK_SERVER_BUDGET_MS,
    });
    expect(resolveServeIpcBudgets({ kind: 'postgres', connectedDatabaseUrl: LOCAL_PG_URL })).toEqual({
      turnContextBudgetMs: TURN_CONTEXT_SERVER_BUDGET_MS,
      contextPackBudgetMs: CONTEXT_PACK_SERVER_BUDGET_MS,
    });
    expect(resolveServeIpcBudgets({ kind: 'pglite' }, { engine: 'postgres', database_url: REMOTE_PG_URL })).toEqual({
      turnContextBudgetMs: TURN_CONTEXT_SERVER_BUDGET_MS,
      contextPackBudgetMs: CONTEXT_PACK_SERVER_BUDGET_MS,
    });
  });
});

describe('remote Postgres hook budgets (#11278)', () => {
  let tmp = '';
  let prevHome: string | undefined;
  let prevGbrainHome: string | undefined;
  let prevHooks: string | undefined;
  let servers: Server[] = [];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'gbrain-remote-hook-'));
    prevHome = process.env.HOME;
    prevGbrainHome = process.env.GBRAIN_HOME;
    prevHooks = process.env.GBRAIN_HOOKS;
    process.env.HOME = tmp;
    process.env.GBRAIN_HOME = tmp;
    delete process.env.GBRAIN_HOOKS;
    mkdirSync(join(tmp, '.gbrain'), { recursive: true });
    servers = [];
  });

  afterEach(async () => {
    for (const s of servers) {
      await new Promise<void>((r) => s.close(() => r()));
    }
    servers = [];
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevGbrainHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = prevGbrainHome;
    if (prevHooks === undefined) delete process.env.GBRAIN_HOOKS; else process.env.GBRAIN_HOOKS = prevHooks;
    rmSync(tmp, { recursive: true, force: true });
  });

  function collectStdout() {
    let out = '';
    const io: Partial<HookIo> = {
      write: (s: string) => { out += s; },
      turnRule: null,
      disablePushBanner: true,
    };
    return { io, get: () => out };
  }

  test('user-prompt on remote Postgres survives a 750ms cold-reconnect turn_context without server_budget degrade', async () => {
    const cfg: IpcPathConfig = { engine: 'postgres', database_url: REMOTE_PG_URL };
    writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify(cfg));
    const socket = resolveSocketPathForConfig(cfg)!;
    const secret = ensureIpcSecretForConfig(cfg)!;
    const srv = await startResolveIpcServer(
      socket,
      {
        resolve: async () => ({ text: '', pointers: [], factsCount: 0 }),
        turn_context: async () => {
          await new Promise((r) => setTimeout(r, 750));
          return { text: 'REMOTE-RECONNECT-CONTEXT', pointers: [], factsCount: 1, mode: 'turn' as const };
        },
      },
      { secret, turnContextBudgetMs: REMOTE_TURN_CONTEXT_SERVER_BUDGET_MS },
    );
    expect(srv).not.toBeNull();
    servers.push(srv!);

    const out = collectStdout();
    const exit = await runHook(['user-prompt', '--harness', 'claude-code'], {
      ...out.io,
      cwd: tmp,
      stdin: JSON.stringify({ prompt: 'hello remote brain', session_id: 'sess-remote-1' }),
    });
    expect(exit).toBe(0);
    expect(out.get()).toContain('REMOTE-RECONNECT-CONTEXT');
    const tail = await readHeartbeatTail(1);
    expect(tail[tail.length - 1]?.outcome).toBe('ok');
  }, 10_000);

  test('session-start on remote Postgres survives an 850ms cold-reconnect context_pack without server_budget degrade', async () => {
    const cfg: IpcPathConfig = { engine: 'postgres', database_url: REMOTE_PG_URL };
    writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify(cfg));
    const socket = resolveSocketPathForConfig(cfg)!;
    const secret = ensureIpcSecretForConfig(cfg)!;
    const srv = await startResolveIpcServer(
      socket,
      {
        resolve: async () => ({ text: '', pointers: [], factsCount: 0 }),
        context_pack: async () => {
          await new Promise((r) => setTimeout(r, 850));
          return { text: 'REMOTE-SESSION-PACK', pointers: [], factsCount: 1, mode: 'pack' as const };
        },
      },
      { secret, contextPackBudgetMs: REMOTE_CONTEXT_PACK_SERVER_BUDGET_MS },
    );
    expect(srv).not.toBeNull();
    servers.push(srv!);

    const out = collectStdout();
    const exit = await runHook(['session-start', '--harness', 'claude-code'], {
      ...out.io,
      cwd: tmp,
      stdin: JSON.stringify({ session_id: 'sess-remote-2', source: 'clear' }),
    });
    expect(exit).toBe(0);
    expect(out.get()).toContain('REMOTE-SESSION-PACK');
    const tail = await readHeartbeatTail(1);
    expect(tail[tail.length - 1]?.outcome).toBe('ok');
  }, 10_000);

  test('local loopback Postgres keeps the 400ms turn_context server budget (550ms degrades to server_budget)', async () => {
    const cfg: IpcPathConfig = { engine: 'postgres', database_url: LOCAL_PG_URL };
    writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify(cfg));
    const socket = resolveSocketPathForConfig(cfg)!;
    const secret = ensureIpcSecretForConfig(cfg)!;
    const srv = await startResolveIpcServer(
      socket,
      {
        resolve: async () => ({ text: '', pointers: [], factsCount: 0 }),
        turn_context: async () => {
          await new Promise((r) => setTimeout(r, 550));
          return { text: 'SHOULD-NOT-ARRIVE', pointers: [], factsCount: 1, mode: 'turn' as const };
        },
      },
      { secret },
    );
    expect(srv).not.toBeNull();
    servers.push(srv!);

    const out = collectStdout();
    await runHook(['user-prompt', '--harness', 'claude-code'], {
      ...out.io,
      cwd: tmp,
      stdin: JSON.stringify({ prompt: 'hello local brain', session_id: 'sess-local-1' }),
    });
    expect(out.get()).not.toContain('SHOULD-NOT-ARRIVE');
    const tail = await readHeartbeatTail(1);
    expect({ outcome: tail[tail.length - 1]?.outcome, reason: tail[tail.length - 1]?.reason }).toEqual({
      outcome: 'degraded',
      reason: 'server_budget',
    });
  }, 10_000);

  test('context_pack backstop: when IPC backstop fires before assembly finishes, lastWakeAt cursor is NOT advanced', async () => {
    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    const { makeContextPackIpcHandler } = await import('../src/mcp/context-pack-handler.ts');
    const { getSessionContextState } = await import('../src/core/context/session-state.ts');
    const { requestContextPack } = await import('../src/core/context/resolve-ipc.ts');
    const dbDir = join(tmp, 'cursor-db');
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: dbDir });
    await engine.initSchema();
    try {
      // Wrap getConfig to simulate a 350ms cold-reconnect delay inside setup, past a 50ms budget (+200ms backstop = 250ms).
      const delayedEngine = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'getConfig') {
            return async (k: string) => {
              await new Promise((r) => setTimeout(r, 350));
              return target.getConfig(k);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const cfg: IpcPathConfig = { engine: 'pglite', database_path: dbDir };
      const socket = resolveSocketPathForConfig(cfg)!;
      const secret = ensureIpcSecretForConfig(cfg)!;
      const srv = await startResolveIpcServer(
        socket,
        {
          resolve: async () => ({ text: '', pointers: [], factsCount: 0 }),
          context_pack: makeContextPackIpcHandler(delayedEngine, 'default', { deadlineMs: 50 }),
        },
        { secret, contextPackBudgetMs: 50 },
      );
      expect(srv).not.toBeNull();
      servers.push(srv!);

      const res = await requestContextPack(socket, { secret, sessionId: 'sess-timeout-cursor', trigger: 'session-start' }, { timeoutMs: 2000 });
      expect(typeof res === 'object' && res !== null && 'degradedReason' in res ? res.degradedReason : null).toBe('server_budget');
      // Wait for the in-flight handler to finish its trailing upsertSessionContextState call.
      await new Promise((r) => setTimeout(r, 500));
      const state = await getSessionContextState(engine, 'default', null, 'sess-timeout-cursor');
      expect(state?.last_wake_at ?? null).toBeNull();
    } finally {
      await engine.disconnect();
    }
  }, 10_000);

  test('clean shutdown: resolve IPC server with remote budgets and pool with GBRAIN_POOL_IDLE_TIMEOUT_S=0 leave no lingering timers/sockets blocking process exit', async () => {
    const proc = Bun.spawn({
      cmd: [
        'bun', '-e',
        `
        import { mkdtempSync, rmSync } from 'node:fs';
        import { tmpdir } from 'node:os';
        import { join } from 'node:path';
        import {
          ensureIpcSecretForConfig,
          resolveSocketPathForConfig,
          startResolveIpcServer,
          requestTurnContext,
          REMOTE_TURN_CONTEXT_SERVER_BUDGET_MS,
          REMOTE_CONTEXT_PACK_SERVER_BUDGET_MS,
        } from './src/core/context/resolve-ipc.ts';
        import { ConnectionManager } from './src/core/connection-manager.ts';
        import { endPoolBounded } from './src/core/db.ts';

        const dir = mkdtempSync(join(tmpdir(), 'gbrain-shutdown-'));
        process.env.GBRAIN_HOME = dir;
        process.env.GBRAIN_POOL_IDLE_TIMEOUT_S = '0';
        const cfg = { engine: 'postgres' as const, database_url: 'postgresql://postgres@aws-0-us-west-1.pooler.supabase.com:6543/postgres' };
        const socket = resolveSocketPathForConfig(cfg)!;
        const secret = ensureIpcSecretForConfig(cfg)!;
        const srv = await startResolveIpcServer(
          socket,
          {
            resolve: async () => ({ text: '', pointers: [], factsCount: 0 }),
            turn_context: async () => ({ text: 'FAST', pointers: [], factsCount: 1, mode: 'turn' as const }),
          },
          { secret, turnContextBudgetMs: REMOTE_TURN_CONTEXT_SERVER_BUDGET_MS, contextPackBudgetMs: REMOTE_CONTEXT_PACK_SERVER_BUDGET_MS },
        );
        const res = await requestTurnContext(socket, { secret, window: [{ role: 'user', text: 'hi' }] });
        if (typeof res !== 'object' || !('ok' in res) || !res.ok) throw new Error('unexpected ipc result');
        await new Promise<void>((r) => srv!.close(() => r()));
        const cm = new ConnectionManager({ url: 'postgresql://user@127.0.0.1:5/never-connected' });
        const pool = await cm.getReadPool();
        const tTeardown = Date.now();
        await endPoolBounded(pool);
        rmSync(dir, { recursive: true, force: true });
        process.stdout.write(String(Date.now() - tTeardown));
        `,
      ],
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const exit = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
    expect(Number(stdout)).toBeLessThan(200);
  }, 10_000);
});
