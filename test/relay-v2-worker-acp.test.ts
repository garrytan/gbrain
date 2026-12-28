import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shouldForceExitAfterMain } from '../src/core/cli-force-exit.ts';
import { isCwdDotenvProtectedKey } from '../src/core/env-trust.ts';
import { reconcileExpiredHandoffInTx } from '../src/relay-session/store-ops.ts';
import { spawnSync } from '../src/core/spawn.ts';
import { signRelayV2Ed25519Request } from '../src/relay-session/auth.ts';
import { runRelayV2Canary } from '../src/relay-session/canary-v2.ts';
import {
  ACP_HARNESS_SPECS,
  buildCleanHarnessEnv,
  probeAcpHarness,
  startAcpStdioSession,
  type AcpApprovalRequestEvent,
  type AcpEmittedEvent,
} from '../src/relay-session/drivers/acp-stdio.ts';
import { generateRelayV2Ed25519Keypair, issueRelayV2Grant } from '../src/relay-session/grants.ts';
import { startRelayV2Server } from '../src/relay-session/mcp-server.ts';
import { RelayV2PubSub, executeRelayV2Tool } from '../src/relay-session/operations.ts';
import {
  RelayV2ArtifactQuarantine,
  checkSteerTaintFloor,
  enforceBoundSessionGrantIsolation,
} from '../src/relay-session/quarantine.ts';
import { openRelayV2Store } from '../src/relay-session/store.ts';
import { createSessionApproval, mapCommandRow } from '../src/relay-session/store-ops.ts';
import { sha256Hex } from '../src/relay-session/store-rows.ts';
import { sweepRelayV2Once } from '../src/relay-session/sweeper.ts';
import { RELAY_V2_ACP_HARNESSES, RELAY_V2_TOKEN_PREFIX } from '../src/relay-session/types.ts';
import {
  RelayV2WorkerDaemon,
  RelayV2WorkerRpcClient,
  WorkerSelfFenceMonitor,
  addWorkerRepo,
  createLocalUdsWorkerDaemon,
  listWorkerRepos,
  removeWorkerRepo,
} from '../src/relay-session/worker-client.ts';
import {
  RELAY_V2_LOCAL_UDS_TARGET_ID,
  RELAY_V2_MAX_UDS_PATH_BYTES,
  assertPrivateWorkerSocket,
  ensureLocalUdsWorkerSecretAndGrant,
  ensureVerifiedUdsDir,
  readPrivateWorkerSecretFile,
  resolveWorkerUdsPath,
} from '../src/relay-session/worker-uds.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'gbrain-rv2-p3-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

/**
 * Write a real runnable fake ACP subprocess script (supports both ACP v1 default
 * and pinned ACP v2 opt-in, permission requests, slow turns for cancel/steer,
 * split-secret emission, and env dump verification).
 */
function writeFakeAcpScript(dir: string, name = 'fake-acp.ts'): string {
  const scriptPath = join(dir, name);
  const code = `#!/usr/bin/env bun
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_ACP_MODE || 'v1';
let sessionId = 'acp_sess_' + process.pid;
let activePromptId: string | number | null = null;
let activePromptTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPermResolve: ((res: unknown) => void) | null = null;
let permSeq = 1;

function send(obj: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (raw) => {
  const trimmed = raw.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to our outgoing session/request_permission
  if (msg.id !== undefined && !msg.method) {
    if (pendingPermResolve) {
      const fn = pendingPermResolve;
      pendingPermResolve = null;
      fn(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;
  if (method === 'initialize') {
    if (mode === 'v2' && params?.protocolVersion === 2) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2.0.0',
          agentCapabilities: { loadSession: true, steer: true, queue: true },
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
        },
      });
    }
    return;
  }

  if (method === 'session/new') {
    send({ jsonrpc: '2.0', id, result: { sessionId } });
    return;
  }

  if (method === 'session/load') {
    sessionId = params?.sessionId || sessionId;
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/steer') {
    send({
      jsonrpc: '2.0',
      id,
      result: { accepted: true, receiptId: 'v2_steer_rcpt_' + id },
    });
    return;
  }

  if (method === 'session/queue') {
    send({
      jsonrpc: '2.0',
      id,
      result: { queued: true, receiptId: 'v2_queue_rcpt_' + id },
    });
    return;
  }

  if (method === 'session/cancel') {
    if (activePromptTimer) {
      clearTimeout(activePromptTimer);
      activePromptTimer = null;
    }
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    const promptText = String(params?.prompt?.[0]?.text ?? '');
    activePromptId = id;

    if (promptText === 'DUMP_ENV_KEYS') {
      const keys = Object.keys(process.env).sort();
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ENV_KEYS:' + JSON.stringify(keys) + ' TOKEN_SET:' + Boolean(process.env.GBRAIN_RELAY_V2_SESSION_TOKEN) },
          },
        },
      });
      activePromptId = null;
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText === 'THOUGHT_THEN_ANSWER') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'INTERNAL_THOUGHT_TRACE' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'VISIBLE_ANSWER' } } } });
      activePromptId = null;
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText === 'SPLIT_THOUGHT_SECRET') {
      const fakeTok = 'gbrain_rs_' + 'd4c3b2a1'.repeat(8);
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking ' + fakeTok.slice(0, 18) } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: fakeTok.slice(18) + ' done' } } } });
      activePromptId = null;
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText === 'REJECT_PROMPT') {
      activePromptId = null;
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'prompt_rejected_by_harness' } });
      return;
    }

    if (promptText === 'SPLIT_SECRET') {
      const fakeTok = 'gbrain_rs_' + 'a1b2c3d4'.repeat(8);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'prefix ' + fakeTok.slice(0, 18) } },
        },
      });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fakeTok.slice(18) + ' suffix' } },
          },
        });
        activePromptId = null;
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }, 20);
      return;
    }

    if (promptText === 'ASK_PERMISSION') {
      const reqId = 'perm_' + permSeq++;
      pendingPermResolve = (res: any) => {
        const outcome = res?.outcome?.optionId || res?.outcome?.outcome || 'unknown';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERM_DECISION:' + outcome } },
          },
        });
        activePromptId = null;
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      };
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { kind: 'execute', title: 'Run unit tests', rawInput: 'bun test' },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'allow_always', kind: 'allow_always', name: 'Allow session' },
            { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      return;
    }

    if (promptText.startsWith('SLOW_TURN')) {
      const ms = Number(promptText.split(':')[1] || '400');
      // Emit an unrelated session/update midway to prove ACP v1 steer is never fooled!
      const midTimer = setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working_step_1 ' } },
          },
        });
      }, 40);
      activePromptTimer = setTimeout(() => {
        clearTimeout(midTimer);
        activePromptTimer = null;
        if (activePromptId === id) {
          activePromptId = null;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'slow_done' } },
            },
          });
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        }
      }, ms);
      return;
    }

    if (promptText === 'EXIT_MID_TURN') {
      process.exit(0);
    }

    if (promptText.startsWith('STOP_REASON:')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'last words' } } } });
      send({ jsonrpc: '2.0', id, result: { stopReason: promptText.slice('STOP_REASON:'.length) } });
      process.exit(0);
    }

    if (promptText === 'LATE_ANSWER') {
      activePromptId = null; // finishes in spite of session/cancel
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late but whole' } } } });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }, 600);
      return;
    }

    if (promptText === 'STEADY_TURN') {
      let step = 0;
      const tick = () => {
        if (activePromptId !== id) return;
        if (++step > 12) {
          activePromptId = null;
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
          return;
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step' + step + ' ' } } } });
        activePromptTimer = setTimeout(tick, 150);
      };
      tick();
      return;
    }

    if (promptText === 'STREAM_FOREVER') {
      let tick = 0;
      const iv = setInterval(() => {
        tick++;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tick_' + tick + '_' + 'x'.repeat(20000) } },
          },
        });
      }, 30);
      activePromptTimer = setTimeout(() => clearInterval(iv), 30_000);
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ECHO:' + promptText } },
      },
    });
    activePromptId = null;
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;
  writeFileSync(scriptPath, code, { mode: 0o700 });
  return scriptPath;
}

function fileSha256(path: string): string {
  if (!existsSync(path)) return 'missing';
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 8_000, intervalMs = 25): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms${lastErr ? ': ' + String(lastErr) : ''}`);
}

describe('Relay v2 PR 3: AcpStdioDriver, buildCleanHarnessEnv & ACP v1/v2 honest steer', () => {
  test('all 7 ACP harnesses are registered (excluding herdr) and buildCleanHarnessEnv drops all ambient secrets', async () => {
    expect(RELAY_V2_ACP_HARNESSES).toEqual([
      'claude-code',
      'codex',
      'gemini-cli',
      'antigravity',
      'opencode',
      'hermes',
      'openclaw',
    ]);
    for (const h of RELAY_V2_ACP_HARNESSES) {
      expect(ACP_HARNESS_SPECS[h].driver_id).toBe(`acp-stdio:${h}`);
    }

    const dir = makeTmpDir();
    const fakeAcp = writeFakeAcpScript(dir);
    const events: AcpEmittedEvent[] = [];

    const poisonedEnv: Record<string, string | undefined> = Object.fromEntries([
      ['PATH', process.env.PATH],
      ['HOME', dir],
      ['ANTHROPIC_API_KEY', 'fixture-claude-ok'],
      ['OPENAI_API_KEY', 'fixture-wrong-harness'],
      ['GBRAIN_RELAY_TOKEN', 'gbrain_rt_' + '1'.repeat(64)],
      ['GBRAIN_RELAY_V2_WORKER_TOKEN', 'gbrain_rs_' + '2'.repeat(64)],
      ['GBRAIN_RELAY_V2_DB_PATH', '/tmp/fixture-db.sqlite'],
      ['GBRAIN_DATABASE_URL', 'fixture-db-1'],
      ['DATABASE_URL', 'fixture-db-2'],
      ['AWS_SECRET_ACCESS_KEY', 'fixture-aws'],
      ['SUPABASE_SERVICE_ROLE_KEY', 'fixture-supa'],
      ['GITHUB_TOKEN', 'fixture-gh'],
      ['UNRELATED_CUSTOM_SECRET', 'fixture-other'],
    ]);

    const clean = buildCleanHarnessEnv({ harnessId: 'claude-code', baseEnv: poisonedEnv });
    expect(clean.ANTHROPIC_API_KEY).toBe('fixture-claude-ok');
    expect(clean.OPENAI_API_KEY).toBeUndefined();
    expect(clean.GBRAIN_RELAY_TOKEN).toBeUndefined();
    expect(clean.GBRAIN_RELAY_V2_WORKER_TOKEN).toBeUndefined();
    expect(clean.GBRAIN_RELAY_V2_DB_PATH).toBeUndefined();
    expect(clean.GBRAIN_DATABASE_URL).toBeUndefined();
    expect(clean.DATABASE_URL).toBeUndefined();
    expect(clean.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(clean.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(clean.GITHUB_TOKEN).toBeUndefined();
    expect(clean.UNRELATED_CUSTOM_SECRET).toBeUndefined();

    // Verify inside the ACTUAL spawned child process (with mcpPassthrough observer token)
    const sess = await startAcpStdioSession({
      sessionId: 'sess_env_check',
      harnessId: 'claude-code',
      cwd: dir,
      env: poisonedEnv,
      overrideBin: process.execPath,
      overrideArgs: [fakeAcp],
      mcpPassthrough: (() => {
        const ptTok = 'gbrain_rs_' + '9'.repeat(64);
        return {
          sessionId: 'sess_env_check',
          sessionToken: ptTok,
          mcpUrl: 'http://127.0.0.1:8720/relay/v2/mcp',
        };
      })(),
      onEvent: (ev) => events.push(ev),
    });

    try {
      expect(sess.negotiatedProtocolVersion).toBe('1');
      expect(sess.supportsProvenMidTurnSteer).toBe(false);
      const turn = await sess.sendPromptTurn('DUMP_ENV_KEYS');
      expect(turn.stopReason).toBe('end_turn');
      const deltaText = events
        .filter((e) => e.kind === 'message.delta' && typeof e.payload.text === 'string')
        .map((e) => String(e.payload.text))
        .join('');
      expect(deltaText).toContain('TOKEN_SET:true');
      expect(deltaText).toContain('ANTHROPIC_API_KEY');
      expect(deltaText).not.toContain('GBRAIN_RELAY_TOKEN');
      expect(deltaText).not.toContain('GBRAIN_RELAY_V2_WORKER_TOKEN');
      expect(deltaText).not.toContain('AWS_SECRET_ACCESS_KEY');
      expect(deltaText).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
      expect(deltaText).not.toContain('GITHUB_TOKEN');
      expect(deltaText).not.toContain('UNRELATED_CUSTOM_SECRET');
    } finally {
      await sess.stopGraceful();
    }
  });

  test('ACP v1 honest steer never misreports unrelated session/update as applied; ACP v2 opt-in confirms correlated receipt; split secret redacted', async () => {
    const dir = makeTmpDir();
    const fakeAcp = writeFakeAcpScript(dir);

    // 1. ACP v1: running turn emits unrelated session/update, steer returns honest written_local (confirmed: false)
    const v1Events: AcpEmittedEvent[] = [];
    const v1 = await startAcpStdioSession({
      sessionId: 'sess_v1_honest',
      harnessId: 'codex',
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir },
      overrideBin: process.execPath,
      overrideArgs: [fakeAcp],
      onEvent: (e) => v1Events.push(e),
    });
    try {
      expect(v1.negotiatedProtocolVersion).toBe('1');
      const slowPromise = v1.sendPromptTurn('SLOW_TURN:350');
      await new Promise((r) => setTimeout(r, 80));
      const midSteer = await v1.steer('mid-turn-hint', 'immediate');
      expect(midSteer.delivery_state).toBe('written_local');
      expect(midSteer.confirmed).toBe(false);

      const slowDone = await slowPromise;
      expect(slowDone.stopReason).toBe('end_turn');

      // Split secret across two session/update chunks must be redacted with ZERO raw bytes leaked
      const beforeCount = v1Events.length;
      const splitDone = await v1.sendPromptTurn('SPLIT_SECRET');
      expect(splitDone.stopReason).toBe('end_turn');
      const splitEvents = v1Events.slice(beforeCount);
      const joined = JSON.stringify(splitEvents);
      expect(joined).not.toContain('gbrain_rs_a1b2c3d4');
      expect(splitEvents.some((e) => e.kind === 'message.delta' && e.payload.redacted === true)).toBe(true);
    } finally {
      await v1.stopGraceful();
    }

    // 2. Pinned ACP v2 opt-in: negotiates 2.0.0 and returns correlated steer receipt!
    const v2 = await startAcpStdioSession({
      sessionId: 'sess_v2_optin',
      harnessId: 'gemini-cli',
      cwd: dir,
      experimentalAcpV2: true,
      env: { PATH: process.env.PATH, HOME: dir, FAKE_ACP_MODE: 'v2' },
      extraAllowedEnvKeys: ['FAKE_ACP_MODE'],
      overrideBin: process.execPath,
      overrideArgs: [fakeAcp],
      onEvent: () => {},
    });
    try {
      expect(v2.negotiatedProtocolVersion).toBe('2');
      expect(v2.supportsProvenMidTurnSteer).toBe(true);
      expect(v2.supportsQueuedPrompt).toBe(true);
      const slowPromise = v2.sendPromptTurn('SLOW_TURN:300');
      await new Promise((r) => setTimeout(r, 30));
      const steerRes = await v2.steer('steer-v2-now', 'immediate');
      expect(steerRes.delivery_state).toBe('applied');
      expect(steerRes.confirmed).toBe(true);
      expect(steerRes.receipt_id).toContain('v2_steer_rcpt_');
      await slowPromise;
    } finally {
      await v2.stopGraceful();
    }
  });

  test('an ACP turn that keeps reporting runs past the turn limit; a silent one is still cancelled (#13496)', async () => {
    const dir = makeTmpDir();
    const events: AcpEmittedEvent[] = [];
    const session = await startAcpStdioSession({
      sessionId: 'sess_steady_turn',
      harnessId: 'codex',
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir },
      overrideBin: process.execPath,
      overrideArgs: [writeFakeAcpScript(dir)],
      onEvent: (e) => events.push(e),
    });
    try {
      const startedAt = Date.now();
      const done = await session.sendPromptTurn('STEADY_TURN', { timeoutMs: 900 });
      expect(done.stopReason).toBe('end_turn');
      expect(Date.now() - startedAt).toBeGreaterThan(900);
      expect(events.filter((e) => e.kind === 'error')).toEqual([]);
      expect(String(events.find((e) => e.kind === 'message.complete')?.payload.text)).toContain('step12');

      await expect(session.sendPromptTurn('SLOW_TURN:30000', { timeoutMs: 900 })).rejects.toThrow('ACP RPC timeout after 900ms');
      expect(events.some((e) => e.kind === 'error' && e.payload.error_code === 'prompt_timeout')).toBe(true);
      await waitFor(() => !session.isRunningTurn);

      await expect(session.sendPromptTurn('LATE_ANSWER', { timeoutMs: 300 })).rejects.toThrow('ACP RPC timeout after 300ms');
      await waitFor(() => !session.isRunningTurn);
      expect(events.filter((e) => e.kind === 'message.complete').pop()?.payload).toMatchObject({ text: 'late but whole', stop_reason: 'end_turn' });

      await expect(session.sendPromptTurn('EXIT_MID_TURN')).rejects.toThrow('ACP process exited (0)');
      const lastState = () => events.filter((e) => e.kind === 'session.state').pop()?.payload;
      await waitFor(() => lastState()?.status === 'failed');
      expect(lastState()).toEqual({ status: 'failed', error_code: 'turn_unfinished', exit_code: 1, agent_exit_code: 0, signal: null });
    } finally {
      await session.stopGraceful();
    }
  });

  test('an ACP session whose last turn was cancelled ends failed with a non-zero exit code, never completed (#13496)', async () => {
    const dir = makeTmpDir();
    const bin = writeFakeAcpScript(dir);
    for (const cancel of ['stop', 'interrupt', 'silence'] as const) {
      const events: AcpEmittedEvent[] = [];
      const session = await startAcpStdioSession({
        sessionId: 'sess_cancel_' + cancel,
        harnessId: 'codex',
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir },
        overrideBin: process.execPath,
        overrideArgs: [bin],
        onEvent: (e) => events.push(e),
      });
      session.sendPromptTurn('SLOW_TURN:30000', cancel === 'silence' ? { timeoutMs: 300 } : {}).catch(() => {});
      await waitFor(() => events.some((e) => e.kind === 'session.state' && e.payload.status === 'running'));
      if (cancel === 'interrupt') expect(await session.interruptTurn()).toBe(true);
      if (cancel === 'silence') await waitFor(() => !session.isRunningTurn);
      await session.stopGraceful();
      const last = events.filter((e) => e.kind === 'session.state').pop()?.payload;
      expect(last).toMatchObject({ status: 'failed', error_code: 'turn_unfinished' });
      expect(last?.exit_code).toBe(1);
    }
    for (const [reason, status] of [['end_turn', 'completed'], ['max_tokens', 'failed'], ['max_turn_requests', 'failed']]) {
      const events: AcpEmittedEvent[] = [];
      const session = await startAcpStdioSession({
        sessionId: 'sess_reason_' + reason,
        harnessId: 'codex',
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir },
        overrideBin: process.execPath,
        overrideArgs: [bin],
        onEvent: (e) => events.push(e),
      });
      session.sendPromptTurn('STOP_REASON:' + reason).catch(() => {});
      const last = () => events.filter((e) => e.kind === 'session.state').pop()?.payload;
      await waitFor(() => last()?.status === 'completed' || last()?.status === 'failed');
      expect(last()?.status).toBe(status);
      expect(last()?.exit_code).toBe(status === 'completed' ? 0 : 1);
      expect(JSON.stringify(events)).toContain('last words');
    }
  });

  test('probeAcpHarness locates env-configured binary and supports live handshake', async () => {
    const dir = makeTmpDir();
    const fakeAcp = writeFakeAcpScript(dir);
    const probeEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      GBRAIN_RELAY_V2_OPENCODE_BIN: `${process.execPath} ${fakeAcp}`,
    };
    const desc = await probeAcpHarness('opencode', { env: probeEnv, cwd: dir, liveHandshake: false });
    expect(desc.available).toBe(true);
    expect(desc.driver_id).toBe('acp-stdio:opencode');
    expect(desc.binary_source).toBe('env');
  });
});

