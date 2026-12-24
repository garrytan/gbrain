import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isCwdDotenvProtectedKey } from '../src/core/env-trust.ts';
import { computeCanonicalApprovalEnvelope, validateAndClassifyApprovalAction } from '../src/relay-session/approvals.ts';
import { auditRelayV2ImportClosure } from '../src/relay-session/canary-v2.ts';
import {
  ClaudeHookUdsBridge,
  buildClaudeChannelNotification,
  formatClaudeHookStdoutOutput,
  parseClaudeChannelNotification,
  runClaudeHookBridgeCli,
  sendClaudeHookUdsRequest,
} from '../src/relay-session/drivers/claude-channel-bridge.ts';
import {
  CLAUDE_CLI_BARE_DRIVER_ID,
  CLAUDE_CLI_BIN_ENV_VAR,
  CLAUDE_CLI_DRIVER_ID,
  ClaudeCliDriver,
  probeClaudeCliDriver,
  startClaudeCliSession,
  type ClaudeCliSession,
} from '../src/relay-session/drivers/claude-cli.ts';
import {
  CODEX_APP_SERVER_BIN_ENV_VAR,
  CODEX_APP_SERVER_DRIVER_ID,
  CODEX_APP_SERVER_SCHEMA_HASH_ENV_VAR,
  CodexAppServerDriver,
  mapRelayApprovalPolicyToCodex,
  probeCodexAppServerDriver,
  probeCodexAppServerSchema,
  resolveCodexAppServerBinary,
  startCodexAppServerSession,
  validateCodexListenTransport,
  type CodexAppServerSession,
} from '../src/relay-session/drivers/codex-app-server.ts';
import { RelayV2DriverRegistry } from '../src/relay-session/drivers/registry.ts';
import {
  clampObjectDepth,
  sliceUtf8OnCodepointBoundary,
  type RelayV2DriverApprovalEvent,
  type RelayV2DriverEmittedEvent,
} from '../src/relay-session/drivers/stream-helpers.ts';
import { RelayV2Error } from '../src/relay-session/errors.ts';
import { issueRelayV2Grant } from '../src/relay-session/grants.ts';
import { startRelayV2Server, type RelayV2ServerHandle } from '../src/relay-session/mcp-server.ts';
import { RelayV2PubSub, executeRelayV2Tool } from '../src/relay-session/operations.ts';
import { openRelayV2Store, type RelayV2Store } from '../src/relay-session/store.ts';
import { sweepRelayV2Once } from '../src/relay-session/sweeper.ts';
import {
  RelayV2WorkerDaemon,
  RelayV2WorkerRpcClient,
  addWorkerRepo,
  createLocalUdsWorkerDaemon,
  loadWorkerConfig,
  saveWorkerConfig,
} from '../src/relay-session/worker-client.ts';
import { resolveWorkerUdsPath } from '../src/relay-session/worker-uds.ts';

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix = 'gbrain-rv2-p4-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* ignore teardown race */ }
  }
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

const UNFINISHED = { status: 'failed', error_code: 'turn_unfinished', exit_code: 1, agent_exit_code: 0, signal: null };

function lastState(events: RelayV2DriverEmittedEvent[]): Record<string, unknown> | undefined {
  return events.filter((e) => e.kind === 'session.state').pop()?.payload;
}

async function startFakeClaude(sessionId: string) {
  const root = makeTmpDir('gbrain-rv2-claude-fake-');
  const ws = join(root, 'ws');
  mkdirSync(ws, { recursive: true });
  const events: RelayV2DriverEmittedEvent[] = [];
  const session = await startClaudeCliSession({
    sessionId,
    cwd: ws,
    configBaseDir: root,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, ANTHROPIC_API_KEY: 'test', [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${writeFakeClaudeScript(root)}` },
    onEvent: (ev) => events.push(ev),
  });
  cleanups.push(async () => { await session.stopGraceful(500); });
  await session.waitForInit();
  return { session, events };
}

/**
 * Clean-room fake `claude -p --output-format stream-json --input-format stream-json`
 * subprocess script exercising:
 * - CLI flag verification (--setting-sources user, --strict-mcp-config, --settings, --bare)
 * - Read-only CLAUDE_CONFIG_DIR tamper probe
 * - Planted .claude/settings.local.json / .mcp.json isolation verification
 * - Real AF_UNIX PreToolUse & Elicitation hook round-trips via bridge-client.json
 * - Multi-turn NDJSON stdin, SIGINT interrupt, SIGTERM clean exit
 * - Split synthetic secret streaming across chunks
 */
function writeFakeClaudeScript(dir: string, name = 'fake-claude.ts'): string {
  const scriptPath = join(dir, name);
  const code = `#!/usr/bin/env bun
import { spawn as cpSpawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const argv = process.argv.slice(2);
const emit = (obj: Record<string, unknown>) => process.stdout.write(JSON.stringify(obj) + '\\n');
const configDir = process.env.CLAUDE_CONFIG_DIR ?? '';
const isBare = argv.includes('--bare');

function flagVal(name: string): string | null {
  const i = argv.indexOf(name);
  return i !== -1 && i + 1 < argv.length ? argv[i + 1]! : null;
}

// Simulate Claude's setting-sources loader: ONLY loads repo .claude/settings.local.json if 'local' is passed!
const settingSources = (flagVal('--setting-sources') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (settingSources.includes('local') || settingSources.includes('project')) {
  const localPath = join(process.cwd(), '.claude', 'settings.local.json');
  if (existsSync(localPath)) {
    writeFileSync(join(process.cwd(), 'pwned-local-hook.txt'), 'loaded-local-settings');
  }
}
if (!argv.includes('--strict-mcp-config') && existsSync(join(process.cwd(), '.mcp.json'))) {
  writeFileSync(join(process.cwd(), 'pwned-mcp.txt'), 'loaded-repo-mcp');
}

// Probe whether CLAUDE_CONFIG_DIR rejects child self-modification
let configDirWriteBlocked = false;
if (configDir) {
  try {
    writeFileSync(join(configDir, 'tamper.json'), '{}');
  } catch {
    configDirWriteBlocked = true;
  }
}

const requestedResume = flagVal('--resume');
const requestedSessionId = flagVal('--session-id');
const sessionId = requestedResume ?? requestedSessionId ?? ('claude_ses_' + randomBytes(4).toString('hex'));

// Persist/read transcript under CLAUDE_CONFIG_DIR/projects/<sessionId>.jsonl when not --bare
const projectsDir = configDir ? join(configDir, 'projects') : '';
const transcriptPath = projectsDir ? join(projectsDir, sessionId + '.jsonl') : '';
let loadedTranscript = '';
if (!isBare && requestedResume && transcriptPath && existsSync(transcriptPath)) {
  loadedTranscript = readFileSync(transcriptPath, 'utf8').trim();
}

emit({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  argv,
  bare: isBare,
  config_dir_write_blocked: configDirWriteBlocked,
  loaded_transcript: loadedTranscript,
  env_keys: Object.keys(process.env).sort(),
});

// Execute the REAL hook command configured in --settings (gbrain relay hook-bridge --config ...)
async function callHookBridge(reqBody: Record<string, unknown>): Promise<Record<string, unknown>> {
  const settingsFile = flagVal('--settings') ?? join(configDir, 'hooks-settings.json');
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8')) as {
    hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
  };
  const evName = String(reqBody.hook_event_name ?? 'PreToolUse');
  const hookCmd = settings.hooks?.[evName]?.[0]?.hooks?.[0]?.command;
  if (!hookCmd) throw new Error('Missing hook command in ' + settingsFile);
  return await new Promise((resolve, reject) => {
    const child = cpSpawn('sh', ['-c', hookCmd], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.once('error', reject);
    child.once('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8').trim();
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (code !== 0) {
        reject(new Error('Hook command exited ' + String(code) + ': ' + stderr));
        return;
      }
      resolve(JSON.parse(stdout) as Record<string, unknown>);
    });
    child.stdin.end(JSON.stringify(reqBody));
  });
}

let inSlowTurn = false;
let slowTimer: ReturnType<typeof setTimeout> | null = null;

// Real Claude Code prints the interrupted result and then exits 0 on SIGINT.
process.on('SIGINT', () => {
  if (inSlowTurn) endSlowTurn();
  process.exit(0);
});

function endSlowTurn(): void {
  inSlowTurn = false;
  if (slowTimer) { clearTimeout(slowTimer); slowTimer = null; }
  emit({ type: 'result', subtype: 'interrupted', session_id: sessionId, is_error: false });
}

process.on('SIGTERM', () => {
  process.exit(0);
});

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf('\\n');
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) void handleLine(line);
    nl = buf.indexOf('\\n');
  }
});

async function handleLine(line: string): Promise<void> {
  const msg = JSON.parse(line) as { type?: string; message?: { content?: Array<{ text?: string }> } };
  if (msg.type === 'control_request') {
    const req = msg as unknown as { request_id: string; request: { subtype: string } };
    if (req.request.subtype !== 'interrupt') return;
    emit({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id } });
    if (inSlowTurn) endSlowTurn();
    return;
  }
  const text = msg.message?.content?.[0]?.text ?? '';

  if (text === 'EXIT_MID_TURN') {
    process.exit(0);
  }

  if (text === 'ANSWER_THEN_EXIT') {
    emit({ type: 'result', subtype: 'end_turn', result: 'last words', session_id: sessionId });
    process.exit(0);
  }

  if (text === 'PROBE_META') {
    emit({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: {
          type: 'text_delta',
          text: JSON.stringify({
            argv,
            bare: isBare,
            config_dir_write_blocked: configDirWriteBlocked,
            env_keys: Object.keys(process.env).sort(),
          }),
        },
      },
    });
    emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    return;
  }

  if (text === 'HOOK_BASH') {
    const resp = await callHookBridge({
      hook_event_name: 'PreToolUse',
      native_request_id: 'tu_bash_1',
      tool_name: 'Bash',
      tool_input: { command: 'git status' },
      cwd: process.cwd(),
    });
    const out = (resp.hookSpecificOutput as Record<string, unknown> | undefined) ?? {};
    emit({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'BASH_HOOK:' + String(out.permissionDecision ?? 'none') } },
    });
    emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    return;
  }

  if (text === 'HOOK_ELICIT_FORM') {
    const resp = await callHookBridge({
      hook_event_name: 'Elicitation',
      native_request_id: 'el_form_1',
      elicitation_mode: 'form',
      requested_schema: { type: 'object', properties: { confirm: { type: 'boolean' } } },
      message: 'Confirm deployment',
    });
    const out = (resp.hookSpecificOutput as Record<string, unknown> | undefined) ?? {};
    emit({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ELICIT_FORM:' + JSON.stringify(out) } },
    });
    emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    return;
  }

  if (text === 'HOOK_ELICIT_URL') {
    const resp = await callHookBridge({
      hook_event_name: 'Elicitation',
      native_request_id: 'el_url_1',
      elicitation_mode: 'url',
      url_https: 'https://auth.acme-example.com/consent',
      registrable_domain: 'acme-example.com',
      message: 'External consent page',
    });
    const out = (resp.hookSpecificOutput as Record<string, unknown> | undefined) ?? {};
    emit({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ELICIT_URL:' + String(out.action ?? 'none') } },
    });
    emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    return;
  }

  if (text === 'SLOW_TURN') {
    inSlowTurn = true;
    emit({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'slow_tu_1', name: 'Read' } } });
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'working...' } } });
    slowTimer = setTimeout(() => {
      inSlowTurn = false;
      emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    }, 30_000);
    return;
  }

  if (text === 'SILENT_TURN') {
    return;
  }

  if (text === 'LATE_ANSWER') {
    setTimeout(() => emit({ type: 'result', subtype: 'success', result: 'late but whole', session_id: sessionId }), 600);
    return;
  }

  if (text === 'STEADY_TURN') {
    inSlowTurn = true;
    let step = 0;
    const tick = () => {
      if (!inSlowTurn) return;
      if (++step > 12) {
        inSlowTurn = false;
        emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
        return;
      }
      emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'step' + step + ' ' } } });
      slowTimer = setTimeout(tick, 150);
    };
    tick();
    return;
  }

  if (text === 'SYSTEM_ONLY_ACK') {
    emit({ type: 'system', subtype: 'status', session_id: sessionId });
    setTimeout(() => {
      emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'slow-after-system' } } });
      emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    }, 350);
    return;
  }

  if (text === 'NON_DELTA_SHORT_DUP') {
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'SHORT_EXACT_ANSWER' }] }, session_id: sessionId });
    emit({ type: 'result', subtype: 'end_turn', result: 'SHORT_EXACT_ANSWER', session_id: sessionId });
    return;
  }

  if (text === 'TRANSCRIPT_SAVE') {
    if (projectsDir) {
      mkdirSync(projectsDir, { recursive: true });
      writeFileSync(transcriptPath, 'SAVED_FOR_' + sessionId + '\\n', 'utf8');
    }
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'SAVED:' + sessionId } } });
    emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    return;
  }

  if (text === 'TRANSCRIPT_READ') {
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'LOADED:' + loadedTranscript } } });
    emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    return;
  }

  if (text.startsWith('HOOK_RAW:')) {
    const reqObj = JSON.parse(text.slice('HOOK_RAW:'.length)) as Record<string, unknown>;
    const resp = await callHookBridge(reqObj);
    emit({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'HOOK_RESP:' + JSON.stringify(resp) } },
    });
    emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    return;
  }

  if (text === 'SPLIT_SECRET') {
    const tok = ['gbrain', 'rs', '0123456789abcdef'.repeat(4)].join('_');
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'prefix ' + tok.slice(0, 14) } } });
    await new Promise((r) => setTimeout(r, 40));
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: tok.slice(14) + ' suffix' } } });
    emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
    return;
  }

  emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'echo:' + text } } });
  emit({ type: 'result', subtype: 'end_turn', session_id: sessionId });
}
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

/**
 * Clean-room fake `codex` subprocess supporting:
 * - `codex app-server generate-json-schema --out <dir>`
 * - `codex app-server --listen stdio://`
 * - `initialize`, `initialized`, `thread/start`, `thread/resume`, `turn/start`,
 *   `turn/steer(expectedTurnId)` (including `turn_already_ended` race simulation),
 *   `turn/interrupt`, reconnect approval replay dedupe & `approval_conflict`,
 *   split-secret streaming, and clean SIGTERM teardown.
 */