describe('Relay v2 PR 3: 4 Transactional Fences (A/B/C/D), Non-Persistent Quarantine & Sweeper', () => {
  test('Non-persistent artifact quarantine writes ZERO SQLite AND ZERO WAL bytes on rejected secret artifact (Bearer AND Ed25519)', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'relay', 'relay-v2.sqlite');
    const walPath = dbPath + '-wal';
    const store = openRelayV2Store({ dbPath, env: { GBRAIN_HOME: dir } });
    const server = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      enableSweeper: false,
      enableWorkerUds: true,
      workerUdsEnv: { GBRAIN_HOME: dir, TMPDIR: dir, XDG_RUNTIME_DIR: dir },
    });

    try {
      const kp = generateRelayV2Ed25519Keypair();
      const edWorker = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'ed25519-worker',
        role: 'worker',
        authMode: 'ed25519',
        ed25519_pubkey_b64url: kp.publicKeyB64Url,
        bound_target_id: 'remote-ed-1',
        max_isolation_level: 'os_isolated',
        worker_trust_tier: 'sandboxed',
        require_route: 'loopback',
      });
      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'ctrl',
        role: 'controller',
        require_route: 'loopback',
      });

      const udsToken = readPrivateWorkerSecretFile(server.workerUdsGrant!.secretPath);
      const udsRpc = new RelayV2WorkerRpcClient({
        mode: 'uds',
        socketPath: server.workerUds!.socketPath,
        bearerToken: udsToken,
      });
      const edRpc = new RelayV2WorkerRpcClient({
        mode: 'http',
        baseUrl: server.workerBaseUrl,
        ed25519: { grantId: edWorker.grant.grant_id, privateKeyPem: kp.privateKeyPem },
      });

      // Register both targets via Fence A
      const r1 = await udsRpc.register({
        target_id: RELAY_V2_LOCAL_UDS_TARGET_ID,
        worker_incarnation_id: 'winc_uds_1',
        label: 'Local UDS',
        kind: 'local_host',
        isolation_level: 'same_uid_advisory',
        trust_tier: 'owner_only',
        can_enforce_approvals: false,
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:claude-code', harness_id: 'claude-code' }],
        harnesses: ['claude-code'],
        transport: 'uds',
      });
      expect(r1.status).toBe(200);

      const r2 = await edRpc.register({
        target_id: 'remote-ed-1',
        worker_incarnation_id: 'winc_ed_1',
        label: 'Remote Ed25519',
        kind: 'remote_sandbox',
        isolation_level: 'os_isolated',
        trust_tier: 'sandboxed',
        can_enforce_approvals: true,
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }],
        harnesses: ['codex'],
        transport: 'worker_pull',
      });
      expect(r2.status).toBe(200);

      const leaseExpIso = new Date(Date.now() + 60_000).toISOString();
      const sUds = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'UDS Session',
        harness_id: 'claude-code',
        driver_id: 'acp-stdio:claude-code',
        lease_owner_target_id: RELAY_V2_LOCAL_UDS_TARGET_ID,
        workspace_handle: 'default',
        lease_expires_at: leaseExpIso,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        idempotency_key: 'q_s_uds',
        request_hash: sha256Hex('q_s_uds'),
      });
      const sEd = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Ed25519 Session',
        harness_id: 'codex',
        driver_id: 'acp-stdio:codex',
        lease_owner_target_id: 'remote-ed-1',
        workspace_handle: 'default',
        lease_expires_at: leaseExpIso,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        idempotency_key: 'q_s_ed',
        request_hash: sha256Hex('q_s_ed'),
      });

      // Split secret across 2 parts so part 1 looks clean and part 1 + part 2 forms a live gbrain_rs_ token!
      const secretFull = 'diff --git a/a.ts b/a.ts\n+const tok = "' + RELAY_V2_TOKEN_PREFIX + 'feedface'.repeat(8) + '";\n';
      const part1 = secretFull.slice(0, 44);
      const part2 = secretFull.slice(44);
      const wholeSha = sha256Hex(secretFull);

      // Snapshot EXACT SQLite and WAL bytes + hashes BEFORE Bearer UDS secret artifact upload!
      const beforeDbSize1 = statSync(dbPath).size;
      const beforeWalSize1 = existsSync(walPath) ? statSync(walPath).size : 0;
      const beforeDbSha1 = fileSha256(dbPath);
      const beforeWalSha1 = fileSha256(walPath);

      const up1 = await udsRpc.uploadArtifactPart({
        target_id: RELAY_V2_LOCAL_UDS_TARGET_ID,
        worker_incarnation_id: 'winc_uds_1',
        session_id: sUds.session.session_id,
        lease_epoch: 1,
        artifact_ref: 'secret-split-uds',
        kind: 'diff',
        part: 1,
        total_parts: 2,
        part_sha256: sha256Hex(part1),
        whole_sha256: wholeSha,
        content: part1,
      });
      expect(up1.status).toBe(202);
      expect(statSync(dbPath).size).toBe(beforeDbSize1);
      expect(existsSync(walPath) ? statSync(walPath).size : 0).toBe(beforeWalSize1);
      expect(fileSha256(walPath)).toBe(beforeWalSha1);

      const up2 = await udsRpc.uploadArtifactPart({
        target_id: RELAY_V2_LOCAL_UDS_TARGET_ID,
        worker_incarnation_id: 'winc_uds_1',
        session_id: sUds.session.session_id,
        lease_epoch: 1,
        artifact_ref: 'secret-split-uds',
        kind: 'diff',
        part: 2,
        total_parts: 2,
        part_sha256: sha256Hex(part2),
        whole_sha256: wholeSha,
        content: part2,
      });
      expect(up2.status).toBe(422);
      expect((up2.data as any).code).toBe('relay_secret_blocked');
      expect(server.handler.quarantine.stats().totalBytes).toBe(0);
      // ZERO SQLite bytes AND ZERO WAL bytes changed!
      expect(statSync(dbPath).size).toBe(beforeDbSize1);
      expect(existsSync(walPath) ? statSync(walPath).size : 0).toBe(beforeWalSize1);
      expect(fileSha256(dbPath)).toBe(beforeDbSha1);
      expect(fileSha256(walPath)).toBe(beforeWalSha1);

      // Now prove the SAME zero SQLite + zero WAL byte guarantee under Ed25519 HTTP AND replay protection!
      const beforeDbSha2 = fileSha256(dbPath);
      const beforeWalSha2 = fileSha256(walPath);
      const edBody = JSON.stringify({
        target_id: 'remote-ed-1',
        worker_incarnation_id: 'winc_ed_1',
        session_id: sEd.session.session_id,
        lease_epoch: 1,
        artifact_ref: 'secret-ed',
        kind: 'diff',
        part: 1,
        total_parts: 1,
        part_sha256: wholeSha,
        whole_sha256: wholeSha,
        content: secretFull,
      });
      const edHeaders = signRelayV2Ed25519Request({
        grantId: edWorker.grant.grant_id,
        privateKeyPem: kp.privateKeyPem,
        audience: new URL(server.workerBaseUrl).origin,
        method: 'POST',
        rawPathWithQuery: '/relay/v2/worker/artifacts',
        body: edBody,
        nonce: randomBytes(16).toString('hex'),
      });
      const edResp1 = await fetch(server.workerBaseUrl + '/artifacts', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...edHeaders },
        body: edBody,
      });
      expect(edResp1.status).toBe(422);
      expect(fileSha256(dbPath)).toBe(beforeDbSha2);
      expect(fileSha256(walPath)).toBe(beforeWalSha2);
      // Replaying that exact rejected Ed25519 signed request is STILL blocked (401) by deferred nonce guard!
      const edReplay = await fetch(server.workerBaseUrl + '/artifacts', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...edHeaders },
        body: edBody,
      });
      expect(edReplay.status).toBe(401);
      expect(fileSha256(walPath)).toBe(beforeWalSha2);

      // Clean artifact commits cleanly into SQLite!
      const cleanRes = await udsRpc.uploadArtifact({
        target_id: RELAY_V2_LOCAL_UDS_TARGET_ID,
        worker_incarnation_id: 'winc_uds_1',
        session_id: sUds.session.session_id,
        lease_epoch: 1,
        artifact_ref: 'clean-diff-1',
        kind: 'diff',
        content: '--- a/src/a.ts\n+++ b/src/a.ts\n+export const answer = 42;\n',
      });
      expect(cleanRes.status).toBe(200);
      expect((cleanRes.data as any).committed).toBe(true);
    } finally {
      await server.stop();
      store.close();
    }
  });

  test('Fences A/B/C/D enforce lease epoch, incarnation, handoff stage/activate/late-receipt, stopping->cancelled & expired-lease reconcile', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'relay', 'relay-v2.sqlite');
    let fakeNow = Date.parse('2026-12-10T12:00:00.000Z');
    const store = openRelayV2Store({ dbPath, env: { GBRAIN_HOME: dir } });
    const server = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      enableSweeper: false,
      now: () => fakeNow,
    });

    try {
      const wA = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'worker-A',
        role: 'worker',
        bound_target_id: 'target-a',
        max_isolation_level: 'os_isolated',
        worker_trust_tier: 'standard',
        require_route: 'loopback',
        now: new Date(fakeNow),
      });
      const wB = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'worker-B',
        role: 'worker',
        bound_target_id: 'target-b',
        max_isolation_level: 'os_isolated',
        worker_trust_tier: 'standard',
        require_route: 'loopback',
        now: new Date(fakeNow),
      });
      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'ctrl',
        role: 'controller',
        require_route: 'loopback',
        now: new Date(fakeNow),
      });

      const rpcA = new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: server.workerBaseUrl, bearerToken: wA.token! });
      const rpcB = new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: server.workerBaseUrl, bearerToken: wB.token! });

      // Fence A: wrong target_id rejected with 403
      const badBind = await rpcA.register({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_bad',
        label: 'Wrong',
        kind: 'remote_sandbox',
        isolation_level: 'os_isolated',
        trust_tier: 'standard',
        can_enforce_approvals: true,
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }],
        harnesses: ['codex'],
        transport: 'worker_pull',
      });
      expect(badBind.status).toBe(403);

      // Register both targets validly
      expect((await rpcA.register({
        target_id: 'target-a',
        worker_incarnation_id: 'inc_a_1',
        label: 'Target A',
        kind: 'remote_sandbox',
        isolation_level: 'os_isolated',
        trust_tier: 'standard',
        can_enforce_approvals: true,
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }],
        harnesses: ['codex'],
        transport: 'worker_pull',
      })).status).toBe(200);
      expect((await rpcB.register({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_b_1',
        label: 'Target B',
        kind: 'remote_sandbox',
        isolation_level: 'os_isolated',
        trust_tier: 'standard',
        can_enforce_approvals: true,
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:claude-code', harness_id: 'claude-code' }],
        harnesses: ['claude-code'],
        transport: 'worker_pull',
      })).status).toBe(200);

      // Start session on target-a
      const startOut = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_start',
        args: { target_id: 'target-a', harness: 'codex', prompt: 'hello', idempotency_key: 'st_1' },
        pubsub: server.pubsub,
        now: () => fakeNow,
      });
      expect(startOut.ok).toBe(true);
      const sid = (startOut.data as any).session_id as string;

      const pullA1 = await rpcA.pull({ target_id: 'target-a', worker_incarnation_id: 'inc_a_1', wait_ms: 0 });
      expect(pullA1.data.commands?.length).toBe(1);
      const startCmd = pullA1.data.commands![0]!;

      // Fence B: wrong epoch rejected (409), valid ACK applied!
      const badEpochAck = await rpcA.ack({
        target_id: 'target-a',
        worker_incarnation_id: 'inc_a_1',
        session_id: sid,
        lease_epoch: 99,
        command_id: startCmd.command_id,
        attempt_token: startCmd.attempt_token,
        outcome: 'applied',
        native_session_id: 'nat_1',
      });
      expect(badEpochAck.status).toBe(409);

      const goodStartAck = await rpcA.ack({
        target_id: 'target-a',
        worker_incarnation_id: 'inc_a_1',
        session_id: sid,
        lease_epoch: 1,
        command_id: startCmd.command_id,
        attempt_token: startCmd.attempt_token,
        outcome: 'applied',
        native_session_id: 'nat_1',
      });
      expect(goodStartAck.status).toBe(200);

      // Move session starting -> idle via Fence B /events
      const evIdle = await rpcA.pushEvents({
        target_id: 'target-a',
        worker_incarnation_id: 'inc_a_1',
        session_id: sid,
        lease_epoch: 1,
        events: [{ event_id: 'ev_idle_1', ts: new Date(fakeNow).toISOString(), kind: 'session.state', payload: { status: 'idle' } }],
      });
      expect(evIdle.status).toBe(200);
      expect(store.getSession(sid)!.status).toBe('idle');

      // Upload handoff transcript artifact on target-a
      const txUp = await rpcA.uploadArtifact({
        target_id: 'target-a',
        worker_incarnation_id: 'inc_a_1',
        session_id: sid,
        lease_epoch: 1,
        artifact_ref: 'ho-transcript-1',
        kind: 'transcript_snapshot',
        content: '{"messages":["hello"]}',
      });
      expect(txUp.status).toBe(200);

      // Initiate handoff target-a -> target-b
      const hoOut = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_handoff',
        args: {
          session_id: sid,
          destination_target_id: 'target-b',
          destination_harness: 'claude-code',
          destination_driver: 'acp-stdio:claude-code',
          expected_epoch: 1,
          idempotency_key: 'ho_1',
        },
        pubsub: server.pubsub,
        now: () => fakeNow,
      });
      expect(hoOut.ok).toBe(true);

      // Target A pulls handoff_export and ACKs with source_quiesced: true (Fence B -> phase staging!)
      const pullExport = await rpcA.pull({ target_id: 'target-a', worker_incarnation_id: 'inc_a_1', wait_ms: 0 });
      const expCmd = pullExport.data.commands!.find((c) => c.kind === 'handoff_export')!;
      expect(expCmd).toBeDefined();
      const expAck = await rpcA.ack({
        target_id: 'target-a',
        worker_incarnation_id: 'inc_a_1',
        session_id: sid,
        lease_epoch: 1,
        command_id: expCmd.command_id,
        attempt_token: expCmd.attempt_token,
        outcome: 'applied',
        source_quiesced: true,
        transcript_artifact_ref: 'ho-transcript-1',
        resolved_transport: 'transcript_only',
      });
      expect(expAck.status).toBe(200);
      expect((expAck.data as any).handoff_phase).toBe('staging');

      // Seed a pending approval on epoch 1 before handoff_stage flips lease 1->2 (state-matrix cell: approval x handoff_stage_flip)
      const preFlipApr = createSessionApproval(store, {
        session_id: sid,
        lease_epoch: 1,
        worker_incarnation_id: 'inc_a_1',
        native_request_id: 'nr_preflip_1',
        action_kind: 'command',
        action: { argv: ['ls'], cwd_rel: '.', env_keys: [] },
        display_title: 'Pre-flip command',
        now: new Date(fakeNow),
      });
      expect(preFlipApr.approval.status).toBe('pending');

      // Target B pulls handoff_stage (Fence C) and reads bound artifact via /artifacts/read
      const pullStage = await rpcB.pull({ target_id: 'target-b', worker_incarnation_id: 'inc_b_1', wait_ms: 0 });
      const stageCmd = pullStage.data.commands!.find((c) => c.kind === 'handoff_stage')!;
      expect(stageCmd).toBeDefined();

      // Unbound artifact ref rejected by Fence C (403); bound ref succeeds (200)
      const badRead = await rpcB.readArtifactPart({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_b_1',
        session_id: sid,
        lease_epoch: 2,
        command_id: stageCmd.command_id,
        attempt_token: stageCmd.attempt_token,
        artifact_ref: 'not-in-handoff',
        part: 1,
      });
      expect(badRead.status).toBe(403);
      const goodRead = await rpcB.readArtifactPart({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_b_1',
        session_id: sid,
        lease_epoch: 2,
        command_id: stageCmd.command_id,
        attempt_token: stageCmd.attempt_token,
        artifact_ref: 'ho-transcript-1',
        part: 1,
      });
      expect(goodRead.status).toBe(200);

      // Seed a resolved_queued approval on epoch 1 to prove lease flip preserves owner status & resolved_at while invalidating delivery_status
      const resolvedBeforeFlipAt = '2026-12-10T10:00:00.000Z';
      store.prepareStatement(
        "INSERT INTO relay_v2_approvals (approval_id, session_id, event_seq, lease_epoch, worker_incarnation_id, native_request_id, action_kind, risk_tier, canonical_action_json, canonical_action_sha256, display_title, display_summary, status, delivery_status, created_at, resolved_at, expires_at) VALUES ('apr_resolved_flip_1', ?, 99, 1, 'inc_a_1', 'nr_res_flip', 'command', 'high', '{}', ?, 'Resolved', 'Resolved test', 'approved', 'queued', ?, ?, ?)",
      ).run(sid, 'e'.repeat(64), resolvedBeforeFlipAt, resolvedBeforeFlipAt, new Date(Date.now() + 600_000).toISOString());

      // Fence C handoff_stage ACK atomically flips lease_epoch 1->2 & owner target-a -> target-b!
      const stageAck = await rpcB.ack({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_b_1',
        session_id: sid,
        lease_epoch: 2,
        command_id: stageCmd.command_id,
        attempt_token: stageCmd.attempt_token,
        outcome: 'applied',
      });
      expect(stageAck.status).toBe(200);
      expect((stageAck.data as any).handoff_phase).toBe('activating');
      expect(store.getSession(sid)!.lease_epoch).toBe(2);
      expect(store.getSession(sid)!.lease_owner_target_id).toBe('target-b');
      const postFlipApr = store.prepareStatement('SELECT status, delivery_status, resolved_at FROM relay_v2_approvals WHERE approval_id = ?').get(preFlipApr.approval.approval_id) as { status: string; delivery_status: string; resolved_at: string | null };
      expect(postFlipApr.status).toBe('cancelled');
      expect(postFlipApr.delivery_status).toBe('invalidated');
      const postFlipResolved = store.prepareStatement("SELECT status, delivery_status, resolved_at FROM relay_v2_approvals WHERE approval_id = 'apr_resolved_flip_1'").get() as { status: string; delivery_status: string; resolved_at: string };
      expect(postFlipResolved.status).toBe('approved');
      expect(postFlipResolved.delivery_status).toBe('invalidated');
      expect(postFlipResolved.resolved_at).toBe(resolvedBeforeFlipAt);
      expect(postFlipApr.resolved_at).not.toBeNull();

      // Target A (old epoch 1) is immediately fenced on Fence B!
      const staleEvA = await rpcA.pushEvents({
        target_id: 'target-a',
        worker_incarnation_id: 'inc_a_1',
        session_id: sid,
        lease_epoch: 1,
        events: [{ event_id: 'ev_stale_a', ts: new Date(fakeNow).toISOString(), kind: 'notice', payload: { text: 'stale' } }],
      });
      expect(staleEvA.status).toBe(409);

      // Target B pulls handoff_activate; simulate activating deadline expiry -> failed_uncertain,
      // prove Fence C heartbeat does NOT close failed_uncertain, then late idempotent receipt closes it!
      const pullAct = await rpcB.pull({ target_id: 'target-b', worker_incarnation_id: 'inc_b_1', wait_ms: 0 });
      const actCmd = pullAct.data.commands!.find((c) => c.kind === 'handoff_activate')!;
      const expectedReceipt = String(actCmd.payload.expected_activation_receipt_id);
      expect(expectedReceipt).toContain('act_');

      // Advance clock past 30s activate deadline and run sweeper!
      fakeNow += 35_000;
      const sw = sweepRelayV2Once(store, { pubsub: server.pubsub, now: new Date(fakeNow) });
      expect(sw.uncertain_handoffs.length).toBe(1);
      expect(store.getSession(sid)!.status).toBe('reconciling');

      // Fence C heartbeat on failed_uncertain MUST reject & NOT flip phase!
      const hbUncertain = await rpcB.heartbeat({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_b_1',
        sessions: [{ session_id: sid, lease_epoch: 2, kind: 'handoff_activate', command_id: actCmd.command_id, attempt_token: actCmd.attempt_token }],
      });
      expect((hbUncertain.data as any).sessions[0].accepted).toBe(false);

      // Late idempotent handoff_activate ACK with exact expected_activation_receipt_id closes failed_uncertain -> completed!
      const lateAck = await rpcB.ack({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_b_1',
        session_id: sid,
        lease_epoch: 2,
        command_id: actCmd.command_id,
        attempt_token: actCmd.attempt_token,
        outcome: 'applied',
        native_session_id: 'nat_b_2',
        activation_receipt_id: expectedReceipt,
      });
      expect(lateAck.status).toBe(200);
      expect((lateAck.data as any).handoff_phase).toBe('completed');
      expect(store.getSession(sid)!.status).toBe('idle');

      // Now expire lease_expires_at -> sweeper transitions idle -> reconciling & enqueues reconcile.
      // Fence D allows reconcile ACK EVEN AFTER lease_expires_at < now and atomically renews lease!
      fakeNow += 45_000;
      const sw2 = sweepRelayV2Once(store, { pubsub: server.pubsub, now: new Date(fakeNow) });
      expect(sw2.reconciled_lease_sessions.length).toBe(1);
      expect(store.getSession(sid)!.status).toBe('reconciling');

      const pullRec = await rpcB.pull({ target_id: 'target-b', worker_incarnation_id: 'inc_b_1', wait_ms: 0 });
      const recCmd = pullRec.data.commands!.find((c) => c.kind === 'reconcile')!;
      expect(recCmd).toBeDefined();
      const recAck = await rpcB.ack({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_b_1',
        session_id: sid,
        lease_epoch: 2,
        command_id: recCmd.command_id,
        attempt_token: recCmd.attempt_token,
        outcome: 'applied',
        reconcile_result: { outcome: 'native_idle_applied', native_session_id: 'nat_b_2' },
      });
      expect(recAck.status).toBe(200);
      expect(store.getSession(sid)!.status).toBe('idle');
      expect(Date.parse(store.getSession(sid)!.lease_expires_at)).toBeGreaterThan(fakeNow);

      // Finally test stopping -> cancelled via Fence D stop ACK!
      const stopOut = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_stop',
        args: { session_id: sid, mode: 'stop_session', reason: 'done', idempotency_key: 'stop_1' },
        pubsub: server.pubsub,
        now: () => fakeNow,
      });
      expect(stopOut.ok).toBe(true);
      expect(store.getSession(sid)!.status).toBe('stopping');

      // Fence B rejects events during stopping!
      const evDuringStop = await rpcB.pushEvents({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_b_1',
        session_id: sid,
        lease_epoch: 2,
        events: [{ event_id: 'ev_during_stop', ts: new Date(fakeNow).toISOString(), kind: 'notice', payload: { text: 'no' } }],
      });
      expect(evDuringStop.status).toBe(409);

      // Fence D stop ACK with stop_confirmed: true transitions stopping -> cancelled!
      const pullStop = await rpcB.pull({ target_id: 'target-b', worker_incarnation_id: 'inc_b_1', wait_ms: 0 });
      const stopCmd = pullStop.data.commands!.find((c) => c.kind === 'stop')!;
      const stopAck = await rpcB.ack({
        target_id: 'target-b',
        worker_incarnation_id: 'inc_b_1',
        session_id: sid,
        lease_epoch: 2,
        command_id: stopCmd.command_id,
        attempt_token: stopCmd.attempt_token,
        outcome: 'applied',
        stop_confirmed: true,
      });
      expect(stopAck.status).toBe(200);
      expect(store.getSession(sid)!.status).toBe('cancelled');
    } finally {
      await server.stop();
      store.close();
    }
  });

  test('Sweeper never blindly retries start/steer/resume (marks outcome_unknown + reconciling), re-queues stop, and exempts handing_off', () => {
    const dir = makeTmpDir();
    const store = openRelayV2Store({ dbPath: join(dir, 'relay', 'relay-v2.sqlite'), env: { GBRAIN_HOME: dir } });
    const pubsub = new RelayV2PubSub();
    let nowMs = Date.parse('2026-12-10T12:00:00.000Z');

    try {
      const wg = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'w',
        role: 'worker',
        bound_target_id: 't1',
        max_isolation_level: 'os_isolated',
        worker_trust_tier: 'standard',
        now: new Date(nowMs),
      });
      const cg = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'c',
        role: 'controller',
        now: new Date(nowMs),
      });
      store.upsertTarget({
        target_id: 't1',
        grant_id: wg.grant.grant_id,
        label: 'T1',
        kind: 'remote_sandbox',
        isolation_level: 'os_isolated',
        trust_tier: 'standard',
        can_enforce_approvals: true,
        allowed_workspace_roots: [dir],
        worker_incarnation_id: 'inc1',
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }],
        harnesses: ['codex'],
        transport: 'worker_pull',
        now: new Date(nowMs),
      });

      const sweepLeaseExp = new Date(nowMs + 30_000).toISOString();
      const s1 = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: cg.grant.grant_id,
        title: 'Sweep S1',
        harness_id: 'codex',
        driver_id: 'acp-stdio:codex',
        lease_owner_target_id: 't1',
        workspace_handle: 'default',
        lease_expires_at: sweepLeaseExp,
        expires_at: new Date(nowMs + 86_400_000).toISOString(),
        idempotency_key: 'sw_s1',
        request_hash: sha256Hex('sw_s1'),
        now: new Date(nowMs),
      });
      const sHo = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: cg.grant.grant_id,
        title: 'Sweep Handoff',
        harness_id: 'codex',
        driver_id: 'acp-stdio:codex',
        lease_owner_target_id: 't1',
        workspace_handle: 'default',
        lease_expires_at: sweepLeaseExp,
        expires_at: new Date(nowMs + 86_400_000).toISOString(),
        idempotency_key: 'sw_sho',
        request_hash: sha256Hex('sw_sho'),
        now: new Date(nowMs),
      });
      store.updateSessionStatus(sHo.session.session_id, 'handing_off', new Date(nowMs).toISOString());

      // Insert leased steer command and leased stop command whose attempts expired
      const pastIso = new Date(nowMs - 5_000).toISOString();
      const futIso = new Date(nowMs + 300_000).toISOString();
      store
        .prepareStatement(
          "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, attempt_token, attempt_expires_at, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'steer', 'k_steer', 'h1', 1, '{}', 'leased', 'att1', ?, ?, ?, ?)",
        )
        .run('cmd_steer_exp', s1.session.session_id, 'alice-example', cg.grant.grant_id, 't1', pastIso, pastIso, pastIso, futIso);
      store
        .prepareStatement(
          "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, attempt_token, attempt_expires_at, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'stop', 'k_stop', 'h2', 1, '{}', 'leased', 'att2', ?, ?, ?, ?)",
        )
        .run('cmd_stop_exp', s1.session.session_id, 'alice-example', cg.grant.grant_id, 't1', pastIso, pastIso, pastIso, futIso);

      // Pending approval already expired
      createSessionApproval(store, {
        session_id: s1.session.session_id,
        lease_epoch: 1,
        worker_incarnation_id: 'inc1',
        native_request_id: 'nat_exp',
        action_kind: 'command',
        action: { argv: ['ls'], cwd_rel: '.', env_keys: [] },
        expires_at: pastIso,
        now: new Date(nowMs - 10_000),
      });

      const res = sweepRelayV2Once(store, { pubsub, now: new Date(nowMs) });
      expect(res.outcome_unknown_commands.length).toBe(1);
      expect(res.requeued_stop_commands.length).toBe(1);
      expect(res.expired_approvals).toBe(1);
      const expAprRow = store
        .prepareStatement("SELECT status, delivery_status, resolved_at FROM relay_v2_approvals WHERE session_id = ? AND native_request_id = 'nat_exp'")
        .get(s1.session.session_id) as { status: string; delivery_status: string; resolved_at: string | null };
      expect(expAprRow.status).toBe('expired');
      expect(expAprRow.delivery_status).toBe('none');
      expect(expAprRow.resolved_at).not.toBeNull();
      const expEvents = store.readSessionEvents(s1.session.session_id, { afterSeq: 0, limit: 50 }).events;
      expect(expEvents.some((e) => e.kind === 'approval.resolved' && e.payload_json && String(e.payload_json).includes('"expired"'))).toBe(true);

      const steerRow = mapCommandRow(
        store.prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?').get('cmd_steer_exp') as Record<string, unknown>,
      );
      const stopRow = mapCommandRow(
        store.prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?').get('cmd_stop_exp') as Record<string, unknown>,
      );
      expect(steerRow.status).toBe('outcome_unknown');
      expect(stopRow.status).toBe('queued');
      expect(store.getSession(s1.session.session_id)!.status).toBe('reconciling');

      // Advance past lease TTL: handing_off session MUST remain exempt from active-lease sweeper!
      nowMs += 40_000;
      sweepRelayV2Once(store, { pubsub, now: new Date(nowMs) });
      expect(store.getSession(sHo.session.session_id)!.status).toBe('handing_off');
    } finally {
      store.close();
    }
  });
});