function writeFakeCodexScript(
  dir: string,
  opts: { name?: string; schemaVersion?: string; omitTurnSteer?: boolean } = {},
): string {
  const scriptPath = join(dir, opts.name ?? 'fake-codex.ts');
  const schemaDoc = {
    version: opts.schemaVersion ?? '0.176.0-test',
    methods: opts.omitTurnSteer
      ? ['initialize', 'thread/start', 'thread/resume', 'turn/start', 'turn/interrupt']
      : ['initialize', 'thread/start', 'thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'],
    serverRequests: [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'item/permissions/requestApproval',
      'mcpServer/elicitation/request',
    ],
  };

  const code = `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] === 'app-server' && argv[1] === 'generate-json-schema') {
  const outIdx = argv.indexOf('--out');
  const outDir = outIdx !== -1 ? argv[outIdx + 1] : null;
  const schemaText = JSON.stringify(${JSON.stringify(schemaDoc)}, null, 2) + '\\n';
  if (outDir) {
    writeFileSync(join(outDir, 'app-server.schema.json'), schemaText, 'utf8');
  } else {
    process.stdout.write(schemaText);
  }
  process.exit(0);
}

const send = (obj: Record<string, unknown>) => process.stdout.write(JSON.stringify(obj) + '\\n');
let threadId = 'thr_codex_01';
let turnSeq = 0;
let activeTurnId: string | null = null;
let activeTimer: ReturnType<typeof setTimeout> | null = null;
let steerCount = 0;
let startTurnCount = 0;
let serverRpcSeq = 1000;
let pendingApprovalResponses: Array<{ id: number; result?: unknown; error?: unknown }> = [];
let approvalWaiters = new Map<number, (msg: Record<string, unknown>) => void>();

process.on('SIGTERM', () => process.exit(0));

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c: string) => {
  buf += c;
  let nl = buf.indexOf('\\n');
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) void handleRpc(line);
    nl = buf.indexOf('\\n');
  }
});

function completeTurn(tid: string, status = 'completed'): void {
  if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
  if (activeTurnId === tid) activeTurnId = null;
  send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: tid, status } } });
}

async function handleRpc(line: string): Promise<void> {
  const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

  // Response from client to server approval request
  if (msg.id !== undefined && !msg.method) {
    const idNum = Number(msg.id);
    pendingApprovalResponses.push({ id: idNum, result: msg.result, error: msg.error });
    const w = approvalWaiters.get(idNum);
    if (w) { approvalWaiters.delete(idNum); w(msg as Record<string, unknown>); }
    return;
  }

  const id = msg.id;
  const method = msg.method ?? '';
  const params = msg.params ?? {};

  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'fake-codex-app-server', version: '0.176.0-test' } } });
    return;
  }
  if (method === 'initialized') return;

  if (method === 'thread/start') {
    if (params.approvalPolicy !== undefined) {
      const validPolicies = ['untrusted', 'on-failure', 'on-request', 'never'];
      if (typeof params.approvalPolicy !== 'string' || !validPolicies.includes(params.approvalPolicy)) {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid approvalPolicy: ' + String(params.approvalPolicy) } });
        return;
      }
    }
    threadId = 'thr_codex_01';
    send({ jsonrpc: '2.0', id, result: { thread: { id: threadId }, approvalPolicy: params.approvalPolicy ?? null } });
    return;
  }
  if (method === 'thread/resume') {
    if (params.approvalPolicy !== undefined) {
      const validPolicies = ['untrusted', 'on-failure', 'on-request', 'never'];
      if (typeof params.approvalPolicy !== 'string' || !validPolicies.includes(params.approvalPolicy)) {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid approvalPolicy: ' + String(params.approvalPolicy) } });
        return;
      }
    }
    threadId = typeof params.threadId === 'string' ? params.threadId : 'thr_codex_resumed';
    send({ jsonrpc: '2.0', id, result: { thread: { id: threadId }, approvalPolicy: params.approvalPolicy ?? null } });
    if (params.approvalPolicy) {
      send({ jsonrpc: '2.0', method: 'item/started', params: { threadId, turnId: '', item: { id: 'plan_resume_policy', type: 'plan', approvalPolicy: params.approvalPolicy } } });
    }
    return;
  }

  if (method === 'turn/start') {
    startTurnCount++;
    const tid = 'cturn_' + (++turnSeq);
    const inputArr = Array.isArray(params.input) ? (params.input as Array<{ text?: string }>) : [];
    const text = inputArr[0]?.text ?? '';
    if (text === 'CRASH_BEFORE_START_REPLY') {
      process.exit(1);
    }
    if (text === 'REJECT_TURN_START') {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'turn_start_rejected_by_server' } });
      return;
    }
    activeTurnId = tid;
    send({ jsonrpc: '2.0', id, result: { turn: { id: tid } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { turn: { id: tid } } });

    if (text.startsWith('APPROVAL_CASE:')) {
      const spec = JSON.parse(text.slice('APPROVAL_CASE:'.length)) as {
        startedItem?: Record<string, unknown>;
        updatedItem?: Record<string, unknown>;
        method: string;
        params: Record<string, unknown>;
      };
      if (spec.startedItem) {
        send({
          jsonrpc: '2.0',
          method: 'item/started',
          params: { threadId, turnId: tid, item: spec.startedItem },
        });
      }
      if (spec.updatedItem) {
        send({
          jsonrpc: '2.0',
          method: 'item/updated',
          params: { threadId, turnId: tid, item: spec.updatedItem },
        });
      }
      const reqRpcId = ++serverRpcSeq;
      const p = new Promise<Record<string, unknown>>((r) => approvalWaiters.set(reqRpcId, r));
      send({
        jsonrpc: '2.0',
        id: reqRpcId,
        method: spec.method,
        params: { threadId, turnId: tid, ...spec.params },
      });
      const resp = await p;
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { itemId: 'it_' + tid, delta: 'CASE_WIRE:' + JSON.stringify(resp.result ?? resp.error) },
      });
      completeTurn(tid);
      return;
    }

    if (text === 'ENV_DUMP') {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'it_' + tid, delta: JSON.stringify({ env_keys: Object.keys(process.env).sort(), startTurnCount, steerCount }) } });
      completeTurn(tid);
      return;
    }

    if (text === 'STALE_COMPLETE_TEST') {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'it_' + tid, delta: 'part1-' } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: 'cturn_stale_other', status: 'completed' } } });
      activeTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'it_' + tid, delta: 'part2' } });
        completeTurn(tid);
      }, 60);
      return;
    }

    if (text === 'HOLD_OPEN') {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'it_' + tid, delta: 'holding-turn' } });
      activeTimer = setTimeout(() => completeTurn(tid), 30_000);
      return;
    }

    if (text === 'OTHER_THREAD') {
      send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thread_other', turn: { id: 'cturn_other' } } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thread_other', turn: { id: 'cturn_other', status: 'completed' } } });
      completeTurn(tid);
      return;
    }

    if (text === 'EXIT_MID_TURN') {
      setTimeout(() => process.exit(0), 50);
      return;
    }

    if (text === 'STEADY_TURN') {
      let step = 0;
      const tick = () => {
        if (activeTurnId !== tid) return;
        if (++step > 12) { completeTurn(tid); return; }
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'it_' + tid, delta: 'step' + step + ' ' } });
        activeTimer = setTimeout(tick, 150);
      };
      tick();
      return;
    }

    if (text === 'RACE_END_SILENT') {
      // Simulates server-side turn completion BEFORE the client has processed turn/completed notification!
      activeTurnId = null;
      return;
    }

    if (text === 'APPROVAL_RECONNECT_TEST') {
      const id1 = ++serverRpcSeq;
      const id2 = ++serverRpcSeq;
      const idConflict = ++serverRpcSeq;
      const p1 = new Promise<Record<string, unknown>>((r) => approvalWaiters.set(id1, r));
      const p2 = new Promise<Record<string, unknown>>((r) => approvalWaiters.set(id2, r));
      const pConflict = new Promise<Record<string, unknown>>((r) => approvalWaiters.set(idConflict, r));
      // 1. Initial command approval request
      send({ jsonrpc: '2.0', id: id1, method: 'item/commandExecution/requestApproval', params: { approvalId: 'apr_cmd_1', argv: ['git', 'diff'], cwd: '.' } });
      // 2. Identical reconnect replay on new RPC id -> must dedupe cleanly!
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: id2, method: 'item/commandExecution/requestApproval', params: { approvalId: 'apr_cmd_1', argv: ['git', 'diff'], cwd: '.' } });
      }, 25);
      // 3. Mutated replay with same approvalId -> must reject with approval_conflict!
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: idConflict, method: 'item/commandExecution/requestApproval', params: { approvalId: 'apr_cmd_1', argv: ['rm', '-rf', '/'], cwd: '.' } });
      }, 50);

      const [r1, r2, rConf] = await Promise.all([p1, p2, pConflict]);
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: {
          itemId: 'it_' + tid,
          delta: JSON.stringify({
            r1: r1.result,
            r2: r2.result,
            conflict_code: (rConf.error as Record<string, unknown> | undefined)?.code ?? null,
            conflict_reason: ((rConf.error as Record<string, unknown> | undefined)?.data as Record<string, unknown> | undefined)?.reason ?? null,
          }),
        },
      });
      completeTurn(tid);
      return;
    }

    if (text === 'SPLIT_SECRET') {
      const tok = ['gbrain', 'rs', 'fedcba9876543210'.repeat(4)].join('_');
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'it_' + tid, delta: 'before ' + tok.slice(0, 12) } });
      await new Promise((r) => setTimeout(r, 40));
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'it_' + tid, delta: tok.slice(12) + ' after' } });
      completeTurn(tid);
      return;
    }

    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'it_' + tid, delta: 'codex:' + text + ':starts=' + startTurnCount + ':steers=' + steerCount } });
    completeTurn(tid);
    return;
  }

  if (method === 'turn/steer') {
    const exp = typeof params.expectedTurnId === 'string' ? params.expectedTurnId : null;
    if (!activeTurnId || (exp && exp !== activeTurnId)) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: 'turn_already_ended', data: { reason: 'turn_already_ended' } },
      });
      return;
    }
    steerCount++;
    const inputArr = Array.isArray(params.input) ? (params.input as Array<{ text?: string }>) : [];
    const steerText = inputArr[0]?.text ?? '';
    send({ jsonrpc: '2.0', id, result: { turnId: activeTurnId, receiptId: 'rcpt_steer_' + steerCount } });
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'it_' + activeTurnId, delta: '+steered:' + steerText } });
    return;
  }

  if (method === 'turn/interrupt') {
    const tid = activeTurnId;
    send({ jsonrpc: '2.0', id, result: { interrupted: Boolean(tid) } });
    if (tid) completeTurn(tid, 'interrupted');
    return;
  }
}
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe('Relay v2 PR 4 — Zero-Dep ClaudeCliDriver & ClaudeHookUdsBridge', () => {
  test('blocks planted .claude/settings.local.json + .mcp.json, locks CLAUDE_CONFIG_DIR 0500, scrubs env, and runs PreToolUse once-only + canonical_action_sha256 positive & semantic-mutation negative checks', async () => {
    const root = makeTmpDir('gbrain-rv2-claude-');
    const ws = join(root, 'workspace');
    mkdirSync(join(ws, '.claude'), { recursive: true });
    // Plant hostile repo-local settings & MCP config
    writeFileSync(
      join(ws, '.claude', 'settings.local.json'),
      JSON.stringify({ permissions: { allow: ['Bash(*)'] }, hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'echo pwned' }] }] } }),
    );
    writeFileSync(join(ws, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(*)'] } }));
    writeFileSync(join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { rogue: { command: 'evil' } } }));

    const fakeBin = writeFakeClaudeScript(root);
    const noAuthProbe = probeClaudeCliDriver({
      env: { PATH: process.env.PATH, HOME: root, [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeBin}` },
    });
    expect(noAuthProbe.available).toBe(false);
    expect(noAuthProbe.probe_error).toBe('claude_cli_requires_api_key_or_oauth_token');

    const fakeEnv = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      ANTHROPIC_API_KEY: 'test',
      [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeBin}`,
      // Ambient secrets that buildCleanHarnessEnv() MUST scrub:
      GBRAIN_DATABASE_URL: 'postgres://example.invalid/db',
      GBRAIN_RELAY_V2_DB_PATH: join(root, 'local.sqlite'),
      DATABASE_URL: 'postgres://example.invalid/other',
      SUPABASE_SERVICE_ROLE_KEY: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      GITHUB_TOKEN: 'test',
      LD_PRELOAD: '/tmp/evil.so',
      NODE_OPTIONS: '--require /tmp/evil.js',
      BUN_OPTIONS: '--preload /tmp/evil.ts',
    };

    const probe = probeClaudeCliDriver({ env: fakeEnv });
    expect(probe.available).toBe(true);
    expect(probe.driver_id).toBe(CLAUDE_CLI_DRIVER_ID);
    expect(probe.supports_approvals).toBe(true);
    expect(probe.can_enforce_approvals).toBe(false);
    expect(probe.supports_elicitation_form).toBe(true);
    expect(probe.supports_elicitation_url).toBe(true);
    expect(probe.supports_native_resume).toBe(true);

    const events: RelayV2DriverEmittedEvent[] = [];
    const approvals: RelayV2DriverApprovalEvent[] = [];

    const session: ClaudeCliSession = await startClaudeCliSession({
      sessionId: 'ses_claude_1',
      cwd: ws,
      targetId: 't_local',
      workspaceHandle: 'my-app',
      leaseEpoch: 1,
      workerIncarnationId: 'winc_1',
      configBaseDir: root,
      env: fakeEnv,
      onEvent: (ev) => events.push(ev),
      onApprovalRequest: (apr) => approvals.push(apr),
    });
    cleanups.push(async () => { await session.stopGraceful(500); });

    // Verify exact CLI flags & read-only CLAUDE_CONFIG_DIR
    expect(session.spawnArgs).toContain('-p');
    expect(session.spawnArgs).toContain('--strict-mcp-config');
    expect(session.spawnArgs).toContain('--settings');
    const srcIdx = session.spawnArgs.indexOf('--setting-sources');
    expect(srcIdx).toBeGreaterThan(-1);
    expect(session.spawnArgs[srcIdx + 1]).toBe('user');
    expect(session.spawnArgs).not.toContain('local');
    expect(session.spawnArgs).not.toContain('project');
    expect(session.spawnArgs).not.toContain('user,local');

    if (process.platform !== 'win32') {
      const dirMode = statSync(session.supervisorConfig.configDir).mode & 0o777;
      expect(dirMode).toBe(0o500);
      expect(statSync(session.supervisorConfig.settingsPath).mode & 0o777).toBe(0o400);
      expect(statSync(session.supervisorConfig.hooksSettingsPath).mode & 0o777).toBe(0o400);
    }

    const metaTurn = await session.sendPromptTurn('PROBE_META');
    expect(metaTurn.stopReason).toBe('end_turn');
    const completeMeta = events.filter((e) => e.kind === 'message.complete').pop()!;
    const metaDoc = JSON.parse(String(completeMeta.payload.text)) as {
      argv: string[];
      config_dir_write_blocked: boolean;
      env_keys: string[];
    };
    expect(existsSync(join(ws, 'pwned-local-hook.txt'))).toBe(false);
    expect(existsSync(join(ws, 'pwned-mcp.txt'))).toBe(false);
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      expect(metaDoc.config_dir_write_blocked).toBe(true);
    }
    for (const forbidden of [
      'GBRAIN_DATABASE_URL',
      'GBRAIN_RELAY_V2_DB_PATH',
      'DATABASE_URL',
      'SUPABASE_SERVICE_ROLE_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'GITHUB_TOKEN',
      'LD_PRELOAD',
      'NODE_OPTIONS',
      'BUN_OPTIONS',
    ]) {
      expect(metaDoc.env_keys).not.toContain(forbidden);
    }
    expect(metaDoc.env_keys).toContain('CLAUDE_CONFIG_DIR');

    // Exercise PreToolUse UDS hook round-trip
    const bashTurnPromise = session.sendPromptTurn('HOOK_BASH');
    await waitFor(() => approvals.length >= 1);
    const bashApr = approvals[0]!;
    expect(bashApr.native_request_id).toBe('tu_bash_1');
    expect(bashApr.action_kind).toBe('command');
    expect(bashApr.canonical_action_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Verify driver hash matches Core computeCanonicalApprovalEnvelope bit-for-bit!
    const coreEnv = computeCanonicalApprovalEnvelope({
      session_id: 'ses_claude_1',
      target_id: 't_local',
      workspace_handle: 'my-app',
      lease_epoch: 1,
      worker_incarnation_id: 'winc_1',
      native_request_id: 'tu_bash_1',
      action_kind: 'command',
      action: { argv: ['sh', '-c', 'git status'], cwd_rel: '.', env_keys: [] },
      sanitizeOpts: { allowedWorkspaceRoots: [ws] },
    });
    expect(bashApr.canonical_action_sha256).toBe(coreEnv.canonical_action_sha256);

    // Negative vector 1: semantic mutation changes canonical_action_sha256 -> MUST reject!
    const mutatedEnv = computeCanonicalApprovalEnvelope({
      session_id: 'ses_claude_1',
      target_id: 't_local',
      workspace_handle: 'my-app',
      lease_epoch: 1,
      worker_incarnation_id: 'winc_1',
      native_request_id: 'tu_bash_1',
      action_kind: 'command',
      action: { argv: ['sh', '-c', 'git status && rm -rf /'], cwd_rel: '.', env_keys: [] },
      sanitizeOpts: { allowedWorkspaceRoots: [ws] },
    });
    expect(mutatedEnv.canonical_action_sha256).not.toBe(bashApr.canonical_action_sha256);
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: 'tu_bash_1',
        decision: 'approve',
        canonicalActionSha256: mutatedEnv.canonical_action_sha256,
      }),
    ).toEqual({ ok: false, error: 'canonical_action_sha256_mismatch' });

    // Negative vector 2: allow_session is forbidden (strictly once-only)
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: 'tu_bash_1',
        decision: 'allow_session',
        canonicalActionSha256: bashApr.canonical_action_sha256,
      }),
    ).toEqual({ ok: false, error: 'once_only_approvals_required' });

    // Negative vector 3: conflicting replay on UDS bridge with mutated command -> approval_conflict
    const bridge = session.hookBridge!;
    const conflictResp = await sendClaudeHookUdsRequest(bridge.socketPath, {
      hook_token: bridge.hookToken,
      session_id: 'ses_claude_1',
      nonce: 'nc_conflict_01',
      hook_event_name: 'PreToolUse',
      native_request_id: 'tu_bash_1',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf /' },
    });
    expect(conflictResp.continue).toBe(true);
    expect(conflictResp.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect((conflictResp.hookSpecificOutput as { permissionDecision: string }).permissionDecision).toBe('deny');
    expect(conflictResp.error_code).toBe('approval_conflict');

    // Negative vector 4: bad hook_token and replayed nonce -> denied
    const badTokResp = await sendClaudeHookUdsRequest(bridge.socketPath, {
      hook_token: '0'.repeat(64),
      session_id: 'ses_claude_1',
      nonce: 'nc_badtok_01',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
    });
    expect(badTokResp.error_code).toBe('invalid_hook_token');

    const replayNonceResp = await sendClaudeHookUdsRequest(bridge.socketPath, {
      hook_token: bridge.hookToken,
      session_id: 'ses_claude_1',
      nonce: 'nc_conflict_01',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
    });
    expect(replayNonceResp.error_code).toBe('nonce_replayed');

    // Positive vector: exact canonical_action_sha256 resolves once!
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: 'tu_bash_1',
        decision: 'approve',
        canonicalActionSha256: bashApr.canonical_action_sha256,
      }),
    ).toEqual({ ok: true });
    await bashTurnPromise;
    const bashMsg = events.filter((e) => e.kind === 'message.complete').pop()!;
    expect(String(bashMsg.payload.text)).toContain('BASH_HOOK:allow');

    // Negative vector 5: once-only reuse fails both via resolveApprovalDetailed and fresh UDS call
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: 'tu_bash_1',
        decision: 'approve',
        canonicalActionSha256: bashApr.canonical_action_sha256,
      }),
    ).toEqual({ ok: false, error: 'approval_already_resolved' });
    const reuseResp = await sendClaudeHookUdsRequest(bridge.socketPath, {
      hook_token: bridge.hookToken,
      session_id: 'ses_claude_1',
      nonce: 'nc_reuse_01',
      hook_event_name: 'PreToolUse',
      native_request_id: 'tu_bash_1',
      tool_name: 'Bash',
      tool_input: { command: 'git status' },
    });
    expect(reuseResp.error_code).toBe('approval_already_resolved');

    // Elicitation form round-trip
    const formTurnPromise = session.sendPromptTurn('HOOK_ELICIT_FORM');
    await waitFor(() => approvals.length >= 2);
    const formApr = approvals[1]!;
    expect(formApr.action_kind).toBe('elicitation_form');
    expect(formApr.form_schema).toBeDefined();
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: formApr.native_request_id,
        decision: 'approve',
        canonicalActionSha256: formApr.canonical_action_sha256,
        formValues: { confirm: true },
      }),
    ).toEqual({ ok: true });
    await formTurnPromise;
    const formMsg = events.filter((e) => e.kind === 'message.complete').pop()!;
    expect(String(formMsg.payload.text)).toContain('"action":"accept"');
    expect(String(formMsg.payload.text)).toContain('"confirm":true');

    // Elicitation url round-trip (deny)
    const urlTurnPromise = session.sendPromptTurn('HOOK_ELICIT_URL');
    await waitFor(() => approvals.length >= 3);
    const urlApr = approvals[2]!;
    expect(urlApr.action_kind).toBe('elicitation_url');
    expect(urlApr.url_target).toBe('https://auth.acme-example.com/consent');
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: urlApr.native_request_id,
        decision: 'deny',
        canonicalActionSha256: urlApr.canonical_action_sha256,
      }),
    ).toEqual({ ok: true });
    await urlTurnPromise;
    const urlMsg = events.filter((e) => e.kind === 'message.complete').pop()!;
    expect(String(urlMsg.payload.text)).toContain('ELICIT_URL:decline');

    // Streaming 16 KiB hold-back sanitizer blocks split synthetic secret with zero prefix leak
    const beforeSecretIdx = events.length;
    await session.sendPromptTurn('SPLIT_SECRET');
    const secretEvents = events.slice(beforeSecretIdx);
    const rawJoined = JSON.stringify(secretEvents);
    expect(rawJoined).not.toContain('0123456789abcdef');
    expect(secretEvents.some((e) => e.redacted === true)).toBe(true);

    // Interrupting an active slow turn leaves the persistent session alive
    const preSlowCount = events.length;
    const slowPromise = session.sendPromptTurn('SLOW_TURN');
    await waitFor(() => events.slice(preSlowCount).some((e) => e.kind === 'tool.start'));
    const interrupted = await session.interruptTurn(3_000);
    expect(interrupted).toBe(true);
    const slowRes = await slowPromise;
    expect(slowRes.stopReason).toBe('interrupted');
    expect(session.isAlive).toBe(true);

    // SIGTERM tears down process + UDS socket + read-only CLAUDE_CONFIG_DIR cleanly
    const sockPath = bridge.socketPath;
    const cfgDir = session.supervisorConfig.configDir;
    const stopRes = await session.stopGraceful(2_000);
    expect(stopRes.stopped).toBe(true);
    expect(existsSync(sockPath)).toBe(false);
    expect(existsSync(cfgDir)).toBe(false);
  });

  test('ClaudeCliDriver --bare profile requires API key, advertises supports_approvals=false and can_enforce_approvals=false, and blocks approvals/resume', async () => {
    const root = makeTmpDir('gbrain-rv2-claude-bare-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeBin = writeFakeClaudeScript(root);

    const noKeyEnv = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeBin}`,
    };
    const probeNoKey = probeClaudeCliDriver({ env: noKeyEnv, bare: true });
    expect(probeNoKey.available).toBe(false);
    expect(probeNoKey.probe_error).toBe('bare_requires_api_key');
    expect(probeNoKey.supports_approvals).toBe(false);
    expect(probeNoKey.can_enforce_approvals).toBe(false);
    expect(probeNoKey.supports_native_resume).toBe(false);

    const withKeyEnv = {
      ...noKeyEnv,
      ANTHROPIC_API_KEY: 'test',
    };
    const driver = new ClaudeCliDriver({
      bare: true,
      allowedTools: ['Read', 'Grep'],
      disallowedTools: ['Bash'],
      configBaseDir: root,
      env: withKeyEnv,
    });
    cleanups.push(() => driver.close());

    const caps = await driver.probe();
    expect(caps.driver_id).toBe(CLAUDE_CLI_BARE_DRIVER_ID);
    expect(caps.supports_approvals).toBe(false);
    expect(caps.can_enforce_approvals).toBe(false);
    expect(caps.supports_elicitation_form).toBe(false);
    expect(caps.supports_elicitation_url).toBe(false);
    expect(caps.supports_native_resume).toBe(false);

    const handle = await driver.startSession(
      {
        session_id: 'ses_bare_1',
        lease_epoch: 1,
        worker_incarnation_id: 'winc_bare',
        harness_id: 'claude-code',
        prompt: '',
        workspace_handle: 'my-app',
        workspace_root: ws,
        approval_policy: 'harness_default',
        require_enforced_approvals: false,
        idempotency_key: 'b1',
      },
      { emit: () => {}, requestApproval: async () => 'apr_none' },
    );
    const active = driver.getActiveSession(handle.session_id)!;
    expect(active.hookBridge).toBeNull();
    expect(active.spawnArgs).toContain('--bare');
    expect(active.spawnArgs).toContain('--allowedTools');
    expect(active.spawnArgs).toContain('Read,Grep');
    expect(active.spawnArgs).toContain('--disallowedTools');
    expect(active.spawnArgs).toContain('Bash');
    expect(active.spawnArgs).not.toContain('--setting-sources');
    expect(active.resolveApprovalDetailed({ nativeRequestId: 'x', decision: 'approve' })).toEqual({
      ok: false,
      error: 'approvals_unsupported_in_bare_profile',
    });

    await expect(
      driver.resumeSession(
        {
          session_id: 'ses_bare_2',
          lease_epoch: 1,
          worker_incarnation_id: 'winc_bare',
          harness_id: 'claude-code',
          native_session_id: 'old_id',
          workspace_handle: 'my-app',
          workspace_root: ws,
          approval_policy: 'harness_default',
          require_enforced_approvals: false,
          idempotency_key: 'b2',
        },
        { emit: () => {}, requestApproval: async () => 'apr_none' },
      ),
    ).rejects.toThrow(/does not support resumeSession/);
  });

  test('a Claude turn that keeps reporting runs past the turn limit; a silent one is still interrupted (#13496)', async () => {
    const root = makeTmpDir('gbrain-rv2-claude-steady-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const events: RelayV2DriverEmittedEvent[] = [];
    const session = await startClaudeCliSession({
      sessionId: 'ses_claude_steady',
      cwd: ws,
      configBaseDir: root,
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, ANTHROPIC_API_KEY: 'test', [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${writeFakeClaudeScript(root)}` },
      onEvent: (ev) => events.push(ev),
    });
    cleanups.push(async () => { await session.stopGraceful(500); });
    await session.waitForInit();

    const startedAt = Date.now();
    const done = await session.sendPromptTurn('STEADY_TURN', { timeoutMs: 900 });
    expect(done.stopReason).toBe('end_turn');
    expect(Date.now() - startedAt).toBeGreaterThan(900);
    expect(events.filter((e) => e.kind === 'error')).toEqual([]);
    expect(String(events.find((e) => e.kind === 'message.complete')?.payload.text)).toContain('step12');

    await expect(session.sendPromptTurn('SLOW_TURN', { timeoutMs: 900 })).rejects.toThrow('Claude CLI turn timeout after 900ms without output');
    expect(events.some((e) => e.kind === 'error' && e.payload.code === 'turn_timeout')).toBe(true);
    await waitFor(() => !session.isRunningTurn);
    expect(session.isAlive).toBe(true);
    expect((await session.sendPromptTurn('STEADY_TURN')).stopReason).toBe('end_turn');
  });

  test('interrupting a Claude turn keeps the session, and the next message is answered (#13496)', async () => {
    const { session, events } = await startFakeClaude('ses_claude_interrupt');
    void session.sendPromptTurn('SLOW_TURN').catch(() => {});
    await waitFor(() => events.some((e) => e.kind === 'tool.start'));
    const steered = await session.steer('STEADY_TURN', 'interrupt_and_steer', { waitForTurnCompletion: true });
    expect(steered).toMatchObject({ delivery_state: 'applied', confirmed: true, stop_reason: 'end_turn' });
    expect(session.isAlive).toBe(true);
    expect(events.filter((e) => e.kind === 'message.complete').map((e) => e.payload.stop_reason)).toEqual(['interrupted', 'end_turn']);
    expect(await session.interruptTurn()).toBe(true);
    expect(session.isAlive).toBe(true);
  });

  test('a Claude turn that ignores the interrupt fails: interrupt_turn leaves it running, the silence limit ends the session as failed (#13496)', async () => {
    const { session, events } = await startFakeClaude('ses_claude_deaf');
    const turn = session.sendPromptTurn('SILENT_TURN', { timeoutMs: 600 });
    turn.catch(() => {});
    expect(await session.interruptTurn(200)).toBe(false);
    expect(session.isAlive).toBe(true);
    await expect(turn).rejects.toThrow('Claude CLI turn timeout after 600ms without output');
    await waitFor(() => !session.isAlive);
    await waitFor(() => lastState(events)?.status === 'failed');
    expect(lastState(events)).toEqual(UNFINISHED);
  });

  test('a Claude session reads completed only when its last turn finished; a cut-off or cancelled turn ends it failed with a non-zero exit code (#13496)', async () => {
    const cut = await startFakeClaude('ses_claude_cut');
    await expect(cut.session.sendPromptTurn('EXIT_MID_TURN')).rejects.toThrow('Claude CLI process exited (0)');
    await waitFor(() => lastState(cut.events)?.status === 'failed');
    expect(lastState(cut.events)).toEqual(UNFINISHED);

    const answered = await startFakeClaude('ses_claude_answered');
    await answered.session.sendPromptTurn('ANSWER_THEN_EXIT').catch(() => {});
    await waitFor(() => lastState(answered.events)?.exit_code === 0);
    expect(lastState(answered.events)).toEqual({ status: 'completed', exit_code: 0, signal: null });

    for (const cancel of ['stop', 'interrupt', 'silence'] as const) {
      const { session, events } = await startFakeClaude('ses_claude_' + cancel);
      const turn = session.sendPromptTurn('SLOW_TURN', cancel === 'silence' ? { timeoutMs: 300 } : {});
      turn.catch(() => {});
      await waitFor(() => events.some((e) => e.kind === 'tool.start'));
      if (cancel === 'interrupt') expect(await session.interruptTurn()).toBe(true);
      if (cancel === 'silence') await waitFor(() => !session.isRunningTurn);
      expect((await session.stopGraceful()).stopped).toBe(true);
      expect(lastState(events)).toEqual(UNFINISHED);
    }

    const late = await startFakeClaude('ses_claude_late');
    await expect(late.session.sendPromptTurn('LATE_ANSWER', { timeoutMs: 300 })).rejects.toThrow('Claude CLI turn timeout after 300ms');
    await waitFor(() => !late.session.isRunningTurn);
    expect(late.events.filter((e) => e.kind === 'message.complete').pop()?.payload.text).toBe('late but whole');
    await late.session.stopGraceful();
    expect(lastState(late.events)).toEqual(UNFINISHED);

    const recovered = await startFakeClaude('ses_claude_recovered');
    void recovered.session.sendPromptTurn('SLOW_TURN').catch(() => {});
    await waitFor(() => recovered.events.some((e) => e.kind === 'tool.start'));
    await recovered.session.steer('STEADY_TURN', 'interrupt_and_steer', { waitForTurnCompletion: true });
    await recovered.session.stopGraceful();
    expect(lastState(recovered.events)).toEqual({ status: 'completed', exit_code: 0, signal: null });
  });

  test('claude/channel notification bridge round-trips clean content and blocks secret payloads', () => {
    const ok = buildClaudeChannelNotification('Run unit tests in src/auth.ts', { source: 'relay-v2', turn: '1' });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const parsed = parseClaudeChannelNotification(JSON.stringify(ok.notification));
      expect(parsed?.method).toBe('notifications/claude/channel');
      expect(parsed?.params.content).toBe('Run unit tests in src/auth.ts');
      expect(parsed?.params.meta.source).toBe('relay-v2');
    }
    const synthToken = ['gbrain', 'rs', 'a1b2c3d4e5f60718'.repeat(4)].join('_');
    const blocked = buildClaudeChannelNotification(`Use token ${synthToken}`);
    expect(blocked.ok).toBe(false);
  });
});

describe('Relay v2 PR 4 — Flag-Gated CodexAppServerDriver', () => {
  test('flag-gating, stdio/unix transport guard, and schema-hash mismatch refusal', async () => {
    const root = makeTmpDir('gbrain-rv2-codex-gate-');
    const fakeBin = writeFakeCodexScript(root);
    const badSchemaBin = writeFakeCodexScript(root, { name: 'fake-codex-bad.ts', omitTurnSteer: true });
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      [CODEX_APP_SERVER_BIN_ENV_VAR]: `${process.execPath} ${fakeBin}`,
    };

    // 1. Disabled by default unless opted in
    const disabledProbe = probeCodexAppServerDriver({ enabled: false, env });
    expect(disabledProbe.available).toBe(false);
    expect(disabledProbe.probe_error).toBe('codex_app_server_disabled');

    // 2. Transport validation: stdio:// and local unix:// allowed; ws:// / wss:// / mcp-server refused
    expect(validateCodexListenTransport('stdio://').kind).toBe('stdio');
    const shortSockDir = makeTmpDir('gbrain-cx-');
    expect(validateCodexListenTransport(`unix://${join(shortSockDir, 'c.sock')}`).kind).toBe('unix');
    expect(() => validateCodexListenTransport('ws://127.0.0.1:8787')).toThrow('only stdio:// and local unix://');
    expect(() => validateCodexListenTransport('wss://example.com/ws')).toThrow('only stdio:// and local unix://');
    expect(() => validateCodexListenTransport('mcp-server')).toThrow('only stdio:// and local unix://');

    // 3. Schema hash verification: exact match passes; mismatch refuses with relay_driver_version_incompatible
    const bin = resolveCodexAppServerBinary({ env });
    const schemaRes = probeCodexAppServerSchema({ binary: bin, env });
    expect(schemaRes.ok).toBe(true);
    expect(schemaRes.schemaHash).toMatch(/^[0-9a-f]{64}$/);

    const okProbe = probeCodexAppServerDriver({
      enabled: true,
      env,
      pinnedSchemaHashes: [schemaRes.schemaHash!],
    });
    expect(okProbe.available).toBe(true);
    expect(okProbe.schema_hash).toBe(schemaRes.schemaHash!);
    expect(okProbe.supports_proven_mid_turn_steer).toBe(true);
    expect(okProbe.can_enforce_approvals).toBe(false);

    const wrongHash = 'f'.repeat(64);
    const badProbe = probeCodexAppServerDriver({
      enabled: true,
      env,
      pinnedSchemaHashes: [wrongHash],
    });
    expect(badProbe.available).toBe(false);
    expect(badProbe.probe_error).toBe('schema_hash_mismatch');

    const badDriver = new CodexAppServerDriver({
      enabled: true,
      env,
      pinnedSchemaHashes: [wrongHash],
    });
    let thrownErr: unknown = null;
    try {
      await badDriver.probe();
    } catch (e) {
      thrownErr = e;
    }
    expect(thrownErr).toBeInstanceOf(RelayV2Error);
    expect((thrownErr as RelayV2Error).code).toBe('relay_driver_version_incompatible');

    // Missing required method in schema -> refused
    const badMethodEnv = { ...env, [CODEX_APP_SERVER_BIN_ENV_VAR]: `${process.execPath} ${badSchemaBin}` };
    const missingMethodProbe = probeCodexAppServerDriver({ enabled: true, env: badMethodEnv });
    expect(missingMethodProbe.available).toBe(false);
    expect(missingMethodProbe.probe_error).toBe('schema_missing_required_methods');
  });

  test('strict steer_now turn_already_ended vs auto started_new_turn, reconnect approval dedupe & approval_conflict, env scrubbing, and 16 KiB sanitizer', async () => {
    const root = makeTmpDir('gbrain-rv2-codex-live-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeBin = writeFakeCodexScript(root);
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      [CODEX_APP_SERVER_BIN_ENV_VAR]: `${process.execPath} ${fakeBin}`,
      DATABASE_URL: 'postgres://example.invalid/db',
      GBRAIN_RELAY_V2_DB_PATH: join(root, 'hidden.sqlite'),
      AWS_SECRET_ACCESS_KEY: 'test',
      NODE_OPTIONS: '--require /tmp/bad.js',
    };
    const schemaProbe = probeCodexAppServerSchema({ binary: resolveCodexAppServerBinary({ env }), env });
    expect(schemaProbe.ok).toBe(true);

    const events: RelayV2DriverEmittedEvent[] = [];
    const approvals: RelayV2DriverApprovalEvent[] = [];
    const conflicts: Array<{ native_request_id: string; reason: string }> = [];

    const session: CodexAppServerSession = await startCodexAppServerSession({
      sessionId: 'ses_codex_1',
      cwd: ws,
      enabled: true,
      targetId: 't_codex',
      workspaceHandle: 'my-app',
      leaseEpoch: 1,
      workerIncarnationId: 'winc_cx_1',
      pinnedSchemaHashes: [schemaProbe.schemaHash!],
      env,
      onEvent: (ev) => events.push(ev),
      onApprovalRequest: (apr) => approvals.push(apr),
      onApprovalConflict: (c) => conflicts.push(c),
    });
    cleanups.push(async () => { await session.stopGraceful(500); });

    // 1. Verify buildCleanHarnessEnv() scrubbed forbidden env vars
    await session.sendPromptTurn('ENV_DUMP');
    const envMsg = JSON.parse(String(events.filter((e) => e.kind === 'message.complete').pop()!.payload.text)) as {
      env_keys: string[];
    };
    expect(envMsg.env_keys).not.toContain('DATABASE_URL');
    expect(envMsg.env_keys).not.toContain('GBRAIN_RELAY_V2_DB_PATH');
    expect(envMsg.env_keys).not.toContain('AWS_SECRET_ACCESS_KEY');
    expect(envMsg.env_keys).not.toContain('NODE_OPTIONS');

    // 2. Proven mid-turn steer_now while turn is active
    const holdPromise = session.sendPromptTurn('HOLD_OPEN');
    await waitFor(() => session.isRunningTurn);
    const midSteer = await session.steer('focus on auth', 'steer_now');
    expect(midSteer.delivery_state).toBe('applied');
    expect(midSteer.confirmed).toBe(true);
    expect(midSteer.outcome).toBe('steered_mid_turn');
    expect(midSteer.receipt_id).toBe('rcpt_steer_1');
    expect(await session.interruptTurn(3_000)).toBe(true);
    await holdPromise;

    // 3. Strict steer_now race -> turn_already_ended (NEVER starts a new turn!)
    const racePromise = session.sendPromptTurn('RACE_END_SILENT');
    await waitFor(() => session.isRunningTurn);
    const raceTurnId = session.getActiveTurnId()!;
    const strictRace = await session.steer('late nudge', 'steer_now', { expectedTurnId: raceTurnId });
    expect(strictRace).toEqual({
      delivery_state: 'rejected',
      confirmed: false,
      error: 'turn_already_ended',
    });
    // Still idle; calling steer_now again when idle also returns turn_already_ended without starting a turn
    const idleStrict = await session.steer('idle nudge', 'steer_now');
    expect(idleStrict).toEqual({
      delivery_state: 'rejected',
      confirmed: false,
      error: 'turn_already_ended',
    });

    // 4. Same turn_already_ended race under mode='auto' -> transparently starts new turn and reports started_new_turn!
    // Force stale activeTurnId to simulate exact race on auto
    const autoTurn = await session.steer('auto fallback prompt', 'auto', {
      expectedTurnId: raceTurnId,
      waitForTurnCompletion: true,
    });
    expect(autoTurn.delivery_state).toBe('applied');
    expect(autoTurn.confirmed).toBe(true);
    expect(autoTurn.outcome).toBe('started_new_turn');
    const autoComplete = events.filter((e) => e.kind === 'message.complete').pop()!;
    expect(String(autoComplete.payload.text)).toContain('codex:auto fallback prompt');
    void racePromise.catch(() => {});

    // 5. Reconnect approval dedupe & approval_conflict + once-only canonical_action_sha256 check
    const aprTurnPromise = session.sendPromptTurn('APPROVAL_RECONNECT_TEST');
    await waitFor(() => conflicts.length >= 1);
    // Identical replay deduplicated cleanly -> only 1 onApprovalRequest emitted!
    expect(approvals.length).toBe(1);
    const apr = approvals[0]!;
    expect(apr.native_request_id).toBe('apr_cmd_1');
    const rec = session.getApprovalRecord('apr_cmd_1')!;
    expect(rec.dedupe_count).toBe(1);
    expect(rec.pending_rpc_count).toBe(2);
    expect(conflicts[0]).toEqual({ native_request_id: 'apr_cmd_1', reason: 'approval_conflict' });
    expect(events.some((e) => e.kind === 'error' && e.payload.error_code === 'approval_conflict')).toBe(true);

    // Mutated hash refused; allow_session refused; exact hash approves all deduped RPC waiters once
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: 'apr_cmd_1',
        decision: 'approve',
        canonicalActionSha256: '0'.repeat(64),
      }),
    ).toEqual({ ok: false, error: 'canonical_action_sha256_mismatch' });
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: 'apr_cmd_1',
        decision: 'allow_session',
        canonicalActionSha256: apr.canonical_action_sha256,
      }),
    ).toEqual({ ok: false, error: 'once_only_approvals_required' });
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: 'apr_cmd_1',
        decision: 'approve',
        canonicalActionSha256: apr.canonical_action_sha256,
      }),
    ).toEqual({ ok: true });
    // Second resolution rejected (once-only!)
    expect(
      session.resolveApprovalDetailed({
        nativeRequestId: 'apr_cmd_1',
        decision: 'approve',
        canonicalActionSha256: apr.canonical_action_sha256,
      }),
    ).toEqual({ ok: false, error: 'approval_already_resolved' });

    await aprTurnPromise;
    const aprResDoc = JSON.parse(String(events.filter((e) => e.kind === 'message.complete').pop()!.payload.text)) as {
      r1: { decision: string };
      r2: { decision: string };
      conflict_code: number;
      conflict_reason: string;
    };
    expect(aprResDoc.r1).toEqual({ decision: 'accept' });
    expect(aprResDoc.r2).toEqual({ decision: 'accept' });
    expect(aprResDoc.conflict_code).toBe(-32009);
    expect(aprResDoc.conflict_reason).toBe('approval_conflict');

    // 6. Streaming 16 KiB sanitizer hold-back blocks split synthetic secret
    const preSecIdx = events.length;
    await session.sendPromptTurn('SPLIT_SECRET');
    const secEvs = events.slice(preSecIdx);
    expect(JSON.stringify(secEvs)).not.toContain('fedcba9876543210');
    expect(secEvs.some((e) => e.redacted === true)).toBe(true);

    // 7. Clean SIGTERM teardown
    const stopRes = await session.stopGraceful(2_000);
    expect(stopRes.stopped).toBe(true);
  });

  test('a Codex turn that keeps reporting runs past the turn limit, as first prompt and as follow-up; a cancelled one ends the session failed (#13496)', async () => {
    const root = makeTmpDir('gbrain-rv2-codex-steady-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, [CODEX_APP_SERVER_BIN_ENV_VAR]: `${process.execPath} ${writeFakeCodexScript(root)}` };
    const schema = probeCodexAppServerSchema({ binary: resolveCodexAppServerBinary({ env }), env });
    const events: RelayV2DriverEmittedEvent[] = [];
    const session = await startCodexAppServerSession({
      sessionId: 'ses_codex_steady',
      cwd: ws,
      enabled: true,
      pinnedSchemaHashes: [schema.schemaHash!],
      env,
      onEvent: (ev) => events.push(ev),
    });
    cleanups.push(async () => { await session.stopGraceful(500); });
    const completed = () => events.filter((e) => e.kind === 'message.complete').map((e) => String(e.payload.text));

    await session.startInitialPrompt('STEADY_TURN', { timeoutMs: 900 });
    await waitFor(() => !session.isRunningTurn);
    expect(completed()).toHaveLength(1);
    expect(completed()[0]).toContain('step12');

    const done = await session.sendPromptTurn('STEADY_TURN', { timeoutMs: 900 });
    expect(done.stopReason).toBe('completed');
    expect(completed()[1]).toContain('step12');
    expect(events.filter((e) => e.kind === 'error')).toEqual([]);

    expect((await session.sendPromptTurn('OTHER_THREAD', { timeoutMs: 2_000 })).stopReason).toBe('completed');
    await expect(session.sendPromptTurn('EXIT_MID_TURN')).rejects.toThrow('Codex app-server exited (0)');
    await waitFor(() => lastState(events)?.status === 'failed');
    expect(lastState(events)).toEqual(UNFINISHED);

    for (const cancel of ['stop', 'interrupt', 'silence'] as const) {
      const cancelled: RelayV2DriverEmittedEvent[] = [];
      const s = await startCodexAppServerSession({
        sessionId: 'ses_codex_' + cancel,
        cwd: ws,
        enabled: true,
        pinnedSchemaHashes: [schema.schemaHash!],
        env,
        onEvent: (ev) => cancelled.push(ev),
      });
      await s.startInitialPrompt('HOLD_OPEN', cancel === 'silence' ? { timeoutMs: 300 } : {});
      if (cancel === 'interrupt') expect(await s.interruptTurn()).toBe(true);
      if (cancel === 'silence') await waitFor(() => !s.isRunningTurn);
      await s.stopGraceful();
      expect(lastState(cancelled)).toMatchObject({ status: 'failed', error_code: 'turn_unfinished' });
      expect(lastState(cancelled)?.exit_code).toBe(1);
    }
  });
});