describe('Relay v2 PR 3: SIGSTOP/SIGCONT Wall-Clock Self-Fence, Wi-Fi Jitter, Two-Session Isolation & UDS/CLI Guards', () => {
  test('Wi-Fi jitter (15s missed < 20s self-fence < 30s TTL) survives; SIGSTOP/SIGCONT > 20s kills child PID synchronously BEFORE emitting next stdout byte', async () => {
    // 1. Deterministic wall-clock Wi-Fi jitter check (5s heartbeat / 20s self-fence / 30s TTL)
    let wallMs = 1_000_000;
    const fencedLog: string[] = [];
    const mon = new WorkerSelfFenceMonitor({
      selfFenceMs: 20_000,
      now: () => wallMs,
      onFenceSession: (sid, reason) => fencedLog.push(`${sid}:${reason}`),
    });
    mon.trackSession('s_wifi', wallMs);
    // Drop 3 heartbeats (5s, 10s, 15s) -> still healthy (< 20s)!
    wallMs += 15_000;
    expect(mon.checkSessionSync('s_wifi')).toBe(true);
    expect(fencedLog.length).toBe(0);
    // Heartbeat recovers at 16s -> resets wall-clock baseline!
    wallMs += 1_000;
    mon.recordHeartbeatSuccess(['s_wifi'], wallMs);
    wallMs += 15_000;
    expect(mon.checkSessionSync('s_wifi')).toBe(true);
    // Now stall past 20s -> synchronously trips self-fence!
    wallMs += 6_000;
    expect(mon.checkSessionSync('s_wifi')).toBe(false);
    expect(fencedLog.length).toBe(1);

    // 2. Real subprocess SIGSTOP/SIGCONT test: child emits large stdout stream; freeze child with SIGSTOP,
    // advance wall clock past 20s self-fence, SIGCONT child -> child PID is synchronously killed BEFORE
    // ANY post-wake stdout event is emitted!
    const dir = makeTmpDir();
    const fakeAcp = writeFakeAcpScript(dir);
    let childWallMs = 5_000_000;
    const emitted: AcpEmittedEvent[] = [];
    let fencedCount = 0;

    const childMon = new WorkerSelfFenceMonitor({
      selfFenceMs: 20_000,
      now: () => childWallMs,
      onFenceSession: () => {
        fencedCount++;
      },
    });
    childMon.trackSession('s_sigstop', childWallMs);

    const acp = await startAcpStdioSession({
      sessionId: 's_sigstop',
      harnessId: 'claude-code',
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir },
      overrideBin: process.execPath,
      overrideArgs: [fakeAcp],
      beforeEmitStdout: () => childMon.checkSessionSync('s_sigstop'),
      onEvent: (ev) => emitted.push(ev),
    });

    const childPid = acp.pid!;
    expect(childPid).toBeGreaterThan(0);
    expect(isPidAlive(childPid)).toBe(true);

    // Start streaming output
    void acp.sendPromptTurn('STREAM_FOREVER').catch(() => {});
    await waitFor(() => emitted.length > 0, 5_000);

    // Freeze child with SIGSTOP, advance wall clock past 20s, snapshot emitted count, then SIGCONT!
    process.kill(childPid, 'SIGSTOP');
    await new Promise((r) => setTimeout(r, 40));
    const countAtFreeze = emitted.length;
    childWallMs += 21_000;
    process.kill(childPid, 'SIGCONT');

    // Wait for child PID to die synchronously on the very first stdout chunk after SIGCONT!
    await waitFor(() => !isPidAlive(childPid), 5_000);
    expect(fencedCount).toBe(1);
    // ZERO post-fence stdout bytes emitted!
    expect(emitted.length).toBe(countAtFreeze);
  });

  test('bound_session_id + agent_in_session two-session isolation & steer taint floor enforcement', async () => {
    const dir = makeTmpDir();
    const store = openRelayV2Store({ dbPath: join(dir, 'relay', 'relay-v2.sqlite'), env: { GBRAIN_HOME: dir } });
    const pubsub = new RelayV2PubSub();
    const ephemeralTokens = new Map<string, string>();

    try {
      const wg = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'w-adv',
        role: 'worker',
        bound_target_id: 't-advisory',
        max_isolation_level: 'same_uid_advisory',
        worker_trust_tier: 'owner_only',
      });
      const wgIso = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'w-iso',
        role: 'worker',
        bound_target_id: 't-isolated',
        max_isolation_level: 'os_isolated',
        worker_trust_tier: 'sandboxed',
      });
      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'ctrl',
        role: 'controller',
      });
      const taintedCtrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'tainted-ctrl',
        role: 'controller',
        taint_flags: ['external_prompt'],
      });

      const tAdvisory = store.upsertTarget({
        target_id: 't-advisory',
        grant_id: wg.grant.grant_id,
        label: 'Advisory',
        kind: 'local_host',
        isolation_level: 'same_uid_advisory',
        trust_tier: 'owner_only',
        can_enforce_approvals: false,
        allowed_workspace_roots: [dir],
        worker_incarnation_id: 'w1',
        drivers: [{ driver_id: 'acp-stdio:claude-code', harness_id: 'claude-code' }],
        harnesses: ['claude-code'],
        transport: 'uds',
      });
      const tIsolated = store.upsertTarget({
        target_id: 't-isolated',
        grant_id: wgIso.grant.grant_id,
        label: 'Isolated',
        kind: 'remote_sandbox',
        isolation_level: 'os_isolated',
        trust_tier: 'sandboxed',
        can_enforce_approvals: true,
        allowed_workspace_roots: [dir],
        worker_incarnation_id: 'w2',
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }],
        harnesses: ['codex'],
        transport: 'worker_pull',
      });

      // Start two sessions S1 and S2 with mcp_passthrough_profile
      const s1Out = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_start',
        args: {
          target_id: 't-advisory',
          harness: 'claude-code',
          prompt: 's1',
          mcp_passthrough_profile: 'default',
          idempotency_key: 'iso_s1',
        },
        pubsub,
        ephemeralInjectedTokens: ephemeralTokens,
      });
      const s2Out = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_start',
        args: {
          target_id: 't-isolated',
          harness: 'codex',
          prompt: 's2',
          approval_policy: 'ask_high_risk',
          require_enforced_approvals: true,
          idempotency_key: 'iso_s2',
        },
        pubsub,
        ephemeralInjectedTokens: ephemeralTokens,
      });
      expect(s1Out.ok).toBe(true);
      expect(s2Out.ok).toBe(true);
      const s1Id = (s1Out.data as any).session_id as string;
      const s2Id = (s2Out.data as any).session_id as string;
      const s1CmdRow = store
        .prepareStatement("SELECT command_id, payload_json FROM relay_v2_commands WHERE session_id = ? AND kind = 'start'")
        .get(s1Id) as { command_id: string; payload_json: string };
      const s1CmdId = s1CmdRow.command_id;

      // Ephemeral injected token is in memory ONLY — NEVER stored in SQLite payload_json!
      const injectedTok = ephemeralTokens.get(s1CmdId);
      expect(injectedTok).toBeDefined();
      const rawCmdRow = store
        .prepareStatement('SELECT payload_json FROM relay_v2_commands WHERE command_id = ?')
        .get(s1CmdId) as { payload_json: string };
      expect(rawCmdRow.payload_json).not.toContain(injectedTok!);

      // Look up the minted bound_session_id observer grant for S1
      const grants = store.listGrants({ principal_id: 'alice-example' });
      const boundGrant = grants.find((g) => g.bound_session_id === s1Id)!;
      expect(boundGrant).toBeDefined();
      expect(boundGrant.role).toBe('observer');
      expect(boundGrant.taint_flags).toContain('agent_in_session');

      // S1 bound observer can read S1, DENIED on S2, DENIED on all mutating calls even on S1!
      const s1Obj = store.getSession(s1Id)!;
      const s2Obj = store.getSession(s2Id)!;
      expect(enforceBoundSessionGrantIsolation(boundGrant, s1Obj, 'read').allowed).toBe(true);
      expect(enforceBoundSessionGrantIsolation(boundGrant, s2Obj, 'read').allowed).toBe(false);
      expect(enforceBoundSessionGrantIsolation(boundGrant, s1Obj, 'control').allowed).toBe(false);
      expect(enforceBoundSessionGrantIsolation(boundGrant, s1Obj, 'approve').allowed).toBe(false);

      // Steer taint floor: tainted controller REJECTED on same_uid_advisory S1, ALLOWED on os_isolated + can_enforce_approvals S2!
      const s1Rec = store.getSession(s1Id)!;
      const s2Rec = store.getSession(s2Id)!;
      expect(checkSteerTaintFloor(s1Rec, taintedCtrl.grant, tAdvisory).allowed).toBe(false);
      expect(checkSteerTaintFloor(s2Rec, taintedCtrl.grant, tIsolated).allowed).toBe(true);

      const steerReject = await executeRelayV2Tool({
        store,
        grant: taintedCtrl.grant,
        toolName: 'session_steer',
        args: { session_id: s1Id, text: 'tainted attempt', idempotency_key: 'taint_rej_1' },
        pubsub,
      });
      expect(steerReject.ok).toBe(false);
      expect((steerReject.error as any).code).toBe('taint_policy_violation');
    } finally {
      store.close();
    }
  });

  test('End-to-end Core + Local UDS Worker Daemon + live Fake ACP subprocess: start, tail, held queue steer, approval, stop -> cancelled', async () => {
    const dir = makeTmpDir();
    const repoDir = join(dir, 'repo-alpha');
    mkdirSync(repoDir, { recursive: true });
    const fakeAcp = writeFakeAcpScript(dir);

    const env: Record<string, string | undefined> = {
      ...process.env,
      GBRAIN_HOME: dir,
      TMPDIR: dir,
      XDG_RUNTIME_DIR: dir,
      GBRAIN_RELAY_V2_CLAUDE_CODE_BIN: `${process.execPath} ${fakeAcp}`,
    };
    addWorkerRepo('alpha', repoDir, { env, description: 'Test workspace' });
    expect(listWorkerRepos({ env }).map((r) => r.handle)).toEqual(['alpha']);

    const dbPath = join(dir, 'relay', 'relay-v2.sqlite');
    const store = openRelayV2Store({ dbPath, env });
    const server = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      enableSweeper: true,
      sweeperIntervalMs: 2_000,
      enableWorkerUds: true,
      workerUdsEnv: env,
    });

    const worker = createLocalUdsWorkerDaemon({
      env,
      socketPath: server.workerUds!.socketPath,
      secretPath: server.workerUdsGrant!.secretPath,
      heartbeatIntervalMs: 200,
      selfFenceMs: 10_000,
      pullWaitMs: 500,
    });

    try {
      const reg = await worker.start();
      expect(reg.registered).toBe(true);
      expect(reg.drivers.find((d) => d.harness_id === 'claude-code')?.available).toBe(true);

      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'e2e-ctrl',
        role: 'controller',
        scopes: ['session:read', 'session:control', 'session:approve'],
        require_route: 'loopback',
      });

      // 1. Start session with SLOW_TURN and immediately queue a follow-up steer (held in Core until idle!)
      const started = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_start',
        args: {
          target_id: RELAY_V2_LOCAL_UDS_TARGET_ID,
          harness: 'claude-code',
          workspace: { repo_handle: 'alpha' },
          prompt: 'SLOW_TURN:250',
          idempotency_key: 'e2e_start_1',
        },
        pubsub: server.pubsub,
      });
      expect(started.ok).toBe(true);
      const sid = (started.data as any).session_id as string;

      // Wait until worker starts the turn (status === 'running')
      await waitFor(() => store.getSession(sid)?.status === 'running', 6_000);

      // Enqueue a 'queue' steer while running -> Core holds it until session becomes idle, then dispatches!
      const queuedSteer = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_steer',
        args: {
          session_id: sid,
          text: 'AFTER_SLOW_ECHO',
          mode: 'queue',
          idempotency_key: 'e2e_queue_1',
        },
        pubsub: server.pubsub,
      });
      expect(queuedSteer.ok).toBe(true);

      // Wait for BOTH slow_done AND ECHO:AFTER_SLOW_ECHO to land in session_tail!
      await waitFor(() => {
        const read = store.readSessionEvents(sid, { afterSeq: 0, limit: 200 });
        const allText = read.events
          .filter((e) => e.kind === 'message.delta' && e.payload_json)
          .map((e) => String((JSON.parse(e.payload_json!) as any)?.text ?? ''))
          .join('');
        return allText.includes('slow_done') && allText.includes('ECHO:AFTER_SLOW_ECHO');
      }, 8_000);

      // 1b. Verify --view compact preserves real assistant message text (Carbon P0 #5 regression).
      await waitFor(() => store.getSession(sid)?.status === 'idle', 5_000);
      const compactTail = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_tail',
        args: { session_id: sid, after_seq: 0, limit: 100, view: 'compact' },
        pubsub: server.pubsub,
      });
      expect(compactTail.ok).toBe(true);
      const compactEvents = ((compactTail as any).data.events ?? []) as Array<{ kind: string; payload?: Record<string, unknown> }>;
      const compactCompleteTexts = compactEvents
        .filter((e) => e.kind === 'message.complete')
        .map((e) => String(e.payload?.text ?? ''));
      expect(compactCompleteTexts.some((t) => t.includes('ECHO:AFTER_SLOW_ECHO'))).toBe(true);

      // 2. Trigger permission request and approve via session_approve!
      await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_steer',
        args: { session_id: sid, text: 'ASK_PERMISSION', idempotency_key: 'e2e_perm_steer' },
        pubsub: server.pubsub,
      });

      const pendingAppr = await waitFor(() => {
        const st = store
          .prepareStatement("SELECT * FROM relay_v2_approvals WHERE session_id = ? AND status = 'pending'")
          .get(sid) as { approval_id: string; canonical_action_sha256: string } | null;
        return st;
      }, 6_000);

      const apprRes = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_approve',
        args: {
          session_id: sid,
          approval_id: pendingAppr!.approval_id,
          decision: 'approve',
          expected_canonical_sha256: pendingAppr!.canonical_action_sha256,
          idempotency_key: 'e2e_appr_1',
        },
        pubsub: server.pubsub,
      });
      expect(apprRes.ok).toBe(true);

      await waitFor(() => {
        const read = store.readSessionEvents(sid, { afterSeq: 0, limit: 200 });
        return read.events.some((e) => e.payload_json && String((JSON.parse(e.payload_json) as any)?.text ?? '').includes('PERM_DECISION:allow_once'));
      }, 6_000);
      await waitFor(() => {
        const r = store.prepareStatement('SELECT status, delivery_status, resolved_at FROM relay_v2_approvals WHERE approval_id = ?').get(pendingAppr!.approval_id) as { status: string; delivery_status: string; resolved_at: string | null } | null;
        return r?.delivery_status === 'delivered' && r?.status === 'approved' && r?.resolved_at !== null;
      }, 6_000);

      // 3. Stop session -> transitions stopping -> cancelled and kills live child PID!
      const childPid = worker.getActiveSessionPid(sid);
      const stopRes = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_stop',
        args: { session_id: sid, mode: 'stop_session', reason: 'e2e_done', idempotency_key: 'e2e_stop_1' },
        pubsub: server.pubsub,
      });
      expect(stopRes.ok).toBe(true);

      await waitFor(() => store.getSession(sid)?.status === 'cancelled', 6_000);
      if (childPid) {
        await waitFor(() => !isPidAlive(childPid), 5_000);
      }
    } finally {
      await worker.stop();
      await server.stop();
      store.close();
    }
  });

  test('UDS <=96B fallback, O_NOFOLLOW/permission tamper refusal, cli-force-exit matrix, worker repo CLI & canary --v2', async () => {
    const dir = makeTmpDir();
    // 1. <= 96B fallback when GBRAIN_HOME is overlong
    const longHome = join(dir, 'very-long-segment-'.repeat(6));
    const resolved = resolveWorkerUdsPath({
      env: { GBRAIN_HOME: longHome, TMPDIR: dir, XDG_RUNTIME_DIR: dir },
      ensureDir: true,
    });
    expect(resolved.usedFallback).toBe(true);
    expect(Buffer.byteLength(resolved.socketPath, 'utf8')).toBeLessThanOrEqual(RELAY_V2_MAX_UDS_PATH_BYTES);

    // 2. Refuse symlinked UDS dir and loose-mode (0755) dir & tampered secret file (0644)
    const realTarget = join(dir, 'real-dir');
    mkdirSync(realTarget, { mode: 0o700 });
    const symDir = join(dir, 'sym-dir');
    symlinkSync(realTarget, symDir);
    expect(() => ensureVerifiedUdsDir(symDir)).toThrow();

    const looseDir = join(dir, 'loose-dir');
    mkdirSync(looseDir, { mode: 0o755 });
    chmodSync(looseDir, 0o755);
    expect(() => ensureVerifiedUdsDir(looseDir)).toThrow();

    const looseSecret = join(dir, 'loose.secret');
    writeFileSync(looseSecret, 'gbrain_rs_' + 'a'.repeat(64) + '\n', { mode: 0o644 });
    chmodSync(looseSecret, 0o644);
    expect(() => readPrivateWorkerSecretFile(looseSecret)).toThrow();

    const fakeSockFile = join(realTarget, 'not-a-sock');
    writeFileSync(fakeSockFile, 'tampered', { mode: 0o600 });
    expect(() => assertPrivateWorkerSocket(fakeSockFile)).toThrow();

    // 3. cli-force-exit exemption: ONLY relay worker start is exempt, NOT worker probe or worker repo!
    expect(shouldForceExitAfterMain(['relay', 'worker', 'start'])).toBe(false);
    expect(shouldForceExitAfterMain(['relay', 'worker', 'probe'])).toBe(true);
    expect(shouldForceExitAfterMain(['relay', 'worker', 'repo', 'list'])).toBe(true);

    // 4. Repo CLI refuses relay state dir and persists mode-0600 config
    const repoWork = join(dir, 'my-repo');
    mkdirSync(repoWork, { recursive: true });
    const cliEnv = { ...process.env, GBRAIN_HOME: dir, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
    const addRes = spawnSync(
      process.execPath,
      ['src/cli.ts', 'relay', 'worker', 'repo', 'add', 'demo', repoWork, '--json'],
      { env: cliEnv, encoding: 'utf8', timeout: 30_000 },
    );
    expect(addRes.status, addRes.stderr).toBe(0);
    const cfgPath = join(dir, 'relay', 'worker-v2.config.json');
    expect(lstatSync(cfgPath).mode & 0o777).toBe(0o600);
    expect(removeWorkerRepo('demo', { env: cliEnv })).toBe(true);

    const probeRes = spawnSync(
      process.execPath,
      ['src/cli.ts', 'relay', 'worker', 'probe', '--json'],
      { env: cliEnv, encoding: 'utf8', timeout: 30_000 },
    );
    expect(probeRes.status, probeRes.stderr).toBe(0);
    const probeJson = JSON.parse(probeRes.stdout);
    expect(probeJson.drivers.length).toBe(8);
    expect(probeJson.drivers.some((d: { driver_id: string }) => d.driver_id === 'claude-cli')).toBe(true);
    expect(probeJson.drivers.some((d: { driver_id: string }) => d.driver_id === 'codex-app-server')).toBe(false);

    // 5. Full-closure canary --v2 includes PR 3 worker_quarantine_clean_env_and_uds check
    const canary = await runRelayV2Canary({});
    expect(canary.passed).toBe(true);
    expect(canary.sentinel_bytes_leaked).toBe(0);
    expect(canary.checks.some((c) => c.name === 'worker_quarantine_clean_env_and_uds' && c.passed)).toBe(true);
  });

  test('R147 3-family audit regressions: secret-redacted events no 409, staging handoff survives status read, no forged Core events, UTF-8 multi-part artifact, env/URL/ancestor guards & compact text', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'r147.sqlite');
    const store = openRelayV2Store({ dbPath });
    const server = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      enableSweeper: false,
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    try {
      const workerGrant = issueRelayV2Grant(store, {
        principal_id: 'w-r147',
        label: 'w-r147',
        role: 'worker',
        authMode: 'bearer',
        require_route: 'loopback',
        bound_target_id: 'r147-target',
        max_isolation_level: 'same_uid_advisory',
        worker_trust_tier: 'owner_only',
      });
      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'op-r147',
        label: 'op-r147',
        role: 'admin',
        authMode: 'bearer',
        require_route: 'loopback',
      });
      const workerTok = workerGrant.token!;
      const rpc = new RelayV2WorkerRpcClient({
        mode: 'http',
        baseUrl,
        bearerToken: workerTok,
      });
      const reg = await rpc.register({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        label: 'R147 Worker',
        kind: 'local_host',
        isolation_level: 'same_uid_advisory',
        trust_tier: 'owner_only',
        can_enforce_approvals: false,
        transport: 'worker_pull',
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex', available: true }],
        harnesses: ['codex'],
      });
      expect(reg.status).toBe(200);

      const startOut = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_start',
        args: { target_id: 'r147-target', harness: 'codex', prompt: 'hi', idempotency_key: 'r147_s1' },
        pubsub: server.pubsub,
      });
      expect(startOut.ok).toBe(true);
      const sid = (startOut as any).data.session_id as string;
      const pull = await rpc.pull({ target_id: 'r147-target', worker_incarnation_id: 'inc_r147', wait_ms: 0 });
      const startCmd = pull.data.commands![0]!;
      await rpc.ack({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        command_id: startCmd.command_id,
        attempt_token: startCmd.attempt_token,
        outcome: 'applied',
        native_session_id: 'ns_r147',
      });

      // 1. Secret-bearing worker event succeeds with 200 (redacted=true, payload_json=null), NEVER 409 event_conflict!
      const secretStr = 'gbrain_rs_' + '0a'.repeat(32);
      const secretEvRes = await rpc.pushEvents({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        events: [
          {
            event_id: 'ev_secret_redacted_1',
            kind: 'message.delta',
            ts: new Date().toISOString(),
            payload: { text: `leaked=${secretStr}` },
          },
        ],
      });
      expect(secretEvRes.status).toBe(200);
      const storedEv = store.readSessionEvents(sid, { afterSeq: 0, limit: 20 }).events.find((e) => e.event_id === 'ev_secret_redacted_1');
      expect(storedEv?.redacted).toBe(true);
      expect(storedEv?.payload_json).toBeNull();

      // 2. Worker CANNOT forge Core-authority events (approval.resolved / handoff.completed)!
      const forgedRes = await rpc.pushEvents({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        events: [
          {
            event_id: 'ev_forged_1',
            kind: 'approval.resolved',
            ts: new Date().toISOString(),
            payload: { approval_id: 'apr_fake', decision: 'approve' },
          },
        ],
      });
      expect(forgedRes.status).toBe(400);
      expect((forgedRes.data as any).code).toBe('invalid_event_kind');

      // 3. UTF-8 multi-byte artifact spanning part boundary uploads cleanly with zero U+FFFD corruption!
      const utf8Content = '🚀日本語テスト_'.repeat(300); // > 6 KiB multi-byte UTF-8
      const artRes = await rpc.uploadArtifact({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        artifact_ref: 'utf8_multi',
        kind: 'transcript_snapshot',
        content: utf8Content,
        chunkBytes: 1024,
      });
      expect(artRes.status).toBe(200);
      expect((artRes.data as any).committed).toBe(true);

      // 4. Read-only session_status after export_deadline_at does NOT roll back a 'staging' handoff!
      const pastExportIso = new Date(Date.now() - 5_000).toISOString();
      const futureStageIso = new Date(Date.now() + 60_000).toISOString();
      store.runInImmediateTx(() => {
        store.prepareStatement("UPDATE relay_v2_sessions SET status = 'handing_off' WHERE session_id = ?").run(sid);
        store
          .prepareStatement(
            "INSERT INTO relay_v2_handoffs (handoff_id, session_id, idempotency_key, request_hash, from_target_id, to_target_id, from_epoch, to_epoch, to_harness_id, to_driver_id, strategy, phase, export_deadline_at, stage_deadline_at, created_at, updated_at) VALUES ('ho_stage_test', ?, 'ho_idem_1', 'ho_hash_1', 'r147-target', 'r147-target', 1, 2, 'codex', 'acp-stdio:codex', 'auto', 'staging', ?, ?, ?, ?)",
          )
          .run(sid, pastExportIso, futureStageIso, pastExportIso, pastExportIso);
        const sessNow = store.getSession(sid)!;
        expect(reconcileExpiredHandoffInTx(store, sessNow, new Date().toISOString())).toBe(false);
        expect(sessNow.status).toBe('handing_off');
      });

      // 5. Security posture guards: non-loopback http:// refused, ancestor repo dir refused, forbidden env stripped, env-trust keys protected, flag-prefixed force-exit
      expect(() => new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: 'http://example.com:8788', bearerToken: workerGrant.token! })).toThrow(/HTTPS/);
      expect(() => addWorkerRepo('parent', dir, { env: { GBRAIN_HOME: join(dir, 'nested-home') } })).toThrow(/overlapping relay/);
      expect(() => addWorkerRepo('root', '/', { env: { GBRAIN_HOME: join(dir, 'nested-home') } })).toThrow(/overlapping relay/);
      const cleanEnv = buildCleanHarnessEnv({
        harnessId: 'codex',
        baseEnv: {
          PATH: '/usr/bin',
          GBRAIN_DIRECT_DATABASE_URL: 'postgres://secret',
          LD_PRELOAD: '/tmp/evil.so',
          NODE_OPTIONS: '--require /tmp/evil.js',
          BASH_ENV: '/tmp/evil.sh',
        },
        extraAllowedKeys: ['GBRAIN_DIRECT_DATABASE_URL', 'LD_PRELOAD', 'NODE_OPTIONS', 'BASH_ENV'],
      });
      expect(cleanEnv.GBRAIN_DIRECT_DATABASE_URL).toBeUndefined();
      expect(cleanEnv.LD_PRELOAD).toBeUndefined();
      expect(cleanEnv.NODE_OPTIONS).toBeUndefined();
      expect(cleanEnv.BASH_ENV).toBeUndefined();
      expect(isCwdDotenvProtectedKey('TAILSCALE_LOCALAPI_SOCK')).toBe(true);
      expect(isCwdDotenvProtectedKey('CODEX_HOME')).toBe(true);
      expect(isCwdDotenvProtectedKey('XDG_RUNTIME_DIR')).toBe(true);
      expect(isCwdDotenvProtectedKey('XDG_STATE_HOME')).toBe(true);
      expect(shouldForceExitAfterMain(['relay', '--json', 'worker', 'start'])).toBe(false);
      expect(shouldForceExitAfterMain(['relay', '--json', 'worker', 'probe'])).toBe(true);

      // 6. Pass-1 review regressions:
      // 6a. Credential-bearing artifact_ref rejected with 422 + ZERO SQLite/WAL writes!
      const badRef = 'ref_' + RELAY_V2_TOKEN_PREFIX + 'deadbeef'.repeat(8);
      const badRefContent = 'clean body';
      const badRefRes = await rpc.uploadArtifactPart({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        artifact_ref: badRef,
        kind: 'tool_output',
        part: 1,
        total_parts: 1,
        part_sha256: sha256Hex(badRefContent),
        whole_sha256: sha256Hex(badRefContent),
        content: badRefContent,
      });
      expect(badRefRes.status).toBe(422);

      // 6b. Multi-part surrogate-pair emoji artifact does not split 😀 into U+FFFD on re-split!
      const emojiStr = 'a😀b';
      const ePart1 = 'a';
      const ePart2 = '😀b';
      const e1 = await rpc.uploadArtifactPart({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        artifact_ref: 'emoji_split_ref',
        kind: 'tool_output',
        part: 1,
        total_parts: 2,
        part_sha256: sha256Hex(ePart1),
        whole_sha256: sha256Hex(emojiStr),
        content: ePart1,
      });
      expect(e1.status).toBe(202);
      const e2 = await rpc.uploadArtifactPart({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        artifact_ref: 'emoji_split_ref',
        kind: 'tool_output',
        part: 2,
        total_parts: 2,
        part_sha256: sha256Hex(ePart2),
        whole_sha256: sha256Hex(emojiStr),
        content: ePart2,
      });
      expect(e2.status).toBe(200);
      const storedParts = store
        .prepareStatement("SELECT content FROM relay_v2_artifact_parts WHERE session_id = ? AND artifact_ref = 'emoji_split_ref' ORDER BY part ASC")
        .all(sid) as Array<{ content: string }>;
      expect(storedParts.map((p) => p.content).join('')).toBe(emojiStr);

      // 6c. Sweeper invalidates expired leased approve command WITHOUT overwriting owner's 'approved' status!
      //     AND rejected approve ACK invalidates delivery_status preserving status; AND incarnation replacement cancels pending approvals!
      store.runInImmediateTx(() => {
        store.prepareStatement("UPDATE relay_v2_sessions SET status = 'idle' WHERE session_id = ?").run(sid);
      });
      const apr1 = await rpc.submitApproval({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        native_request_id: 'nr_exp_1',
        action_kind: 'command',
        action: { argv: ['echo', 'ok'], cwd_rel: '.', env_keys: [] },
        display_title: 'Echo',
      });
      expect(apr1.status).toBe(200);
      const apr1Row = store.prepareStatement("SELECT approval_id, canonical_action_sha256 FROM relay_v2_approvals WHERE native_request_id = 'nr_exp_1'").get() as { approval_id: string; canonical_action_sha256: string };
      const res1 = await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_approve',
        args: { session_id: sid, approval_id: apr1Row.approval_id, decision: 'approve', expected_canonical_sha256: apr1Row.canonical_action_sha256, idempotency_key: 'apr_exp_idem' },
        pubsub: server.pubsub,
      });
      expect(res1.ok).toBe(true);
      const pullApr = await rpc.pull({ target_id: 'r147-target', worker_incarnation_id: 'inc_r147', wait_ms: 0 });
      const aprCmd1 = pullApr.data.commands!.find((c) => c.kind === 'approve')!;
      // Expire leased approve command -> sweeper MUST preserve status='approved' and set delivery_status='invalidated'
      store.runInImmediateTx(() => {
        store.prepareStatement("UPDATE relay_v2_commands SET attempt_expires_at = ? WHERE command_id = ?").run(new Date(Date.now() - 10_000).toISOString(), aprCmd1.command_id);
      });
      sweepRelayV2Once(store, { now: new Date(), pubsub: server.pubsub });
      const apr1After = store.prepareStatement('SELECT status, delivery_status FROM relay_v2_approvals WHERE approval_id = ?').get(apr1Row.approval_id) as { status: string; delivery_status: string };
      expect(apr1After.status).toBe('approved');
      expect(apr1After.delivery_status).toBe('invalidated');

      // Rejected approve ACK preserves status='approved' and sets delivery_status='invalidated'
      const apr2 = await rpc.submitApproval({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        native_request_id: 'nr_rej_1',
        action_kind: 'command',
        action: { argv: ['echo', '2'], cwd_rel: '.', env_keys: [] },
        display_title: 'Echo 2',
      });
      expect(apr2.status).toBe(200);
      const apr2Row = store.prepareStatement("SELECT approval_id, canonical_action_sha256 FROM relay_v2_approvals WHERE native_request_id = 'nr_rej_1'").get() as { approval_id: string; canonical_action_sha256: string };
      await executeRelayV2Tool({
        store,
        grant: ctrl.grant,
        toolName: 'session_approve',
        args: { session_id: sid, approval_id: apr2Row.approval_id, decision: 'approve', expected_canonical_sha256: apr2Row.canonical_action_sha256, idempotency_key: 'apr_rej_idem' },
        pubsub: server.pubsub,
      });
      const pullApr2 = await rpc.pull({ target_id: 'r147-target', worker_incarnation_id: 'inc_r147', wait_ms: 0 });
      const aprCmd2 = pullApr2.data.commands!.find((c) => c.kind === 'approve')!;
      const rejAck = await rpc.ack({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        command_id: aprCmd2.command_id,
        attempt_token: aprCmd2.attempt_token,
        outcome: 'rejected',
        error_code: 'approval_request_not_pending',
      });
      expect(rejAck.status).toBe(200);
      const apr2After = store.prepareStatement('SELECT status, delivery_status FROM relay_v2_approvals WHERE approval_id = ?').get(apr2Row.approval_id) as { status: string; delivery_status: string };
      expect(apr2After.status).toBe('approved');
      expect(apr2After.delivery_status).toBe('invalidated');

      // Pending approval cancelled on worker incarnation replacement
      const apr3 = await rpc.submitApproval({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147',
        session_id: sid,
        lease_epoch: 1,
        native_request_id: 'nr_inc_1',
        action_kind: 'command',
        action: { argv: ['echo', '3'], cwd_rel: '.', env_keys: [] },
        display_title: 'Echo 3',
      });
      expect(apr3.status).toBe(200);
      await rpc.register({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147_v2',
        label: 'R147 Worker v2',
        kind: 'local_host',
        isolation_level: 'same_uid_advisory',
        trust_tier: 'owner_only',
        can_enforce_approvals: false,
        transport: 'worker_pull',
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex', available: true }],
        harnesses: ['codex'],
      });
      const apr3After = store.prepareStatement("SELECT status, delivery_status FROM relay_v2_approvals WHERE native_request_id = 'nr_inc_1'").get() as { status: string; delivery_status: string };
      expect(apr3After.status).toBe('cancelled');
      expect(apr3After.delivery_status).toBe('invalidated');

      // 6d. AcpStdioSession.resolveApproval full decision state-matrix: allow_once (never widens to allow_always), allow_session, deny, cancel!
      const fakeAcp = writeFakeAcpScript(dir);
      const permEvents: AcpEmittedEvent[] = [];
      const permRequests: AcpApprovalRequestEvent[] = [];
      const acpSess = await startAcpStdioSession({
        sessionId: 'sess_perm_matrix',
        harnessId: 'codex',
        cwd: dir,
        overrideBin: process.execPath,
        overrideArgs: [fakeAcp],
        onEvent: (ev) => permEvents.push(ev),
        onApprovalRequest: (req) => permRequests.push(req),
      });
      try {
        for (const [dec, expectedSub] of [
          ['allow_once', 'PERM_DECISION:allow_once'],
          ['allow_session', 'PERM_DECISION:allow_always'],
          ['deny', 'PERM_DECISION:reject_once'],
          ['cancel', 'PERM_DECISION:cancelled'],
        ] as const) {
          const prevCount = permRequests.length;
          const turnP = acpSess.sendPromptTurn('ASK_PERMISSION');
          await waitFor(() => permRequests.length > prevCount, 4_000);
          const req = permRequests[permRequests.length - 1]!;
          expect(acpSess.resolveApproval(req.native_request_id, dec)).toBe(true);
          await turnP;
          const allMsgText = permEvents.map((e) => String(e.payload?.text ?? '')).join('');
          expect(allMsgText).toContain(expectedSub);
        }
        // Attempting to widen allow_once by supplying allow_always optionId fails closed to cancelled!
        const prevCount = permRequests.length;
        const turnWiden = acpSess.sendPromptTurn('ASK_PERMISSION');
        await waitFor(() => permRequests.length > prevCount, 4_000);
        const reqWiden = permRequests[permRequests.length - 1]!;
        expect(acpSess.resolveApproval(reqWiden.native_request_id, 'allow_once', 'allow_always')).toBe(true);
        await turnWiden;
        expect(permEvents.slice(-5).map((e) => String(e.payload?.text ?? '')).join('')).toContain('PERM_DECISION:cancelled');
      } finally {
        await acpSess.stopGraceful(500);
      }

      // 6e. handleApprovals rejects credential-bearing native_request_id with 422 on an active owned session; handleAck rejects credential-bearing remote_ref_name with 422 on an owned command!
      store.prepareStatement("UPDATE relay_v2_sessions SET status = 'idle' WHERE session_id = ?").run(sid);
      const badAprId = 'nr_' + RELAY_V2_TOKEN_PREFIX + 'cafebabe'.repeat(8);
      const badAprRes = await rpc.submitApproval({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147_v2',
        session_id: sid,
        lease_epoch: 1,
        native_request_id: badAprId,
        action_kind: 'command',
        action: { argv: ['echo', 'x'], cwd_rel: '.', env_keys: [] },
        display_title: 'Bad',
      });
      expect(badAprRes.status).toBe(422);

      const badAckRes = await rpc.ack({
        target_id: 'r147-target',
        worker_incarnation_id: 'inc_r147_v2',
        session_id: sid,
        lease_epoch: 1,
        command_id: aprCmd2.command_id,
        attempt_token: 'att_x',
        outcome: 'applied',
        remote_ref_name: 'refs/heads/' + RELAY_V2_TOKEN_PREFIX + '11223344'.repeat(8),
      });
      expect(badAckRes.status).toBe(422);

      // 6f. ensureLocalUdsWorkerSecretAndGrant refuses unrecognized non-token private file WITHOUT deleting it!
      const foreignSecret = join(dir, 'foreign-private.txt');
      writeFileSync(foreignSecret, 'my-unrelated-private-note\n', { mode: 0o600 });
      chmodSync(foreignSecret, 0o600);
      expect(() => ensureLocalUdsWorkerSecretAndGrant(store, { secretPath: foreignSecret })).toThrow(/unrecognized file/);
      expect(readFileSync(foreignSecret, 'utf8')).toBe('my-unrelated-private-note\n');
    } finally {
      await server.stop();
      store.close();
    }
  });

  test('Pass-3 security & state-machine regressions: trust_tier pinning, resolved_queued approval invalidation, self-fence/stop race & stop_deadline sweep, native_unconfirmable no-lease-loop, strict expires_at/manifest_sha256, approve TTL & thought separation', async () => {
    const dir = makeTmpDir();
    const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
    let nowMs = Date.parse('2026-12-10T15:00:00.000Z');
    const server = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      now: () => nowMs,
    });
    try {
      const ctrl = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'ctrl',
        role: 'controller',
        require_route: 'loopback',
        now: new Date(nowMs),
      });
      const ownerWorker = issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'owner-host',
        role: 'worker',
        bound_target_id: 'owner-host-1',
        max_isolation_level: 'os_isolated',
        worker_trust_tier: 'owner_only',
        allowed_harnesses: ['codex'],
        require_route: 'loopback',
        now: new Date(nowMs),
      });
      const workerAuth = ownerWorker.token!;
      const rpc = new RelayV2WorkerRpcClient({
        mode: 'http',
        baseUrl: server.workerBaseUrl,
        bearerToken: workerAuth,
      });

      // 1. owner_only worker grant trying to self-downgrade to sandboxed & advertise unauthorized harness is clamped/pinned!
      const regRes = await rpc.register({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_1',
        label: 'Owner Host',
        kind: 'local_host',
        isolation_level: 'os_isolated',
        trust_tier: 'sandboxed',
        can_enforce_approvals: true,
        transport: 'worker_pull',
        allowed_workspace_roots: [dir],
        drivers: [
          { driver_id: 'acp-stdio:codex', harness_id: 'codex', available: true },
          { driver_id: 'acp-stdio:claude-code', harness_id: 'claude-code', available: true },
        ],
        harnesses: ['codex', 'claude-code'],
      });
      expect(regRes.status).toBe(200);
      const t = store.getTarget('owner-host-1')!;
      expect(t.trust_tier).toBe('owner_only');
      expect(t.harnesses).toEqual(['codex']);

      const { session: sess } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'P3 Regressions',
        harness_id: 'codex',
        driver_id: 'acp-stdio:codex',
        lease_owner_target_id: 'owner-host-1',
        workspace_handle: 'repo-p3',
        idempotency_key: 'idem_p3_main',
        request_hash: 'a'.repeat(64),
        lease_expires_at: new Date(nowMs + 30_000).toISOString(),
        expires_at: new Date(nowMs + 86_400_000).toISOString(),
        now: new Date(nowMs),
      });
      store.prepareStatement("UPDATE relay_v2_sessions SET status = 'idle', native_session_id = 'nat_p3_1' WHERE session_id = ?").run(sess.session_id);

      // 2. handleApprovals rejects non-ISO / past expires_at with 400 and preserves approved status on incarnation replacement!
      const badExp = await rpc.submitApproval({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_1',
        session_id: sess.session_id,
        lease_epoch: 1,
        native_request_id: 'nr_bad_exp',
        action_kind: 'command',
        action: { argv: ['echo', 'hi'], cwd_rel: '.', env_keys: [] },
        expires_at: 'zzzz-not-a-date',
      });
      expect(badExp.status).toBe(400);

      const goodApr = await rpc.submitApproval({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_1',
        session_id: sess.session_id,
        lease_epoch: 1,
        native_request_id: 'nr_resolved_queued',
        action_kind: 'command',
        action: { argv: ['echo', 'ok'], cwd_rel: '.', env_keys: [] },
        expires_at: new Date(nowMs + 60_000).toISOString(),
      });
      expect(goodApr.status).toBe(200);
      const aprId = (goodApr.data as { approval: { approval_id: string } }).approval.approval_id;
      const origResolvedAt = new Date(nowMs + 1_000).toISOString();
      store.prepareStatement("UPDATE relay_v2_approvals SET status = 'approved', delivery_status = 'queued', resolved_at = ? WHERE approval_id = ?").run(origResolvedAt, aprId);

      // Replace incarnation: must invalidate delivery_status WITHOUT clobbering status='approved' or resolved_at!
      await rpc.register({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_2',
        label: 'Owner Host v2',
        kind: 'local_host',
        isolation_level: 'os_isolated',
        trust_tier: 'owner_only',
        can_enforce_approvals: true,
        transport: 'worker_pull',
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex', available: true }],
        harnesses: ['codex'],
      });
      const aprAfterInc = store.prepareStatement('SELECT status, delivery_status, resolved_at FROM relay_v2_approvals WHERE approval_id = ?').get(aprId) as { status: string; delivery_status: string; resolved_at: string };
      expect(aprAfterInc.status).toBe('approved');
      expect(aprAfterInc.delivery_status).toBe('invalidated');
      expect(aprAfterInc.resolved_at).toBe(origResolvedAt);

      // 3. native_unconfirmable reconcile ACK does NOT extend lease_expires_at and does NOT spam duplicate reconcile commands on repeat sweeps!
      const sessBeforeRec = store.getSession(sess.session_id)!;
      expect(sessBeforeRec.status).toBe('reconciling');
      const prevLeaseExp = sessBeforeRec.lease_expires_at;
      const pullRec = await rpc.pull({ target_id: 'owner-host-1', worker_incarnation_id: 'winc_p3_2', wait_ms: 0 });
      const recCmd = (pullRec.data.commands ?? []).find((c) => c.kind === 'reconcile')!;
      expect(recCmd).toBeDefined();
      nowMs += 5_000;
      const recAck = await rpc.ack({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_2',
        session_id: sess.session_id,
        lease_epoch: 1,
        command_id: String(recCmd.command_id),
        attempt_token: String(recCmd.attempt_token),
        outcome: 'applied',
        reconcile_result: { outcome: 'native_unconfirmable', native_session_id: 'nat_p3_1' },
      });
      expect(recAck.status).toBe(200);
      expect(store.getSession(sess.session_id)!.lease_expires_at).toBe(prevLeaseExp);

      nowMs += 35_000;
      await rpc.heartbeat({ target_id: 'owner-host-1', worker_incarnation_id: 'winc_p3_2', sessions: [] });
      sweepRelayV2Once(store, { now: new Date(nowMs) });
      const extraRecs = store.prepareStatement("SELECT COUNT(*) as c FROM relay_v2_commands WHERE session_id = ? AND kind = 'reconcile' AND status IN ('queued', 'leased')").get(sess.session_id) as { c: number };
      expect(extraRecs.c).toBe(0);

      // 4. Stopping session past stop_deadline_at is swept to reconciling + bound grants revoked!
      const { session: stopSess } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Stop Deadline',
        harness_id: 'codex',
        driver_id: 'acp-stdio:codex',
        lease_owner_target_id: 'owner-host-1',
        workspace_handle: 'repo-p3',
        idempotency_key: 'idem_p3_stop',
        request_hash: 'b'.repeat(64),
        lease_expires_at: new Date(nowMs + 60_000).toISOString(),
        expires_at: new Date(nowMs + 86_400_000).toISOString(),
        now: new Date(nowMs),
      });
      store.prepareStatement("UPDATE relay_v2_sessions SET status = 'stopping', stop_requested_at = ?, stop_deadline_at = ? WHERE session_id = ?").run(
        new Date(nowMs - 20_000).toISOString(),
        new Date(nowMs - 1_000).toISOString(),
        stopSess.session_id,
      );
      sweepRelayV2Once(store, { now: new Date(nowMs) });
      expect(store.getSession(stopSess.session_id)!.status).toBe('reconciling');

      // 4b. Queued approve command past TTL atomically invalidates its approval delivery_status!
      const expAprCmdId = 'cmd_exp_apr_p3';
      store.prepareStatement(
        "INSERT INTO relay_v2_approvals (approval_id, session_id, event_seq, lease_epoch, worker_incarnation_id, native_request_id, action_kind, risk_tier, canonical_action_json, canonical_action_sha256, display_title, display_summary, status, delivery_status, delivery_command_id, created_at, resolved_at, expires_at) VALUES ('apr_ttl_p3', ?, 1, 1, 'winc_p3_2', 'nr_ttl_p3', 'command', 'high', '{}', ?, 'TTL', 'TTL test', 'approved', 'queued', ?, ?, ?, ?)",
      ).run(stopSess.session_id, 'a'.repeat(64), expAprCmdId, new Date(nowMs - 10_000).toISOString(), new Date(nowMs - 5_000).toISOString(), new Date(nowMs + 60_000).toISOString());
      store.prepareStatement(
        "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, 'alice-example', ?, 'owner-host-1', 'approve', 'idem_exp_apr_p3', ?, 1, '{}', 'queued', ?, ?, ?)",
      ).run(expAprCmdId, stopSess.session_id, ctrl.grant.grant_id, 'b'.repeat(64), new Date(nowMs - 10_000).toISOString(), new Date(nowMs - 10_000).toISOString(), new Date(nowMs - 1_000).toISOString());
      sweepRelayV2Once(store, { now: new Date(nowMs) });
      const ttlAprAfter = store.prepareStatement("SELECT status, delivery_status FROM relay_v2_approvals WHERE approval_id = 'apr_ttl_p3'").get() as { status: string; delivery_status: string };
      expect(ttlAprAfter.status).toBe('approved');
      expect(ttlAprAfter.delivery_status).toBe('invalidated');

      // 5. agent_thought_chunk is NOT concatenated into message.complete, and prompt JSON-RPC error returns rejected!
      const fakeAcp = writeFakeAcpScript(dir);
      const events: AcpEmittedEvent[] = [];
      const acpSess = await startAcpStdioSession({
        sessionId: 'sess_thought_p3',
        harnessId: 'codex',
        cwd: dir,
        overrideBin: process.execPath,
        overrideArgs: [fakeAcp],
        onEvent: (ev) => events.push(ev),
      });
      try {
        await acpSess.sendPromptTurn('THOUGHT_THEN_ANSWER');
        const completeEv = events.find((e) => e.kind === 'message.complete');
        expect(completeEv).toBeDefined();
        expect(String(completeEv!.payload?.text)).toBe('VISIBLE_ANSWER');
        expect(String(completeEv!.payload?.text)).not.toContain('INTERNAL_THOUGHT_TRACE');

        const rejRes = await acpSess.steer('REJECT_PROMPT', 'auto');
        expect(rejRes.delivery_state).toBe('rejected');
        expect(rejRes.confirmed).toBe(false);

        // 5b. Split secret across agent_thought_chunk notifications is redacted by streaming hold-back sanitizer with top-level redacted:true!
        const thoughtBefore = events.length;
        await acpSess.sendPromptTurn('SPLIT_THOUGHT_SECRET');
        const thoughtEvs = events.slice(thoughtBefore);
        expect(thoughtEvs.some((e) => e.kind === 'notice' && e.redacted === true)).toBe(true);
        expect(JSON.stringify(thoughtEvs)).not.toContain('d4c3b2a1');
      } finally {
        await acpSess.stopGraceful(500);
      }

      // 6. OPENCLAW_HOME protected from untrusted cwd .env; non-worker grant gets 403 worker_role_required on /worker/pull
      expect(isCwdDotenvProtectedKey('OPENCLAW_HOME')).toBe(true);
      const ctrlAuth = ctrl.token!;
      const ctrlRpc = new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: server.workerBaseUrl, bearerToken: ctrlAuth });
      const nonWorkerPull = await ctrlRpc.pull({ target_id: 'owner-host-1', worker_incarnation_id: 'winc_p3_2', wait_ms: 0 });
      expect(nonWorkerPull.status).toBe(403);

      // 7. Reconcile native_running on a stop_deadline-expired session refreshes stop_deadline_at & enqueues fresh stop_session (no ping-pong)!
      const pullStopRec = await rpc.pull({ target_id: 'owner-host-1', worker_incarnation_id: 'winc_p3_2', wait_ms: 0 });
      const stopRecCmd = (pullStopRec.data.commands ?? []).find((c) => c.kind === 'reconcile' && c.session_id === stopSess.session_id)!;
      expect(stopRecCmd).toBeDefined();
      const aliveRecAck = await rpc.ack({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_2',
        session_id: stopSess.session_id,
        lease_epoch: 1,
        command_id: stopRecCmd.command_id,
        attempt_token: stopRecCmd.attempt_token,
        outcome: 'applied',
        reconcile_result: { outcome: 'native_running', native_session_id: 'nat_stop_alive' },
      });
      expect(aliveRecAck.status).toBe(200);
      const stopSessAfter = store.getSession(stopSess.session_id)!;
      expect(stopSessAfter.status).toBe('stopping');
      expect(Date.parse(stopSessAfter.stop_deadline_at!)).toBeGreaterThan(nowMs);
      const freshStop = store.prepareStatement("SELECT command_id FROM relay_v2_commands WHERE session_id = ? AND kind = 'stop' AND status = 'queued'").get(stopSess.session_id);
      expect(freshStop).toBeTruthy();
      sweepRelayV2Once(store, { now: new Date(nowMs) });
      expect(store.getSession(stopSess.session_id)!.status).toBe('stopping');

      // 8. ACP v2 driver with supports_proven_mid_turn_steer:true & supports_queued_prompt:false pulls mid-turn steer while running!
      await rpc.register({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_2',
        label: 'Owner Host v2 Steer',
        kind: 'local_host',
        isolation_level: 'os_isolated',
        trust_tier: 'owner_only',
        can_enforce_approvals: true,
        transport: 'worker_pull',
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex', available: true, supports_proven_mid_turn_steer: true, supports_queued_prompt: false }],
        harnesses: ['codex'],
      });
      const { session: steerSess } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Mid-turn Steer Pull',
        harness_id: 'codex',
        driver_id: 'acp-stdio:codex',
        lease_owner_target_id: 'owner-host-1',
        workspace_handle: 'repo-p3',
        idempotency_key: 'idem_p4_mid_steer',
        request_hash: 'c'.repeat(64),
        lease_expires_at: new Date(nowMs + 60_000).toISOString(),
        expires_at: new Date(nowMs + 86_400_000).toISOString(),
        now: new Date(nowMs),
      });
      store.prepareStatement("UPDATE relay_v2_sessions SET status = 'running' WHERE session_id = ?").run(steerSess.session_id);
      store.prepareStatement(
        "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES ('cmd_mid_steer_p4', ?, 'alice-example', ?, 'owner-host-1', 'steer', 'idem_mid_steer_p4', ?, 1, ?, 'queued', ?, ?, ?)",
      ).run(steerSess.session_id, ctrl.grant.grant_id, 'd'.repeat(64), JSON.stringify({ text: 'nudge', mode: 'auto' }), new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), new Date(nowMs + 60_000).toISOString());
      const pullMid = await rpc.pull({ target_id: 'owner-host-1', worker_incarnation_id: 'winc_p3_2', wait_ms: 0 });
      expect((pullMid.data.commands ?? []).some((c) => c.command_id === 'cmd_mid_steer_p4')).toBe(true);

      // 9. resolved_queued approval whose approval.expires_at passes is untouched by sweeper; approve ACK outcome_unknown preserves status & invalidates delivery_status
      const resExpAt = new Date(nowMs - 5_000).toISOString();
      store.prepareStatement(
        "INSERT INTO relay_v2_approvals (approval_id, session_id, event_seq, lease_epoch, worker_incarnation_id, native_request_id, action_kind, risk_tier, canonical_action_json, canonical_action_sha256, display_title, display_summary, status, delivery_status, created_at, resolved_at, expires_at) VALUES ('apr_res_exp_p5', ?, 2, 1, 'winc_p3_2', 'nr_res_exp_p5', 'command', 'high', '{}', ?, 'ResExp', 'ResExp', 'approved', 'queued', ?, ?, ?)",
      ).run(steerSess.session_id, 'f'.repeat(64), resExpAt, resExpAt, new Date(nowMs - 1_000).toISOString());
      sweepRelayV2Once(store, { now: new Date(nowMs) });
      const resExpRow = store.prepareStatement("SELECT status, delivery_status, resolved_at FROM relay_v2_approvals WHERE approval_id = 'apr_res_exp_p5'").get() as { status: string; delivery_status: string; resolved_at: string };
      expect(resExpRow.status).toBe('approved');
      expect(resExpRow.delivery_status).toBe('queued');
      expect(resExpRow.resolved_at).toBe(resExpAt);

      // 10. getSanitizeOptsForSession tracks live target allowed_workspace_roots (never pinned to stale pre-handoff target)
      const rootB = join(dir, 'target-b-root');
      mkdirSync(rootB, { recursive: true });
      store.prepareStatement('UPDATE relay_v2_targets SET allowed_workspace_roots_json = ? WHERE target_id = ?').run(JSON.stringify([rootB]), 'owner-host-1');
      expect(store.getSanitizeOptsForSession(steerSess.session_id).allowedWorkspaceRoots).toContain(rootB);

      // 11. approve ACK outcome_unknown preserves status & resolved_at, invalidates delivery_status, and moves session to reconciling
      store.prepareStatement("UPDATE relay_v2_sessions SET status = 'idle' WHERE session_id = ?").run(steerSess.session_id);
      store.prepareStatement("UPDATE relay_v2_approvals SET delivery_command_id = 'cmd_apr_unk_p6' WHERE approval_id = 'apr_res_exp_p5'").run();
      store.prepareStatement(
        "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, attempt_token, attempt_expires_at, created_at, updated_at, expires_at) VALUES ('cmd_apr_unk_p6', ?, 'alice-example', ?, 'owner-host-1', 'approve', 'idem_apr_unk_p6', ?, 1, ?, 'leased', 'att1', ?, ?, ?, ?)",
      ).run(steerSess.session_id, ctrl.grant.grant_id, 'e'.repeat(64), JSON.stringify({ approval_id: 'apr_res_exp_p5', decision: 'approve' }), new Date(nowMs + 60_000).toISOString(), new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), new Date(nowMs + 120_000).toISOString());
      const aprUnkAck = await rpc.ack({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_2',
        session_id: steerSess.session_id,
        lease_epoch: 1,
        command_id: 'cmd_apr_unk_p6',
        attempt_token: 'att1',
        outcome: 'outcome_unknown',
      });
      expect(aprUnkAck.status).toBe(200);
      const aprAfterUnk = store.prepareStatement("SELECT status, delivery_status, resolved_at FROM relay_v2_approvals WHERE approval_id = 'apr_res_exp_p5'").get() as { status: string; delivery_status: string; resolved_at: string };
      expect(aprAfterUnk.status).toBe('approved');
      expect(aprAfterUnk.delivery_status).toBe('invalidated');
      expect(aprAfterUnk.resolved_at).toBe(resExpAt);
      expect(store.getSession(steerSess.session_id)?.status).toBe('reconciling');

      // 12. Live reconciling session heartbeat returns session_reconciling WITHOUT adding to kill_session_ids
      const hbRec = await rpc.heartbeat({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_2',
        sessions: [{ session_id: steerSess.session_id, lease_epoch: 1 }],
        command_leases: [],
      });
      expect(hbRec.status).toBe(200);
      const hbRecSess = (hbRec.data.sessions as Array<{ session_id: string; accepted: boolean; fenced_reason?: string }>).find((s) => s.session_id === steerSess.session_id);
      expect(hbRecSess?.accepted).toBe(false);
      expect(hbRecSess?.fenced_reason).toBe('session_reconciling');
      expect((hbRec.data.kill_session_ids as string[]) ?? []).not.toContain(steerSess.session_id);

      // 13. handing_off session preserves message.complete WAL events when batch carries observational session.state: idle
      store.prepareStatement("UPDATE relay_v2_sessions SET status = 'handing_off' WHERE session_id = ?").run(steerSess.session_id);
      const hoEvRes = await rpc.pushEvents({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_2',
        session_id: steerSess.session_id,
        lease_epoch: 1,
        events: [
          { event_id: 'ev_ho_msg_p6', ts: new Date(nowMs).toISOString(), kind: 'message.complete', payload: { text: 'preserved during handoff' } },
          { event_id: 'ev_ho_idle_p6', ts: new Date(nowMs).toISOString(), kind: 'session.state', payload: { status: 'idle' } },
        ],
      });
      expect(hoEvRes.status).toBe(200);
      expect(store.getSession(steerSess.session_id)?.status).toBe('handing_off');
      expect(store.readSessionEvents(steerSess.session_id, { afterSeq: 0, limit: 200 }).events.some((e) => e.event_id === 'ev_ho_msg_p6')).toBe(true);

      // 14. Cross-target workspace-root & command-ID oracle resistance on /worker/approvals and /worker/ack
      const foreignWg = issueRelayV2Grant(store, {
        principal_id: 'bob-example',
        label: 'foreign-b',
        role: 'worker',
        bound_target_id: 'foreign-host-b',
        max_isolation_level: 'same_uid_advisory',
        worker_trust_tier: 'owner_only',
        allowed_harnesses: ['codex'],
        require_route: 'loopback',
        now: new Date(nowMs),
      });
      const foreignRpc = new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: server.workerBaseUrl, bearerToken: foreignWg.token! });
      await foreignRpc.register({
        target_id: 'foreign-host-b',
        worker_incarnation_id: 'winc_foreign_b',
        label: 'Foreign',
        kind: 'local_host',
        isolation_level: 'same_uid_advisory',
        trust_tier: 'owner_only',
        can_enforce_approvals: false,
        transport: 'worker_pull',
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex', available: true }],
        harnesses: ['codex'],
      });
      const oracleAppr = await foreignRpc.submitApproval({
        target_id: 'foreign-host-b',
        worker_incarnation_id: 'winc_foreign_b',
        session_id: steerSess.session_id,
        lease_epoch: 1,
        native_request_id: join(rootB, 'probe.txt'),
        action_kind: 'command',
        action: { argv: ['ls'], cwd_rel: '.', env_keys: [] },
      });
      expect(oracleAppr.status).toBe(409);
      const oracleAck = await foreignRpc.ack({
        target_id: 'foreign-host-b',
        worker_incarnation_id: 'winc_foreign_b',
        session_id: steerSess.session_id,
        lease_epoch: 1,
        command_id: 'cmd_apr_unk_p6',
        attempt_token: 'att1',
        outcome: 'applied',
        remote_ref_name: join(rootB, 'probe.txt'),
      });
      expect(oracleAck.status).toBe(409);

      // 15. Unverified-fork fence_stop is delivered on pull and re-queued by sweeper even though source status='cancelled'
      const { session: forkSess } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Fork Fence Stop',
        harness_id: 'codex',
        driver_id: 'acp-stdio:codex',
        lease_owner_target_id: 'owner-host-1',
        workspace_handle: 'repo-p3',
        idempotency_key: 'idem_fork_stop_p6',
        request_hash: 'a'.repeat(64),
        lease_expires_at: new Date(nowMs + 60_000).toISOString(),
        expires_at: new Date(nowMs + 86_400_000).toISOString(),
        now: new Date(nowMs),
      });
      store.prepareStatement("UPDATE relay_v2_sessions SET status = 'cancelled', stop_reason = 'forked_while_source_unverified' WHERE session_id = ?").run(forkSess.session_id);
      store.prepareStatement(
        "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES ('cmd_fence_stop_p6', ?, 'alice-example', ?, 'owner-host-1', 'stop', ?, ?, 1, ?, 'queued', ?, ?, ?)",
      ).run(forkSess.session_id, ctrl.grant.grant_id, `fence_stop:${forkSess.session_id}:idem1`, 'a'.repeat(64), JSON.stringify({ mode: 'stop_session', reason: 'forked_while_source_unverified' }), new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), new Date(nowMs + 86_400_000).toISOString());
      const pullFork = await rpc.pull({ target_id: 'owner-host-1', worker_incarnation_id: 'winc_p3_2', wait_ms: 0 });
      const leasedFence = (pullFork.data.commands ?? []).find((c) => c.command_id === 'cmd_fence_stop_p6');
      expect(leasedFence).toBeDefined();
      // Expire its attempt lease -> sweeper must re-queue fence_stop (never cancel as obsolete)
      store.prepareStatement("UPDATE relay_v2_commands SET attempt_expires_at = ? WHERE command_id = 'cmd_fence_stop_p6'").run(new Date(nowMs - 1_000).toISOString());
      const swFork = sweepRelayV2Once(store, { now: new Date(nowMs) });
      expect(swFork.requeued_stop_commands).toContain('cmd_fence_stop_p6');
      const pullFork2 = await rpc.pull({ target_id: 'owner-host-1', worker_incarnation_id: 'winc_p3_2', wait_ms: 0 });
      const leasedFence2 = (pullFork2.data.commands ?? []).find((c) => c.command_id === 'cmd_fence_stop_p6');
      expect(leasedFence2).toBeDefined();
      const tok2 = leasedFence2!.attempt_token;
      const ackFork = await rpc.ack({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_2',
        session_id: forkSess.session_id,
        lease_epoch: 1,
        command_id: 'cmd_fence_stop_p6',
        attempt_token: tok2,
        outcome: 'applied',
        stop_confirmed: true,
      });
      expect(ackFork.status).toBe(200);

      // 16. Handoff stage/activate inherit initiating grant (not original session start grant)
      const secondCtrl = issueRelayV2Grant(store, {
        principal_id: 'carol-example',
        label: 'ctrl-2',
        role: 'controller',
        require_route: 'loopback',
        now: new Date(nowMs),
      });
      const { session: hoSess } = store.createSession({
        owner_principal_id: 'alice-example',
        grant_id: ctrl.grant.grant_id,
        title: 'Handoff Grant Propagation',
        harness_id: 'codex',
        driver_id: 'acp-stdio:codex',
        lease_owner_target_id: 'owner-host-1',
        workspace_handle: 'repo-p3',
        idempotency_key: 'idem_ho_grant_p6',
        request_hash: 'b'.repeat(64),
        lease_expires_at: new Date(nowMs + 60_000).toISOString(),
        expires_at: new Date(nowMs + 86_400_000).toISOString(),
        now: new Date(nowMs),
      });
      store.prepareStatement("UPDATE relay_v2_sessions SET status = 'handing_off' WHERE session_id = ?").run(hoSess.session_id);
      store.prepareStatement(
        "INSERT INTO relay_v2_handoffs (handoff_id, session_id, idempotency_key, request_hash, from_target_id, to_target_id, from_epoch, to_epoch, to_harness_id, to_driver_id, strategy, phase, created_at, updated_at, export_deadline_at) VALUES ('ho_grant_p6', ?, 'idem_ho_p6', ?, 'owner-host-1', 'foreign-host-b', 1, 2, 'codex', 'acp-stdio:codex', 'patch_bundle', 'exporting', ?, ?, ?)",
      ).run(hoSess.session_id, 'b'.repeat(64), new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), new Date(nowMs + 60_000).toISOString());
      store.prepareStatement(
        "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, attempt_token, attempt_expires_at, created_at, updated_at, expires_at) VALUES ('cmd_ho_exp_p6', ?, 'carol-example', ?, 'owner-host-1', 'handoff_export', 'idem_ho_exp_p6', ?, 1, ?, 'leased', 'att2', ?, ?, ?, ?)",
      ).run(hoSess.session_id, secondCtrl.grant.grant_id, 'b'.repeat(64), JSON.stringify({ handoff_id: 'ho_grant_p6' }), new Date(nowMs + 60_000).toISOString(), new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), new Date(nowMs + 120_000).toISOString());
      const hoExpAck = await rpc.ack({
        target_id: 'owner-host-1',
        worker_incarnation_id: 'winc_p3_2',
        session_id: hoSess.session_id,
        lease_epoch: 1,
        command_id: 'cmd_ho_exp_p6',
        attempt_token: 'att2',
        outcome: 'applied',
        source_quiesced: true,
        bundle_artifact_ref: 'art_bundle_p6',
        transcript_artifact_ref: 'art_tx_p6',
        manifest_sha256: 'c'.repeat(64),
        resolved_transport: 'patch_bundle',
      });
      expect(hoExpAck.status).toBe(200);
      const stageCmdRow = store.prepareStatement("SELECT principal_id, grant_id FROM relay_v2_commands WHERE session_id = ? AND kind = 'handoff_stage'").get(hoSess.session_id) as { principal_id: string; grant_id: string };
      expect(stageCmdRow.principal_id).toBe('carol-example');
      expect(stageCmdRow.grant_id).toBe(secondCtrl.grant.grant_id);
    } finally {
      await server.stop();
      store.close();
    }
  });
});