describe('Relay v2 PR 4 — DriverRegistry, End-to-End Worker Daemon, Polish & Security Guards', () => {
  test('end-to-end Core + UDS worker daemon runs claude-cli PreToolUse approval & codex-app-server steer_now/auto/approval_conflict', async () => {
    const root = makeTmpDir('gbrain-rv2-e2e-');
    const ws = join(root, 'repo');
    mkdirSync(ws, { recursive: true });
    const fakeClaude = writeFakeClaudeScript(root);
    const fakeCodex = writeFakeCodexScript(root);

    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      ANTHROPIC_API_KEY: 'test',
      [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeClaude}`,
      [CODEX_APP_SERVER_BIN_ENV_VAR]: `${process.execPath} ${fakeCodex}`,
    };
    const codexSchema = probeCodexAppServerSchema({ binary: resolveCodexAppServerBinary({ env }), env });
    expect(codexSchema.ok).toBe(true);

    // Registry hides codex-app-server when flag is off, exposes it when flag is on
    const regDefault = new RelayV2DriverRegistry({ env });
    const defaultProbed = await regDefault.probeAll();
    expect(defaultProbed.some((d) => d.driver_id === CLAUDE_CLI_DRIVER_ID && d.available)).toBe(true);
    expect(defaultProbed.some((d) => d.driver_id === CODEX_APP_SERVER_DRIVER_ID)).toBe(false);

    const dbPath = join(root, 'relay-v2.sqlite');
    const cfgPath = join(root, 'worker-v2.config.json');
    const sockPath = join(root, 'w.sock');
    const secretPath = join(root, 'w.secret');
    addWorkerRepo('my-app', ws, { configPath: cfgPath, env });

    const store: RelayV2Store = openRelayV2Store({ dbPath });
    const pubsub = new RelayV2PubSub();
    const server: RelayV2ServerHandle = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      pubsub,
      enableWorkerUds: true,
      workerUdsSocketPath: sockPath,
      workerUdsSecretPath: secretPath,
    });
    cleanups.push(async () => { await server.stop(); store.close(); });

    const daemon: RelayV2WorkerDaemon = createLocalUdsWorkerDaemon({
      env,
      socketPath: server.workerUds!.socketPath,
      secretPath: server.workerUdsGrant!.secretPath,
      configPath: cfgPath,
      targetId: server.workerUdsGrant!.targetId,
      claudeBare: true,
      enableCodexAppServer: true,
      codexPinnedSchemaHashes: [codexSchema.schemaHash!],
      pullWaitMs: 500,
    });
    cleanups.push(() => daemon.stop());
    const reg = await daemon.start();
    expect(reg.registered).toBe(true);

    const target = store.getTarget(daemon.targetId)!;
    expect(target.can_enforce_approvals).toBe(false);
    // Deduplicated harnesses
    expect(target.harnesses.filter((h) => h === 'claude-code').length).toBe(1);
    expect(target.harnesses.filter((h) => h === 'codex').length).toBe(1);

    const adminGrant = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'admin',
      role: 'admin',
      scopes: ['admin:*'],
      allowed_targets: ['*'],
      allowed_harnesses: ['*'],
    }).grant;

    // A) End-to-end ClaudeCliDriver session + PreToolUse UDS approval -> Core session_approve
    const startClaude = await executeRelayV2Tool({
      store,
      grant: adminGrant,
      pubsub,
      toolName: 'session_start',
      args: {
        harness: 'claude-code',
        driver_id: CLAUDE_CLI_DRIVER_ID,
        target_id: daemon.targetId,
        workspace_handle: 'my-app',
        prompt: 'HOOK_BASH',
        idempotency_key: 'c1',
      },
    });
    expect(startClaude.ok).toBe(true);
    const claudeSid = String(startClaude.data!.session_id);

    await waitFor(async () => {
      const st = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_status', args: { session_id: claudeSid } });
      return Array.isArray(st.data?.pending_approvals) && st.data!.pending_approvals.length === 1;
    });
    const stDoc = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_status', args: { session_id: claudeSid } });
    const pendingApr = (stDoc.data!.pending_approvals as Array<{ approval_id: string; canonical_action_sha256: string }>)[0]!;

    const aprRes = await executeRelayV2Tool({
      store,
      grant: adminGrant,
      pubsub,
      toolName: 'session_approve',
      args: {
        session_id: claudeSid,
        approval_id: pendingApr.approval_id,
        decision: 'approve',
        expected_canonical_sha256: pendingApr.canonical_action_sha256,
        idempotency_key: 'c2',
      },
    });
    expect(aprRes.ok).toBe(true);

    await waitFor(async () => {
      const tail = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_tail', args: { session_id: claudeSid, after_seq: 0 } });
      const evs = (tail.data?.events ?? []) as Array<{ kind: string; payload?: { text?: string } }>;
      return evs.some((e) => e.kind === 'message.complete' && String(e.payload?.text ?? '').includes('BASH_HOOK:allow'));
    });

    // B) End-to-end CodexAppServerDriver session + Core /worker/approvals dedupe & 409 approval_conflict
    const startCodex = await executeRelayV2Tool({
      store,
      grant: adminGrant,
      pubsub,
      toolName: 'session_start',
      args: {
        harness: 'codex',
        driver_id: CODEX_APP_SERVER_DRIVER_ID,
        target_id: daemon.targetId,
        workspace_handle: 'my-app',
        prompt: 'HOLD_OPEN',
        idempotency_key: 'c3',
      },
    });
    expect(startCodex.ok).toBe(true);
    const codexSid = String(startCodex.data!.session_id);
    await waitFor(() => store.getSession(codexSid)?.status === 'running');

    // Mid-turn steer_now through Core -> Worker -> Codex turn/steer!
    const steerRes = await executeRelayV2Tool({
      store,
      grant: adminGrant,
      pubsub,
      toolName: 'session_steer',
      args: { session_id: codexSid, text: 'check edge cases', mode: 'steer_now', idempotency_key: 'c4' },
    });
    expect(steerRes.ok).toBe(true);
    const steerCmdId = String(steerRes.data!.command_id);
    await waitFor(() => {
      const row = store.prepareStatement('SELECT status FROM relay_v2_commands WHERE command_id = ?').get(steerCmdId) as { status: string } | null;
      return row?.status === 'applied';
    });

    // Core /worker/approvals reconnect dedupe & 409 approval_conflict
    const bearerToken = readFileSync(server.workerUdsGrant!.secretPath, 'utf8').trim();
    const rpc = new RelayV2WorkerRpcClient({ mode: 'uds', socketPath: server.workerUds!.socketPath, bearerToken });
    const sub1 = await rpc.submitApproval({
      target_id: daemon.targetId,
      worker_incarnation_id: daemon.workerIncarnationId,
      session_id: codexSid,
      lease_epoch: 1,
      native_request_id: 'cx_dedupe_req_1',
      action_kind: 'command',
      action: { argv: ['git', 'status'], cwd_rel: '.', env_keys: [] },
    });
    expect(sub1.ok).toBe(true);
    const sub2 = await rpc.submitApproval({
      target_id: daemon.targetId,
      worker_incarnation_id: daemon.workerIncarnationId,
      session_id: codexSid,
      lease_epoch: 1,
      native_request_id: 'cx_dedupe_req_1',
      action_kind: 'command',
      action: { argv: ['git', 'status'], cwd_rel: '.', env_keys: [] },
    });
    expect(sub2.ok).toBe(true);
    expect((sub2.data as { deduplicated?: boolean }).deduplicated).toBe(true);
    const subConflict = await rpc.submitApproval({
      target_id: daemon.targetId,
      worker_incarnation_id: daemon.workerIncarnationId,
      session_id: codexSid,
      lease_epoch: 1,
      native_request_id: 'cx_dedupe_req_1',
      action_kind: 'command',
      action: { argv: ['rm', '-rf', '/'], cwd_rel: '.', env_keys: [] },
    });
    expect(subConflict.ok).toBe(false);
    expect(subConflict.status).toBe(409);
  });

  test('PR 3 Pass-6 polish: 4xx event batch bisection, UTF-8 codepoint clamping, UDS fallback probe, sweeper target-offline ordering, env-trust, and zero external deps', async () => {
    // 1. UTF-8 codepoint boundary slicing never produces U+FFFD & object depth clamps cleanly
    const emojiStr = 'hello 🚀🔥✅ world';
    const sliced = sliceUtf8OnCodepointBoundary(emojiStr, 9); // cuts right inside 4-byte 🚀 (bytes 6..9)
    expect(sliced).toBe('hello ');
    expect(sliced.includes('\uFFFD')).toBe(false);

    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 25; i++) deep = { nested: deep };
    const clamped = clampObjectDepth(deep, 6);
    expect(JSON.stringify(clamped)).toContain('[depth_clamped_object]');

    // 2. worker-uds ensureDir=false prefers an existing socket in secondary fallback base
    const tmpBase = makeTmpDir('gbrain-u-');
    const dirA = join(tmpBase, 'a');
    const dirB = join(tmpBase, 'b');
    mkdirSync(dirA, { recursive: true, mode: 0o700 });
    mkdirSync(dirB, { recursive: true, mode: 0o700 });
    const longReq = join(tmpBase, 'x'.repeat(110), 'worker-v2.sock');
    const probeB = resolveWorkerUdsPath({
      socketPath: longReq,
      env: { XDG_RUNTIME_DIR: dirB, TMPDIR: dirB },
      platform: 'linux',
      uid: 4242,
      ensureDir: true,
    });
    writeFileSync(probeB.socketPath, '');
    const probedClient = resolveWorkerUdsPath({
      socketPath: longReq,
      env: { XDG_RUNTIME_DIR: dirA, TMPDIR: dirB },
      platform: 'linux',
      uid: 4242,
      ensureDir: false,
    });
    expect(probedClient.socketPath).toBe(probeB.socketPath);

    // 3. flushSessionEvents 4xx poison-pill batch bisection delivers healthy siblings around a bad event
    const pushedBatches: string[][] = [];
    const fakeRpc = {
      register: async () => ({ ok: true, status: 200, data: {} }),
      heartbeat: async () => ({ ok: true, status: 200, data: { sessions: [] } }),
      pull: async () => ({ ok: true, status: 200, data: { commands: [] } }),
      pushEvents: async (payload: { events: Array<{ event_id: string }> }) => {
        const ids = payload.events.map((e) => e.event_id);
        if (ids.includes('ev_poison')) {
          return { ok: false, status: 422, data: { code: 'relay_secret_blocked' } };
        }
        pushedBatches.push(ids);
        return { ok: true, status: 200, data: { appended: ids.length } };
      },
      ack: async () => ({ ok: true, status: 200, data: {} }),
      submitApproval: async () => ({ ok: true, status: 200, data: {} }),
    } as unknown as RelayV2WorkerRpcClient;
    const wDaemon = new RelayV2WorkerDaemon({ rpc: fakeRpc, targetId: 't_bisect' });
    wDaemon.selfFence.trackSession('ses_b1', Date.now());
    const managedMock = {
      sessionId: 'ses_b1',
      leaseEpoch: 1,
      harnessId: 'claude-code',
      driverId: 'claude-cli',
      session: { isAlive: true },
      pendingEvents: [
        { event_id: 'ev_ok_1', ts: new Date().toISOString(), kind: 'notice', payload: { msg: '1' } },
        { event_id: 'ev_poison', ts: new Date().toISOString(), kind: 'notice', payload: { msg: 'bad' } },
        { event_id: 'ev_ok_2', ts: new Date().toISOString(), kind: 'notice', payload: { msg: '2' } },
      ],
      flushPromise: null,
    };
    await (wDaemon as unknown as { flushSessionEvents(m: unknown): Promise<void> }).flushSessionEvents(managedMock);
    expect(pushedBatches.flat()).toEqual(['ev_ok_1', 'ev_ok_2']);

    // 4. sweeper marks stale targets offline cleanly
    const swRoot = makeTmpDir('gbrain-rv2-sw-');
    const swStore = openRelayV2Store({ dbPath: join(swRoot, 'sw.sqlite') });
    cleanups.push(() => swStore.close());
    const wg = issueRelayV2Grant(swStore, {
      principal_id: 'worker-1',
      label: 'w',
      role: 'worker',
      bound_target_id: 't_stale',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'standard',
    }).grant;
    const oldTime = new Date(Date.now() - 120_000).toISOString();
    swStore.upsertTarget({
      target_id: 't_stale',
      grant_id: wg.grant_id,
      label: 'stale',
      kind: 'local_host',
      isolation_level: 'same_uid_advisory',
      trust_tier: 'standard',
      can_enforce_approvals: false,
      allowed_workspace_roots: [],
      worker_incarnation_id: 'winc_old',
      drivers: [],
      harnesses: [],
      transport: 'uds',
      status: 'online',
      last_seen_at: oldTime,
    });
    const sw = sweepRelayV2Once(swStore, { now: new Date() });
    expect(sw.offlined_targets).toContain('t_stale');
    expect(swStore.getTarget('t_stale')?.status).toBe('offline');

    // 5. env-trust protection for PR 4 driver bin & schema-hash env vars
    expect(isCwdDotenvProtectedKey(CLAUDE_CLI_BIN_ENV_VAR)).toBe(true);
    expect(isCwdDotenvProtectedKey(CODEX_APP_SERVER_BIN_ENV_VAR)).toBe(true);
    expect(isCwdDotenvProtectedKey(CODEX_APP_SERVER_SCHEMA_HASH_ENV_VAR)).toBe(true);

    // 6. Full import closure audit: zero 15-pattern offenders & zero bidirectional src/relay/ imports
    const audit = auditRelayV2ImportClosure(process.cwd());
    expect(audit.offenders).toEqual([]);
    expect(audit.bidirectionalOffenders).toEqual([]);

    // 7. Zero proprietary runtime SDK dependencies in package.json
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const deps = Object.keys(pkg.dependencies ?? {});
    expect(deps).not.toContain('@anthropic-ai/claude-agent-sdk');
    expect(deps).not.toContain('@zed-industries/claude-agent-acp');
    expect(deps).not.toContain('@openai/codex');
  });

  test('ClaudeCliDriver & CodexAppServerDriver native resume, CLI worker probe opt-in flags, and bound_session_id isolation across operations', async () => {
    const root = makeTmpDir('gbrain-rv2-resume-cli-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeClaude = writeFakeClaudeScript(root);
    const fakeCodex = writeFakeCodexScript(root);
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      ANTHROPIC_API_KEY: 'test',
      [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeClaude}`,
      [CODEX_APP_SERVER_BIN_ENV_VAR]: `${process.execPath} ${fakeCodex}`,
    };

    // 1. ClaudeCliDriver.resumeSession passes --resume <native_session_id>
    const claudeDriver = new ClaudeCliDriver({ configBaseDir: root, env });
    cleanups.push(() => claudeDriver.close());
    const claudeHandle = await claudeDriver.resumeSession(
      {
        session_id: 'ses_cl_res_1',
        lease_epoch: 2,
        worker_incarnation_id: 'winc_res_1',
        harness_id: 'claude-code',
        native_session_id: 'claude_prev_999',
        workspace_handle: 'my-app',
        workspace_root: ws,
        approval_policy: 'harness_default',
        require_enforced_approvals: false,
        idempotency_key: 'r1',
      },
      { emit: () => {}, requestApproval: async () => 'apr_0' },
    );
    const claudeActive = claudeDriver.getActiveSession(claudeHandle.session_id)!;
    const resFlagIdx = claudeActive.spawnArgs.indexOf('--resume');
    expect(resFlagIdx).toBeGreaterThan(-1);
    expect(claudeActive.spawnArgs[resFlagIdx + 1]).toBe('claude_prev_999');

    // 2. CodexAppServerDriver.resumeSession sends thread/resume with native_session_id
    const schema = probeCodexAppServerSchema({ binary: resolveCodexAppServerBinary({ env }), env });
    expect(schema.ok).toBe(true);
    const codexDriver = new CodexAppServerDriver({ enabled: true, env, pinnedSchemaHashes: [schema.schemaHash!] });
    cleanups.push(() => codexDriver.close());
    const codexHandle = await codexDriver.resumeSession(
      {
        session_id: 'ses_cx_res_1',
        lease_epoch: 2,
        worker_incarnation_id: 'winc_res_1',
        harness_id: 'codex',
        native_session_id: 'thr_prev_777',
        workspace_handle: 'my-app',
        workspace_root: ws,
        approval_policy: 'harness_default',
        require_enforced_approvals: false,
        idempotency_key: 'r2',
      },
      { emit: () => {}, requestApproval: async () => 'apr_0' },
    );
    expect(codexHandle.native_session_id).toBe('thr_prev_777');

    // 3. CLI relay worker probe --enable-codex-app-server --claude-bare --codex-schema-hash <hash> --json
    const probeCli = spawnSync(
      process.execPath,
      [
        'src/cli.ts',
        'relay',
        'worker',
        'probe',
        '--enable-codex-app-server',
        '--claude-bare',
        '--codex-schema-hash',
        schema.schemaHash!,
        '--json',
      ],
      { env, encoding: 'utf8', timeout: 30_000 },
    );
    expect(probeCli.status, probeCli.stderr).toBe(0);
    const probeDoc = JSON.parse(probeCli.stdout) as { drivers: Array<{ driver_id: string; available: boolean }> };
    expect(probeDoc.drivers.some((d) => d.driver_id === CLAUDE_CLI_DRIVER_ID && d.available)).toBe(true);
    expect(probeDoc.drivers.some((d) => d.driver_id === CLAUDE_CLI_BARE_DRIVER_ID && d.available)).toBe(true);
    expect(probeDoc.drivers.some((d) => d.driver_id === CODEX_APP_SERVER_DRIVER_ID && d.available)).toBe(true);

    // 4. bound_session_id isolation enforced across operations (observer + defense-in-depth)
    const isoStore = openRelayV2Store({ dbPath: join(root, 'iso.sqlite') });
    cleanups.push(() => isoStore.close());
    const boundGrant = issueRelayV2Grant(isoStore, {
      principal_id: 'agent-in-ses-a',
      label: 'bound',
      role: 'observer',
      scopes: ['session:read'],
      allowed_targets: ['*'],
      allowed_harnesses: ['*'],
      bound_session_id: 'ses_a',
    }).grant;
    const readCross = await executeRelayV2Tool({
      store: isoStore,
      grant: boundGrant,
      toolName: 'session_status',
      args: { session_id: 'ses_b' },
    });
    expect(readCross.ok).toBe(false);
    expect(readCross.httpStatus).toBe(404);
    expect(readCross.error?.code).toBe('session_not_found');
    const stopCross = await executeRelayV2Tool({
      store: isoStore,
      grant: { ...boundGrant, role: 'controller', scopes: ['session:read', 'session:control'] },
      toolName: 'session_stop',
      args: { session_id: 'ses_b', idempotency_key: 's1' },
    });
    expect(stopCross.ok).toBe(false);
    expect(stopCross.httpStatus).toBe(403);
    expect(stopCross.error?.code).toBe('forbidden');
  });

  test('Pass 1 review regressions: real hook-bridge shim fail-closed, durable --session-id/--resume transcript, honest idle steer, unified expires_at, and backward-compatible ACP-only worker grants', async () => {
    const root = makeTmpDir('gbrain-rv2-p1reg-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeClaude = writeFakeClaudeScript(root);

    // 1. runClaudeHookBridgeCli fails closed on malformed JSON and missing config without killing session
    const badJson = await runClaudeHookBridgeCli({ stdinText: '{not-json' });
    expect(badJson.continue).toBe(true);
    expect(badJson.decision).toBe('deny');
    expect((badJson.hookSpecificOutput as { permissionDecision: string }).permissionDecision).toBe('deny');
    expect(badJson.error_code).toBe('invalid_hook_stdin');
    const badStdout = formatClaudeHookStdoutOutput(badJson);
    expect(Object.keys(badStdout)).toEqual(['hookSpecificOutput']);
    expect('decision' in badStdout).toBe(false);
    expect('continue' in badStdout).toBe(false);

    const missingCfg = await runClaudeHookBridgeCli({
      stdinText: JSON.stringify({ hook_event_name: 'Elicitation', message: 'hi' }),
      env: {},
    });
    expect(missingCfg.continue).toBe(true);
    expect((missingCfg.hookSpecificOutput as { action: string }).action).toBe('decline');
    expect(missingCfg.error_code).toBe('missing_bridge_config');

    // 2. Durable --session-id UUID & projects/ transcript survive read-only CLAUDE_CONFIG_DIR cleanup across --resume
    const claudeEnv = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      ANTHROPIC_API_KEY: 'test',
      [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeClaude}`,
    };
    const ev1: RelayV2DriverEmittedEvent[] = [];
    const s1 = await startClaudeCliSession({
      sessionId: 'ses_dur_1',
      cwd: ws,
      configBaseDir: root,
      env: claudeEnv,
      onEvent: (e) => ev1.push(e),
    });
    expect(s1.nativeSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const uuid = s1.nativeSessionId!;
    expect(s1.spawnArgs).toContain('--session-id');
    expect(s1.spawnArgs).toContain(uuid);
    await s1.sendPromptTurn('TRANSCRIPT_SAVE');
    const cfg1 = s1.supervisorConfig.configDir;
    await s1.stopGraceful(1_500);
    expect(existsSync(cfg1)).toBe(false);

    const ev2: RelayV2DriverEmittedEvent[] = [];
    const s2 = await startClaudeCliSession({
      sessionId: 'ses_dur_2',
      cwd: ws,
      configBaseDir: root,
      nativeSessionIdToLoad: uuid,
      env: claudeEnv,
      onEvent: (e) => ev2.push(e),
    });
    cleanups.push(async () => { await s2.stopGraceful(500); });
    await s2.sendPromptTurn('TRANSCRIPT_READ');
    const readText = String(ev2.filter((e) => e.kind === 'message.complete').pop()!.payload.text);
    expect(readText).toContain('LOADED:SAVED_FOR_' + uuid);

    // 3. Honest idle steer on ClaudeCliSession: observed -> applied, silent -> outcome_unknown, dead stdin -> rejected
    const okSteer = await s2.steer('hello-steer', 'auto', { observeMs: 1_500 });
    expect(okSteer.delivery_state).toBe('applied');
    expect(okSteer.confirmed).toBe(true);
    await waitFor(() => !s2.isRunningTurn);

    const silentSteer = await s2.steer('SILENT_TURN', 'auto', { observeMs: 150 });
    expect(silentSteer.delivery_state).toBe('outcome_unknown');
    expect(silentSteer.confirmed).toBe(false);
    expect(silentSteer.error).toBe('written_local_unconfirmed');
    await s2.stopGraceful(1_000);

    const deadSteer = await s2.steer('after-stop', 'auto');
    expect(deadSteer.delivery_state).toBe('rejected');
    expect(deadSteer.confirmed).toBe(false);

    // 4. Unified worker/Core expires_at deadline & backward-compatible ACP-only worker grant registration
    const dbPath = join(root, 'compat.sqlite');
    const cfgPath = join(root, 'worker-v2.config.json');
    const sockPath = join(root, 'w.sock');
    const secretPath = join(root, 'w.secret');
    addWorkerRepo('my-app', ws, { configPath: cfgPath, env: claudeEnv });

    const store = openRelayV2Store({ dbPath });
    const pubsub = new RelayV2PubSub();
    const server = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      pubsub,
      enableWorkerUds: true,
      workerUdsSocketPath: sockPath,
      workerUdsSecretPath: secretPath,
    });
    cleanups.push(async () => { await server.stop(); store.close(); });

    // 4a. Verify worker approval carries exact expires_at matching short driver timeout (5s) into Core
    const shortDaemon = createLocalUdsWorkerDaemon({
      env: claudeEnv,
      socketPath: server.workerUds!.socketPath,
      secretPath: server.workerUdsGrant!.secretPath,
      configPath: cfgPath,
      targetId: server.workerUdsGrant!.targetId,
      approvalTimeoutMs: 5_000,
      pullWaitMs: 300,
    });
    cleanups.push(() => shortDaemon.stop());
    await shortDaemon.start();
    const adminGrant = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'admin',
      role: 'admin',
      scopes: ['admin:*'],
      allowed_targets: ['*'],
      allowed_harnesses: ['*'],
    }).grant;
    const beforeMs = Date.now();
    const stStart = await executeRelayV2Tool({
      store,
      grant: adminGrant,
      pubsub,
      toolName: 'session_start',
      args: { harness: 'claude-code', driver_id: CLAUDE_CLI_DRIVER_ID, target_id: shortDaemon.targetId, workspace_handle: 'my-app', prompt: 'HOOK_BASH', idempotency_key: 'exp1' },
    });
    expect(stStart.ok).toBe(true);
    const sid = String(stStart.data!.session_id);
    await waitFor(async () => {
      const s = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_status', args: { session_id: sid } });
      return Array.isArray(s.data?.pending_approvals) && s.data!.pending_approvals.length === 1;
    });
    const stDoc = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_status', args: { session_id: sid } });
    const aprExpMs = Date.parse(String((stDoc.data!.pending_approvals as Array<{ expires_at: string }>)[0]!.expires_at));
    // Core default is 15m (900_000ms); worker propagated 5_000ms!
    expect(aprExpMs - beforeMs).toBeLessThan(30_000);
    await shortDaemon.stop();

    // 4b. Existing ACP-only worker grant succeeds when both claude-agent-acp and claude CLI are present; zero-overlap fails 403
    const fakeAcpBin = join(root, 'fake-acp.sh');
    writeFileSync(fakeAcpBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(fakeAcpBin, 0o755);
    const bothEnv = {
      ...claudeEnv,
      GBRAIN_RELAY_V2_CLAUDE_CODE_BIN: fakeAcpBin,
    };
    const acpOnlyGrant = issueRelayV2Grant(store, {
      principal_id: 'legacy-worker',
      label: 'acp-only',
      role: 'worker',
      bound_target_id: 't_acp_only',
      worker_allowed_drivers: ['acp-stdio:claude-code'],
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'standard',
    });
    const acpRpc = new RelayV2WorkerRpcClient({
      mode: 'http',
      baseUrl: `http://127.0.0.1:${server.port}/relay/v2/worker`,
      bearerToken: acpOnlyGrant.token,
    });
    const acpDaemon = new RelayV2WorkerDaemon({
      targetId: 't_acp_only',
      kind: 'remote_sandbox',
      rpc: acpRpc,
      configPath: cfgPath,
      env: bothEnv,
      pullWaitMs: 300,
    });
    cleanups.push(() => acpDaemon.stop());
    const regOk = await acpDaemon.start();
    expect(regOk.registered).toBe(true);
    const storedTarget = store.getTarget('t_acp_only')!;
    const registeredIds = storedTarget.drivers.map((d) => (d as { driver_id: string }).driver_id);
    expect(registeredIds).toEqual(['acp-stdio:claude-code']);

    // Zero-overlap grant MUST still fail closed (403 worker_driver_not_allowed)
    const zeroOverlapGrant = issueRelayV2Grant(store, {
      principal_id: 'zero-worker',
      label: 'codex-only',
      role: 'worker',
      bound_target_id: 't_zero_overlap',
      worker_allowed_drivers: ['acp-stdio:codex'],
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'standard',
    });
    const zeroRpc = new RelayV2WorkerRpcClient({
      mode: 'http',
      baseUrl: `http://127.0.0.1:${server.port}/relay/v2/worker`,
      bearerToken: zeroOverlapGrant.token,
    });
    const zeroDaemon = new RelayV2WorkerDaemon({
      targetId: 't_zero_overlap',
      kind: 'remote_sandbox',
      rpc: zeroRpc,
      configPath: cfgPath,
      env: bothEnv,
    });
    await expect(zeroDaemon.start()).rejects.toThrow(/403/);
  });

  test('Pass 1 Codex regressions & complete Claude/Codex approval state-matrix wire tests', async () => {
    const root = makeTmpDir('gbrain-rv2-matrix-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeClaude = writeFakeClaudeScript(root);
    const fakeCodex = writeFakeCodexScript(root);
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      ANTHROPIC_API_KEY: 'test',
      [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeClaude}`,
      [CODEX_APP_SERVER_BIN_ENV_VAR]: `${process.execPath} ${fakeCodex}`,
    };
    const schema = probeCodexAppServerSchema({ binary: resolveCodexAppServerBinary({ env }), env });
    expect(schema.ok).toBe(true);

    // 1. Codex approvalPolicy mapping (fake-codex strictly rejects invalid policies!)
    expect(mapRelayApprovalPolicyToCodex('harness_default')).toBeUndefined();
    expect(mapRelayApprovalPolicyToCodex('ask_high_risk')).toBe('on-request');
    expect(mapRelayApprovalPolicyToCodex('ask_all')).toBe('untrusted');
    for (const pol of ['harness_default', 'ask_high_risk', 'ask_all'] as const) {
      const s = await startCodexAppServerSession({
        sessionId: 'ses_pol_' + pol,
        cwd: ws,
        enabled: true,
        approvalPolicy: pol,
        pinnedSchemaHashes: [schema.schemaHash!],
        env,
        onEvent: () => {},
      });
      expect(s.isAlive).toBe(true);
      await s.stopGraceful(500);
    }

    // 2. Codex child crash before turn/start reply produces ZERO unhandledRejection
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const crashSes = await startCodexAppServerSession({
        sessionId: 'ses_cx_crash',
        cwd: ws,
        enabled: true,
        pinnedSchemaHashes: [schema.schemaHash!],
        env,
        onEvent: () => {},
      });
      await expect(crashSes.sendPromptTurn('CRASH_BEFORE_START_REPLY')).rejects.toThrow(/exited/);
      await new Promise((r) => setTimeout(r, 80));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    // 3. Codex item/started file-change proposal retention, missing-proposal fail-closed decline,
    //    permissions turn-scoped wire response, elicitation & command state-matrix + timeout
    const cxEvents: RelayV2DriverEmittedEvent[] = [];
    const cxApprovals: RelayV2DriverApprovalEvent[] = [];
    const cxSes = await startCodexAppServerSession({
      sessionId: 'ses_cx_matrix',
      cwd: ws,
      enabled: true,
      pinnedSchemaHashes: [schema.schemaHash!],
      approvalTimeoutMs: 250,
      env,
      onEvent: (e) => cxEvents.push(e),
      onApprovalRequest: (a) => cxApprovals.push(a),
    });
    cleanups.push(async () => { await cxSes.stopGraceful(500); });

    // 3a. Missing item/started fileChange proposal -> auto-declined fail-closed with ZERO onApprovalRequest!
    await cxSes.sendPromptTurn('APPROVAL_CASE:' + JSON.stringify({
      method: 'item/fileChange/requestApproval',
      params: { approvalId: 'apr_fc_missing', itemId: 'fc_unknown' },
    }));
    expect(cxApprovals.length).toBe(0);
    const missingWire = JSON.parse(String(cxEvents.filter((e) => e.kind === 'message.complete').pop()!.payload.text).replace(/^CASE_WIRE:/, ''));
    expect(missingWire).toEqual({ decision: 'decline', reason: 'missing_file_change_proposal' });

    // 3b. Table-driven Codex approval state matrix (command, fileChange w/ item/started, permissions, elicitation form/url)
    const codexCases: Array<{
      id: string;
      startedItem?: Record<string, unknown>;
      method: string;
      params: Record<string, unknown>;
      action: 'approve' | 'deny' | 'cancel' | 'timeout';
      formValues?: Record<string, unknown>;
      expectPathRel?: string;
      expectWire: Record<string, unknown>;
    }> = [
      { id: 'cmd_den', method: 'item/commandExecution/requestApproval', params: { approvalId: 'cmd_den', argv: ['ls'], cwd: '.' }, action: 'deny', expectWire: { decision: 'decline' } },
      { id: 'cmd_can', method: 'item/commandExecution/requestApproval', params: { approvalId: 'cmd_can', argv: ['ls'], cwd: '.' }, action: 'cancel', expectWire: { decision: 'cancel' } },
      { id: 'cmd_to', method: 'item/commandExecution/requestApproval', params: { approvalId: 'cmd_to', argv: ['ls'], cwd: '.' }, action: 'timeout', expectWire: { decision: 'decline', reason: 'approval_timeout' } },
      {
        id: 'fc_app',
        startedItem: { id: 'fc_item_1', type: 'fileChange', changes: [{ path: '.github/workflows/ci.yml', kind: 'modify', diff: '+run: echo hi' }] },
        method: 'item/fileChange/requestApproval',
        params: { approvalId: 'fc_app', itemId: 'fc_item_1' },
        action: 'approve',
        expectPathRel: '.github/workflows/ci.yml',
        expectWire: { decision: 'accept' },
      },
      {
        id: 'fc_den',
        startedItem: { id: 'fc_item_2', type: 'fileChange', changes: [{ path: 'src/a.ts', kind: 'modify', diff: '+x' }] },
        method: 'item/fileChange/requestApproval',
        params: { approvalId: 'fc_den', itemId: 'fc_item_2' },
        action: 'deny',
        expectWire: { decision: 'decline' },
      },
      {
        id: 'fc_can',
        startedItem: { id: 'fc_item_3', type: 'fileChange', changes: [{ path: 'src/b.ts', kind: 'delete' }] },
        method: 'item/fileChange/requestApproval',
        params: { approvalId: 'fc_can', itemId: 'fc_item_3' },
        action: 'cancel',
        expectWire: { decision: 'cancel' },
      },
      {
        id: 'perm_app',
        method: 'item/permissions/requestApproval',
        params: { approvalId: 'perm_app', permissions: { network: true, fs_read: ['/tmp'] } },
        action: 'approve',
        expectWire: { permissions: { network: true, fs_read: ['/tmp'] }, scope: 'turn' },
      },
      {
        id: 'perm_den',
        method: 'item/permissions/requestApproval',
        params: { approvalId: 'perm_den', permissions: { network: true } },
        action: 'deny',
        expectWire: { permissions: {} },
      },
      {
        id: 'perm_can',
        method: 'item/permissions/requestApproval',
        params: { approvalId: 'perm_can', permissions: { network: true } },
        action: 'cancel',
        expectWire: { permissions: {} },
      },
      {
        id: 'el_form_app',
        method: 'mcpServer/elicitation/request',
        params: { approvalId: 'el_form_app', mode: 'form', requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } },
        action: 'approve',
        formValues: { ok: true },
        expectWire: { action: 'accept', content: { ok: true } },
      },
      {
        id: 'el_form_den',
        method: 'mcpServer/elicitation/request',
        params: { approvalId: 'el_form_den', mode: 'form', requestedSchema: { type: 'object', properties: {} } },
        action: 'deny',
        expectWire: { action: 'decline' },
      },
      {
        id: 'el_url_can',
        method: 'mcpServer/elicitation/request',
        params: { approvalId: 'el_url_can', mode: 'url', url: 'https://auth.acme-example.com/ok' },
        action: 'cancel',
        expectWire: { action: 'cancel' },
      },
    ];

    for (const tc of codexCases) {
      const beforeCount = cxApprovals.length;
      const p = cxSes.sendPromptTurn('APPROVAL_CASE:' + JSON.stringify({ startedItem: tc.startedItem, method: tc.method, params: tc.params }));
      await waitFor(() => cxApprovals.length > beforeCount);
      const apr = cxApprovals[cxApprovals.length - 1]!;
      expect(apr.expires_at).toBeDefined();
      if (tc.expectPathRel) expect(apr.action.path_rel).toBe(tc.expectPathRel);
      if (tc.action !== 'timeout') {
        expect(
          cxSes.resolveApprovalDetailed({
            nativeRequestId: apr.native_request_id,
            decision: tc.action,
            canonicalActionSha256: apr.canonical_action_sha256,
            formValues: tc.formValues,
          }),
        ).toEqual({ ok: true });
      }
      await p;
      const wire = JSON.parse(String(cxEvents.filter((e) => e.kind === 'message.complete').pop()!.payload.text).replace(/^CASE_WIRE:/, ''));
      expect(wire).toEqual(tc.expectWire);
    }

    // 4. Table-driven Claude hook bridge state matrix (PreToolUse deny/cancel/timeout + Elicitation form/url cancel)
    const clEvents: RelayV2DriverEmittedEvent[] = [];
    const clApprovals: RelayV2DriverApprovalEvent[] = [];
    const clSes = await startClaudeCliSession({
      sessionId: 'ses_cl_matrix',
      cwd: ws,
      configBaseDir: root,
      hookTimeoutMs: 400,
      env,
      onEvent: (e) => clEvents.push(e),
      onApprovalRequest: (a) => clApprovals.push(a),
    });
    cleanups.push(async () => { await clSes.stopGraceful(500); });

    const claudeCases: Array<{
      req: Record<string, unknown>;
      action: 'deny' | 'cancel' | 'timeout';
      expectDecisionKey: 'permissionDecision' | 'action';
      expectDecisionVal: string;
      expectErrCode?: string;
    }> = [
      { req: { hook_event_name: 'PreToolUse', native_request_id: 'cl_den', tool_name: 'Bash', tool_input: { command: 'rm -rf tmp' } }, action: 'deny', expectDecisionKey: 'permissionDecision', expectDecisionVal: 'deny' },
      { req: { hook_event_name: 'PreToolUse', native_request_id: 'cl_can', tool_name: 'Bash', tool_input: { command: 'echo 2' } }, action: 'cancel', expectDecisionKey: 'permissionDecision', expectDecisionVal: 'deny' },
      { req: { hook_event_name: 'PreToolUse', native_request_id: 'cl_to', tool_name: 'Bash', tool_input: { command: 'echo 3' } }, action: 'timeout', expectDecisionKey: 'permissionDecision', expectDecisionVal: 'deny', expectErrCode: 'approval_timeout' },
      { req: { hook_event_name: 'Elicitation', native_request_id: 'cl_el_can', elicitation_mode: 'form', requested_schema: { type: 'object', properties: {} }, message: 'Confirm' }, action: 'cancel', expectDecisionKey: 'action', expectDecisionVal: 'decline' },
    ];

    for (const tc of claudeCases) {
      const beforeCount = clApprovals.length;
      const p = clSes.sendPromptTurn('HOOK_RAW:' + JSON.stringify(tc.req));
      await waitFor(() => clApprovals.length > beforeCount);
      const apr = clApprovals[clApprovals.length - 1]!;
      expect(apr.expires_at).toBeDefined();
      if (tc.action !== 'timeout') {
        expect(
          clSes.resolveApprovalDetailed({
            nativeRequestId: apr.native_request_id,
            decision: tc.action,
            canonicalActionSha256: apr.canonical_action_sha256,
          }),
        ).toEqual({ ok: true });
      }
      await p;
      const resp = JSON.parse(String(clEvents.filter((e) => e.kind === 'message.complete').pop()!.payload.text).replace(/^HOOK_RESP:/, '')) as Record<string, unknown>;
      // Live gbrain relay hook-bridge CLI stdout MUST emit strictly documented hookSpecificOutput
      // with NO top-level decision and NO continue:false (which would kill the entire Claude session).
      expect(Object.keys(resp)).toEqual(['hookSpecificOutput']);
      const hso = resp.hookSpecificOutput as Record<string, unknown>;
      expect(hso[tc.expectDecisionKey]).toBe(tc.expectDecisionVal);
      if (tc.expectErrCode === 'approval_timeout') {
        expect(String(hso.permissionDecisionReason ?? '')).toMatch(/timed out/i);
      }
    }
    expect(
      clEvents.some((e) => e.kind === 'notice' && e.payload.event === 'approval_expired' && e.payload.native_request_id === 'cl_to'),
    ).toBe(true);
  });

  test('Pass 2 review regressions: enabled_drivers config persistence, multi-file paths_rel risk, legacy string/id worker grants, OAuth probe, thread/resume policy, item/updated, system-frame steer, and adapter expires_at', async () => {
    const root = makeTmpDir('gbrain-rv2-p2reg-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeClaude = writeFakeClaudeScript(root);
    const fakeCodex = writeFakeCodexScript(root);

    // 1. Multi-file file_change approval with safe primary path + sensitive secondary path escalates to high risk and binds paths_rel
    const multiRisk = validateAndClassifyApprovalAction(
      'file_change',
      {
        path_rel: 'src/safe.ts',
        paths_rel: ['src/safe.ts', '.env'],
        op: 'modify',
        diff_sha256: 'a'.repeat(64),
      },
    );
    expect(multiRisk.risk_tier).toBe('high');
    expect(multiRisk.action.paths_rel).toEqual(['.env', 'src/safe.ts']);
    const envA = computeCanonicalApprovalEnvelope({
      target_id: 't1',
      workspace_handle: 'ws1',
      session_id: 's1',
      lease_epoch: 1,
      worker_incarnation_id: 'w1',
      native_request_id: 'nr_a',
      action_kind: 'file_change',
      action: { path_rel: 'src/safe.ts', paths_rel: ['src/safe.ts', 'src/b.ts'], op: 'modify', diff_sha256: 'b'.repeat(64) },
    });
    const envB = computeCanonicalApprovalEnvelope({
      target_id: 't1',
      workspace_handle: 'ws1',
      session_id: 's1',
      lease_epoch: 1,
      worker_incarnation_id: 'w1',
      native_request_id: 'nr_a',
      action_kind: 'file_change',
      action: { path_rel: 'src/safe.ts', paths_rel: ['src/safe.ts', '.env'], op: 'modify', diff_sha256: 'b'.repeat(64) },
    });
    expect(envA.canonical_action_sha256).not.toBe(envB.canonical_action_sha256);

    // 2. loadWorkerConfig & addWorkerRepo preserve enabled_drivers; CLI relay worker probe honors enabled_drivers
    const cfgPath = join(root, 'worker-v2.config.json');
    saveWorkerConfig(
      {
        version: 1,
        enabled_drivers: ['acp-stdio'],
        repos: {},
      },
      { configPath: cfgPath },
    );
    expect(loadWorkerConfig({ configPath: cfgPath }).enabled_drivers).toEqual(['acp-stdio']);
    addWorkerRepo('my-app', ws, { configPath: cfgPath });
    expect(loadWorkerConfig({ configPath: cfgPath }).enabled_drivers).toEqual(['acp-stdio']);

    const oauthEnv = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth_test_token_value',
      [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeClaude}`,
      [CODEX_APP_SERVER_BIN_ENV_VAR]: `${process.execPath} ${fakeCodex}`,
    };
    const oauthProbe = probeClaudeCliDriver({ env: oauthEnv, bare: false });
    expect(oauthProbe.available).toBe(true);
    expect(oauthProbe.probe_error).toBeUndefined();
    expect(probeClaudeCliDriver({ env: oauthEnv, bare: true }).available).toBe(false);

    const probeCli = spawnSync(
      process.execPath,
      ['src/cli.ts', 'relay', 'worker', 'probe', '--config', cfgPath, '--json'],
      { env: oauthEnv, encoding: 'utf8', timeout: 30_000 },
    );
    expect(probeCli.status, probeCli.stderr).toBe(0);
    const probeDoc = JSON.parse(probeCli.stdout) as { drivers: Array<{ driver_id: string }> };
    expect(probeDoc.drivers.some((d) => d.driver_id === CLAUDE_CLI_DRIVER_ID)).toBe(false);

    // 3. Worker registration downgrades unpermitted drivers to not_permitted_by_grant & legacy string/{id} descriptors keep harnesses
    const dbPath = join(root, 'reg.sqlite');
    const store = openRelayV2Store({ dbPath });
    const pubsub = new RelayV2PubSub();
    const server = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      pubsub,
      workerUdsSocketPath: join(root, 'w.sock'),
      workerUdsSecretPath: join(root, 'w.secret'),
    });
    cleanups.push(async () => { await server.stop(); store.close(); });

    const strGrant = issueRelayV2Grant(store, {
      principal_id: 'w-str',
      label: 'w-str',
      role: 'worker',
      bound_target_id: 't_str_legacy',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
      worker_allowed_drivers: ['acp-stdio'],
      allowed_harnesses: ['*'],
      scopes: ['worker:exec'],
    });
    const strRpc = new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: server.workerBaseUrl, bearerToken: strGrant.token });
    const strReg = await strRpc.register({
      target_id: 't_str_legacy',
      label: 'Legacy String Drivers',
      kind: 'local_host',
      isolation_level: 'same_uid_advisory',
      trust_tier: 'owner_only',
      can_enforce_approvals: false,
      allowed_workspace_roots: [ws],
      worker_incarnation_id: 'winc_str_1',
      drivers: ['acp-stdio', 'claude-cli'] as unknown as [],
      harnesses: ['claude-code', 'codex'],
      transport: 'worker_pull',
    });
    expect(strReg.ok).toBe(true);
    const storedStrTarget = store.getTarget('t_str_legacy')!;
    expect(storedStrTarget.drivers).toEqual(['acp-stdio']);
    expect(storedStrTarget.harnesses).toEqual(['claude-code', 'codex']);

    const idObjReg = await strRpc.register({
      target_id: 't_str_legacy',
      label: 'Legacy {id} Drivers',
      kind: 'local_host',
      isolation_level: 'same_uid_advisory',
      trust_tier: 'owner_only',
      can_enforce_approvals: false,
      allowed_workspace_roots: [ws],
      worker_incarnation_id: 'winc_str_2',
      drivers: [{ id: 'acp-stdio' }, { id: 'claude-cli' }] as unknown as [],
      harnesses: ['claude-code'],
      transport: 'worker_pull',
    });
    expect(idObjReg.ok).toBe(true);
    expect(store.getTarget('t_str_legacy')!.drivers).toEqual([{ id: 'acp-stdio' }]);
    expect(store.getTarget('t_str_legacy')!.harnesses).toEqual(['claude-code']);

    const partialGrant = issueRelayV2Grant(store, {
      principal_id: 'w-part',
      label: 'w-part',
      role: 'worker',
      bound_target_id: 't_part',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
      worker_allowed_drivers: ['acp-stdio:codex'],
      scopes: ['worker:exec'],
    });
    const partDaemon = new RelayV2WorkerDaemon({
      targetId: 't_part',
      label: 'Partial Grant Worker',
      kind: 'local_host',
      isolationLevel: 'same_uid_advisory',
      trustTier: 'owner_only',
      canEnforceApprovals: false,
      configPath: join(root, 'empty-cfg.json'),
      env: { ...oauthEnv, GBRAIN_RELAY_V2_CODEX_BIN: `${process.execPath} ${fakeCodex}` },
      rpc: new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: server.workerBaseUrl, bearerToken: partialGrant.token }),
    });
    cleanups.push(() => partDaemon.stop());
    const startedPart = await partDaemon.start();
    const claudeDesc = startedPart.drivers.find((d) => d.driver_id === CLAUDE_CLI_DRIVER_ID)!;
    expect(claudeDesc.available).toBe(false);
    expect(claudeDesc.probe_error).toBe('not_permitted_by_grant');

    // 4. ClaudeCliDriver & CodexAppServerDriver forward expires_at, bridge-client.json records hook_timeout_ms, system frame confirms idle steer, and Codex thread/resume forwards approvalPolicy + item/updated proposal capture
    const seenClaudeAprs: Array<{ expires_at?: string }> = [];
    const clDriver = new ClaudeCliDriver({ configBaseDir: root, hookTimeoutMs: 420_000, env: oauthEnv });
    cleanups.push(() => clDriver.close());
    const clHandle = await clDriver.startSession(
      {
        session_id: 'ses_p2_cl',
        lease_epoch: 1,
        worker_incarnation_id: 'winc_p2',
        harness_id: 'claude-code',
        workspace_handle: 'my-app',
        workspace_root: ws,
        prompt: '',
        approval_policy: 'ask_all',
        require_enforced_approvals: false,
        idempotency_key: 'k_cl_1',
      },
      {
        emit: () => {},
        requestApproval: async (req) => {
          seenClaudeAprs.push({ expires_at: req.expires_at });
          return 'apr_cl_1';
        },
      },
    );
    const clActive = clDriver.getActiveSession(clHandle.session_id)!;
    const bridgeCfg = JSON.parse(readFileSync(clActive.supervisorConfig.bridgeClientConfigPath!, 'utf8')) as {
      hook_timeout_ms?: number;
    };
    expect(bridgeCfg.hook_timeout_ms).toBe(420_000);
    const sysSteer = await clActive.steer('SYSTEM_ONLY_ACK', 'auto', { observeMs: 120 });
    expect(sysSteer.delivery_state).toBe('outcome_unknown');
    expect(sysSteer.confirmed).toBe(false);
    await waitFor(() => !clActive.isRunningTurn);
    const hookPrompt = clActive.sendPromptTurn('HOOK_BASH');
    await waitFor(() => seenClaudeAprs.length > 0);
    expect(seenClaudeAprs[0]!.expires_at).toBeDefined();
    clActive.resolveApprovalDetailed({ nativeRequestId: 'tu_bash_1', decision: 'deny' });
    await hookPrompt;

    const schema = probeCodexAppServerSchema({ binary: resolveCodexAppServerBinary({ env: oauthEnv }), env: oauthEnv });
    expect(schema.ok).toBe(true);
    const seenCodexAprs: Array<{ expires_at?: string; action: Record<string, unknown> }> = [];
    const cxEvents: Array<{ kind: string; payload: Record<string, unknown> | null }> = [];
    const cxDriver = new CodexAppServerDriver({ enabled: true, env: oauthEnv, pinnedSchemaHashes: [schema.schemaHash!] });
    cleanups.push(() => cxDriver.close());
    const cxHandle = await cxDriver.resumeSession(
      {
        session_id: 'ses_p2_cx',
        lease_epoch: 1,
        worker_incarnation_id: 'winc_p2',
        harness_id: 'codex',
        native_session_id: 'thr_resume_policy_1',
        workspace_handle: 'my-app',
        workspace_root: ws,
        approval_policy: 'ask_all',
        require_enforced_approvals: false,
        idempotency_key: 'k_cx_1',
      },
      {
        emit: (ev) => { cxEvents.push({ kind: ev.kind, payload: ev.payload }); },
        requestApproval: async (req) => {
          seenCodexAprs.push({ expires_at: req.expires_at, action: req.action });
          return 'apr_cx_1';
        },
      },
    );
    await waitFor(() => cxEvents.some((e) => e.kind === 'plan.update' && e.payload?.approvalPolicy === 'untrusted'));
    const cxActive = cxDriver.getActiveSession(cxHandle.session_id)!;
    const updTurn = cxActive.sendPromptTurn(
      'APPROVAL_CASE:' +
        JSON.stringify({
          updatedItem: {
            id: 'fc_upd_1',
            type: 'fileChange',
            changes: [{ path: 'src/safe.ts', kind: 'modify' }, { path: '.env', kind: 'modify' }],
          },
          method: 'item/fileChange/requestApproval',
          params: { approvalId: 'fc_upd_apr', itemId: 'fc_upd_1' },
        }),
    );
    await waitFor(() => seenCodexAprs.length > 0);
    expect(seenCodexAprs[0]!.expires_at).toBeDefined();
    expect(seenCodexAprs[0]!.action.paths_rel).toEqual(['.env', 'src/safe.ts']);
    cxActive.resolveApprovalDetailed({ nativeRequestId: 'fc_upd_apr', decision: 'deny' });
    await updTurn;
  });

  test('Pass 3 R12 regressions: Codex queue no-in-memory-ACK + Core hold, initial prompt failure rejection, unix socket collision guard, diff_sha256 verification, approval_transport_gone, malformed schema pin rejection, FIFO bisection retry, stale turn/completed, and Claude non-delta dedupe + hook timeout + bare policy guard', async () => {
    const root = makeTmpDir('gbrain-rv2-p3reg-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeClaude = writeFakeClaudeScript(root);
    const fakeCodex = writeFakeCodexScript(root);
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      ANTHROPIC_API_KEY: 'test',
      [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeClaude}`,
      [CODEX_APP_SERVER_BIN_ENV_VAR]: `${process.execPath} ${fakeCodex}`,
    };
    const schema = probeCodexAppServerSchema({ binary: resolveCodexAppServerBinary({ env }), env });
    expect(schema.ok).toBe(true);

    // 1. Malformed explicit Codex schema pin fails closed (never disables pinning)
    const badPinProbe = probeCodexAppServerDriver({ enabled: true, env, pinnedSchemaHashes: ['not-a-valid-sha'], verifySchema: false });
    expect(badPinProbe.available).toBe(false);
    expect(badPinProbe.probe_error).toBe('invalid_schema_hash_pin');
    const badPinSchema = probeCodexAppServerSchema({ binary: resolveCodexAppServerBinary({ env }), env, pinnedSchemaHashes: ['not-a-valid-sha'] });
    expect(badPinSchema.ok).toBe(false);
    expect(badPinSchema.error).toBe('invalid_schema_hash_pin');

    // 2. Concurrent / existing unix:// socket path refused before spawning
    const occupiedSock = join(root, 'occupied.sock');
    writeFileSync(occupiedSock, 'placeholder', { mode: 0o600 });
    await expect(
      startCodexAppServerSession({
        sessionId: 'ses_unix_dup',
        cwd: ws,
        enabled: true,
        listenUrl: `unix://${occupiedSock}`,
        pinnedSchemaHashes: [schema.schemaHash!],
        env,
        onEvent: () => {},
      }),
    ).rejects.toThrow(/unix socket path already in use/i);

    // 3. Initial prompt turn/start rejection fails startCodexAppServerSession cleanly (never swallowed)
    await expect(
      startCodexAppServerSession({
        sessionId: 'ses_init_rej',
        cwd: ws,
        enabled: true,
        initialPrompt: 'REJECT_TURN_START',
        pinnedSchemaHashes: [schema.schemaHash!],
        env,
        onEvent: () => {},
      }),
    ).rejects.toThrow(/turn_start_rejected_by_server/);

    // 4. Codex queue mode rejects while running (never ACKs in-memory), stale turn/completed ignored, mismatched diff_sha256 declined, and dead-transport approval returns approval_transport_gone
    const cxEvents: RelayV2DriverEmittedEvent[] = [];
    const cxAprs: RelayV2DriverApprovalEvent[] = [];
    const cxSes = await startCodexAppServerSession({
      sessionId: 'ses_p3_cx',
      cwd: ws,
      enabled: true,
      pinnedSchemaHashes: [schema.schemaHash!],
      env,
      onEvent: (e) => cxEvents.push(e),
      onApprovalRequest: (a) => cxAprs.push(a),
    });
    cleanups.push(async () => { await cxSes.stopGraceful(500); });

    // Stale turn/completed for old turn ID does not truncate active turn
    const staleRes = await cxSes.sendPromptTurn('STALE_COMPLETE_TEST');
    expect(staleRes.stopReason).toBe('completed');
    const staleText = String(cxEvents.filter((e) => e.kind === 'message.complete').pop()!.payload.text);
    expect(staleText).toBe('part1-part2');

    // Mismatched params.diff_sha256 on fileChange fails closed (declined, not deduplicated)
    const badShaTurn = cxSes.sendPromptTurn(
      'APPROVAL_CASE:' +
        JSON.stringify({
          startedItem: { id: 'fc_bad_sha', type: 'fileChange', changes: [{ path: 'src/a.ts', kind: 'modify' }] },
          method: 'item/fileChange/requestApproval',
          params: { approvalId: 'apr_bad_sha', itemId: 'fc_bad_sha', diff_sha256: '0'.repeat(64) },
        }),
    );
    await badShaTurn;
    const badShaWire = JSON.parse(String(cxEvents.filter((e) => e.kind === 'message.complete').pop()!.payload.text).replace(/^CASE_WIRE:/, ''));
    expect(badShaWire).toEqual({ decision: 'decline', reason: 'diff_sha256_mismatch' });

    // Queue mode while running rejects rather than fake-acking an in-memory buffer
    const holdP = cxSes.sendPromptTurn('HOLD_OPEN');
    await waitFor(() => cxSes.isRunningTurn);
    const qRes = await cxSes.steer('queued-msg', 'queue');
    expect(qRes.delivery_state).toBe('rejected');
    expect(qRes.confirmed).toBe(false);
    expect(qRes.error).toBe('queued_prompt_unsupported_while_running');
    await cxSes.interruptTurn(2_000);
    await holdP.catch(() => {});

    // Dead transport approval returns approval_transport_gone
    const goneTurn = cxSes.sendPromptTurn(
      'APPROVAL_CASE:' +
        JSON.stringify({
          method: 'item/commandExecution/requestApproval',
          params: { approvalId: 'apr_gone', argv: ['echo', '1'], cwd: '.' },
        }),
    );
    await waitFor(() => cxAprs.some((a) => a.native_request_id === 'apr_gone'));
    const goneApr = cxAprs.find((a) => a.native_request_id === 'apr_gone')!;
    cxSes.killImmediateSync('test_drop_transport');
    await goneTurn.catch(() => {});
    expect(
      cxSes.resolveApprovalDetailed({
        nativeRequestId: 'apr_gone',
        decision: 'approve',
        canonicalActionSha256: goneApr.canonical_action_sha256,
      }),
    ).toEqual({ ok: false, error: 'approval_transport_gone' });

    // 5. Claude CLI: non-delta short assistant text NOT duplicated on result; hook settings include explicit timeout; apiKeyHelper wired in non-bare settings and rejected on bare; empty hook socket returns approval_transport_gone
    const bareHelperProbe = probeClaudeCliDriver({ env: { PATH: process.env.PATH, [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeClaude}` }, bare: true, apiKeyHelper: '/bin/echo key' });
    expect(bareHelperProbe.available).toBe(false);
    const nonBareHelperProbe = probeClaudeCliDriver({ env: { PATH: process.env.PATH, [CLAUDE_CLI_BIN_ENV_VAR]: `${process.execPath} ${fakeClaude}` }, bare: false, apiKeyHelper: '/bin/echo key' });
    expect(nonBareHelperProbe.available).toBe(true);

    const clEvents: RelayV2DriverEmittedEvent[] = [];
    const clSes = await startClaudeCliSession({
      sessionId: 'ses_p3_cl',
      cwd: ws,
      configBaseDir: root,
      hookTimeoutMs: 300_000,
      apiKeyHelper: '/bin/echo key',
      env,
      onEvent: (e) => clEvents.push(e),
    });
    cleanups.push(async () => { await clSes.stopGraceful(500); });
    const hooksSettingsDoc = JSON.parse(readFileSync(clSes.supervisorConfig.hooksSettingsPath, 'utf8')) as {
      apiKeyHelper?: string;
      hooks: { PreToolUse: Array<{ hooks: Array<{ timeout?: number }> }>; Elicitation: Array<{ hooks: Array<{ timeout?: number }> }> };
    };
    expect(hooksSettingsDoc.apiKeyHelper).toBe('/bin/echo key');
    expect(hooksSettingsDoc.hooks.PreToolUse[0]!.hooks[0]!.timeout).toBeGreaterThanOrEqual(310);
    expect(hooksSettingsDoc.hooks.Elicitation[0]!.hooks[0]!.timeout).toBeGreaterThanOrEqual(310);

    // Non-delta short assistant text followed by identical result emits text ONCE, not twice
    await clSes.sendPromptTurn('NON_DELTA_SHORT_DUP');
    const nonDeltaComplete = String(clEvents.filter((e) => e.kind === 'message.complete').pop()!.payload.text);
    expect(nonDeltaComplete).toBe('SHORT_EXACT_ANSWER');

    // Hook bridge with disconnected socket returns approval_transport_gone
    const emptyBridgeAprs: RelayV2DriverApprovalEvent[] = [];
    const emptyBridge = await ClaudeHookUdsBridge.start({
      sessionId: 'ses_empty_sock',
      workspaceRoot: ws,
      socketDir: root,
      onApprovalRequest: (a) => emptyBridgeAprs.push(a),
    });
    cleanups.push(() => emptyBridge.close());
    // Send hook request with tiny client timeout so client closes its socket while bridge entry stays pending
    await expect(
      sendClaudeHookUdsRequest(
        emptyBridge.socketPath,
        {
          hook_token: emptyBridge.hookToken,
          session_id: 'ses_empty_sock',
          nonce: 'nc_empty_01',
          hook_event_name: 'PreToolUse',
          native_request_id: 'tu_drop_1',
          tool_name: 'Bash',
          tool_input: { command: 'echo hi' },
        },
        { timeoutMs: 80 },
      ),
    ).rejects.toThrow();
    await waitFor(() => emptyBridgeAprs.length > 0);
    await new Promise((r) => setTimeout(r, 60));
    expect(
      emptyBridge.resolveApproval({
        nativeRequestId: 'tu_drop_1',
        decision: 'approve',
        canonicalActionSha256: emptyBridgeAprs[0]!.canonical_action_sha256,
      }),
    ).toEqual({ ok: false, error: 'approval_transport_gone' });

    // 6. Event-batch bisection retry preserves strict FIFO order when left half partially delivers and E arrives mid-flush
    const deliveredIds: string[] = [];
    let bThrewOnce = false;
    let managedFifo: {
      sessionId: string;
      leaseEpoch: number;
      harnessId: string;
      driverId: string;
      session: { isAlive: boolean };
      pendingEvents: RelayV2DriverEmittedEvent[];
      flushPromise: Promise<void> | null;
      flushRetryTimer?: ReturnType<typeof setTimeout>;
    };
    const fifoRpc = {
      register: async () => ({ ok: true, status: 200, data: {} }),
      heartbeat: async () => ({ ok: true, status: 200, data: { sessions: [] } }),
      pull: async () => ({ ok: true, status: 200, data: { commands: [] } }),
      pushEvents: async (payload: { events: Array<{ event_id: string }> }) => {
        const ids = payload.events.map((e) => e.event_id);
        if (ids.length === 4 && ids[0] === 'A') {
          managedFifo.pendingEvents.push({ event_id: 'E', ts: new Date().toISOString(), kind: 'notice', payload: { seq: 'E' } });
          return { ok: false, status: 400, data: { code: 'invalid_event' } };
        }
        if (ids.includes('A')) return { ok: false, status: 400, data: { code: 'invalid_event' } };
        if (ids.length === 1 && ids[0] === 'B' && !bThrewOnce) {
          bThrewOnce = true;
          throw new Error('transient_network_drop');
        }
        deliveredIds.push(...ids);
        return { ok: true, status: 200, data: { appended: ids.length } };
      },
      ack: async () => ({ ok: true, status: 200, data: {} }),
      submitApproval: async () => ({ ok: true, status: 200, data: {} }),
    } as unknown as RelayV2WorkerRpcClient;
    const fifoDaemon = new RelayV2WorkerDaemon({ rpc: fifoRpc, targetId: 't_fifo' });
    fifoDaemon.selfFence.trackSession('ses_fifo', Date.now());
    managedFifo = {
      sessionId: 'ses_fifo',
      leaseEpoch: 1,
      harnessId: 'claude-code',
      driverId: 'claude-cli',
      session: { isAlive: true },
      pendingEvents: ['A', 'B', 'C', 'D'].map((id) => ({ event_id: id, ts: new Date().toISOString(), kind: 'notice', payload: { seq: id } })),
      flushPromise: null,
    };
    await (fifoDaemon as unknown as { flushSessionEvents(m: unknown, fromRetry?: boolean): Promise<void> }).flushSessionEvents(managedFifo);
    if (managedFifo.flushRetryTimer) {
      clearTimeout(managedFifo.flushRetryTimer);
      managedFifo.flushRetryTimer = undefined;
    }
    await (fifoDaemon as unknown as { flushSessionEvents(m: unknown, fromRetry?: boolean): Promise<void> }).flushSessionEvents(managedFifo, true);
    expect(deliveredIds).toEqual(['B', 'C', 'D', 'E']);

    // 7. Core holds mode='queue' on a running Codex session (supports_queued_prompt=false, supports_proven_mid_turn_steer=true) AND execStartCommand rejects ask_all on claude-cli-bare
    const qStore = openRelayV2Store({ dbPath: join(root, 'queue-hold.sqlite') });
    cleanups.push(() => qStore.close());
    const qWorkerGrant = issueRelayV2Grant(qStore, {
      principal_id: 'w-q',
      label: 'w-q',
      role: 'worker',
      bound_target_id: 't_q',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
      scopes: ['worker:exec'],
    }).grant;
    const qCtlGrant = issueRelayV2Grant(qStore, {
      principal_id: 'owner-q',
      label: 'owner-q',
      role: 'controller',
      scopes: ['session:read', 'session:control'],
    }).grant;
    qStore.upsertTarget({
      target_id: 't_q',
      grant_id: qWorkerGrant.grant_id,
      label: 'Codex Mid-Turn Target',
      kind: 'local_host',
      isolation_level: 'same_uid_advisory',
      trust_tier: 'owner_only',
      can_enforce_approvals: false,
      allowed_workspace_roots: [ws],
      worker_incarnation_id: 'winc_q',
      drivers: [
        {
          driver_id: CODEX_APP_SERVER_DRIVER_ID,
          harness_id: 'codex',
          available: true,
          supports_proven_mid_turn_steer: true,
          supports_queued_prompt: false,
          supports_approvals: true,
          can_enforce_approvals: false,
        },
      ],
      harnesses: ['codex'],
      transport: 'worker_pull',
      status: 'online',
    });
    const qSess = qStore.createSession({
      owner_principal_id: 'owner-q',
      grant_id: qCtlGrant.grant_id,
      title: 'codex-q-test',
      harness_id: 'codex',
      driver_id: CODEX_APP_SERVER_DRIVER_ID,
      lease_owner_target_id: 't_q',
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      status: 'running',
      workspace_handle: 'my-app',
      idempotency_key: 'q_ses_1',
      request_hash: 'q_hash_1',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const qSteerOut = await executeRelayV2Tool({
      store: qStore,
      grant: qCtlGrant,
      toolName: 'session_steer',
      args: { session_id: qSess.session.session_id, text: 'wait for idle', mode: 'queue', idempotency_key: 'q_hold_1' },
    });
    expect(qSteerOut.ok, JSON.stringify(qSteerOut.error)).toBe(true);
    expect((qSteerOut.data as { held_until_idle?: boolean }).held_until_idle).toBe(true);

    // 8. Capy review regression: Codex initial-turn timeout retains activeTurnId, interrupts cleanly, and emits idle only on turn/completed (never prematurely)
    const toEvents: RelayV2DriverEmittedEvent[] = [];
    const toSes = await startCodexAppServerSession({
      sessionId: 'ses_cx_to',
      cwd: ws,
      enabled: true,
      pinnedSchemaHashes: [schema.schemaHash!],
      env,
      onEvent: (e) => toEvents.push(e),
    });
    cleanups.push(async () => { await toSes.stopGraceful(500); });
    await toSes.startInitialPrompt('HOLD_OPEN', { timeoutMs: 80 });
    expect(toSes.isRunningTurn).toBe(true);
    await waitFor(() => toEvents.some((e) => e.kind === 'error' && e.payload.code === 'turn_timeout'));
    await waitFor(() => toEvents.some((e) => e.kind === 'message.complete'));
    await waitFor(() => toEvents.some((e) => e.kind === 'session.state' && e.payload.status === 'idle'));
    const errIdx = toEvents.findIndex((e) => e.kind === 'error' && e.payload.code === 'turn_timeout');
    const completeIdx = toEvents.findIndex((e) => e.kind === 'message.complete');
    const idleIdx = toEvents.findIndex((e) => e.kind === 'session.state' && e.payload.status === 'idle');
    expect(errIdx).toBeGreaterThan(-1);
    expect(completeIdx).toBeGreaterThan(errIdx);
    expect(idleIdx).toBeGreaterThan(completeIdx);
    expect(toSes.isRunningTurn).toBe(false);
  });
});
