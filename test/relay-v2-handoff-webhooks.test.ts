/**
 * Agent Relay v2 PR 5 Acceptance Suite:
 *   1. Hardened SSRF Guard (net-guard-v2.ts) + DNS-rebinding connect-time IP pinning
 *   2. Standard Webhooks v1.0.0 (webhooks.ts) + HMAC/replay/DLQ/revoked-grant drop + CLI
 *   3. Direct Tailnet WhoIs (tailnet-whois.ts) + self-IP refusal vs --behind-serve rejection
 *   4. Real Git Handoff Security Gates (handoff.ts + handoff-git.ts) over loopback git-http-backend
 *   5. Two-Worker Subprocess E2E: planned live handoff (patch_bundle + git_ref), missing-upstream
 *      pre-quiesce refusal, stage rollback + handoff_abort + lazy resume, lost activate ACK ->
 *      failed_uncertain closed ONLY by command-bound receipt/reconcile (never plain heartbeat),
 *      and real source-offline lid-closed allow_unverified_fork: true E2E!
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createServer as createNetServer } from 'node:net';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from '../src/core/spawn.ts';
import { issueRelayV2Grant } from '../src/relay-session/grants.ts';
import {
  abortHandoffWorkspace,
  deleteHandoffRemoteRef,
  deleteHandoffRemoteRefAsync,
  finalizeHandoffExportAfterQuiesce,
  finalizeHandoffExportAfterQuiesceAsync,
  markWorktreeActivated,
  preflightHandoffExport,
  preflightHandoffExportAsync,
  readWorktreeOwnerMarker,
  resolveHandoffWorktreeDir,
  resolveSessionWorktree,
  writeWorktreeOwnerMarker,
  runHardenedGit,
  stageHandoffWorkspace,
  stageHandoffWorkspaceAsync,
  validatePinnedGitRemoteUrl,
} from '../src/relay-session/handoff.ts';
import { RelayV2HttpHandler, startRelayV2Server } from '../src/relay-session/mcp-server.ts';
import {
  NetGuardV2Error,
  classifyOutboundIp,
  pinnedOutboundRequest,
  resolveAndPinOutboundTarget,
  validateOutboundUrl,
} from '../src/relay-session/net-guard-v2.ts';
import { MockDriver, createLocalDriverBridge, type RelayV2DriverExecutionBridge } from '../src/relay-session/drivers/mock-driver.ts';
import { executeRelayV2Tool } from '../src/relay-session/operations.ts';
import { relayV2Sanitize } from '../src/relay-session/sanitize.ts';
import { openRelayV2Store } from '../src/relay-session/store.ts';
import { sweepRelayV2Once } from '../src/relay-session/sweeper.ts';
import {
  createTailnetWhoIsResolver,
  parseTailnetHostCidr,
  verifyDirectTailnetWhoIs,
} from '../src/relay-session/tailnet-whois.ts';
import {
  createRelayV2Webhook,
  deliverDueWebhooksOnce,
  listRelayV2WebhookDeliveries,
  listRelayV2Webhooks,
  mintStandardWebhookSecret,
  replayRelayV2WebhookDlq,
  setRelayV2WebhookStatus,
  signStandardWebhook,
  verifyStandardWebhook,
} from '../src/relay-session/webhooks.ts';
import {
  RelayV2WorkerDaemon,
  RelayV2WorkerRpcClient,
  type WorkerRepoEntry,
} from '../src/relay-session/worker-client.ts';
import { runRelayV2Webhook } from '../src/commands/relay-v2-webhook.ts';

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix = 'gbrain-rv2-p5-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // ignore teardown errors
    }
  }
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

async function waitFor<T>(
  fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  timeoutMs = 15_000,
  stepMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function gitOk(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  const res = spawnSync('git', args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
  }
  return String(res.stdout ?? '');
}

/**
 * Start a real loopback smart-HTTP git server backed by /usr/lib/git-core/git-http-backend
 * so all handoff git tests exercise real network HTTP transport while keeping
 * -c protocol.file.allow=never strictly enforced!
 */
async function startLoopbackGitHttpServer(projectRoot: string): Promise<{
  url: string;
  stop: () => void;
}> {
  const backendBin = existsSync('/usr/lib/git-core/git-http-backend')
    ? '/usr/lib/git-core/git-http-backend'
    : '/usr/libexec/git-core/git-http-backend';
  const scriptPath = join(projectRoot, '_git_http_srv.ts');
  const srvCode = `
import { spawnSync } from 'node:child_process';
const projectRoot = process.env.GIT_HTTP_TEST_ROOT!;
const backendBin = process.env.GIT_HTTP_BACKEND_BIN!;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const bodyBuf = req.method === 'POST' || req.method === 'PUT' ? Buffer.from(await req.arrayBuffer()) : Buffer.alloc(0);
    const proc = spawnSync(backendBin, [], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method,
        PATH_INFO: u.pathname,
        QUERY_STRING: u.search.startsWith('?') ? u.search.slice(1) : '',
        CONTENT_TYPE: req.headers.get('content-type') ?? '',
        CONTENT_LENGTH: String(bodyBuf.byteLength),
        REMOTE_ADDR: '127.0.0.1',
      },
      input: bodyBuf,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 15_000,
    });
    const rawOut = Buffer.isBuffer(proc.stdout) ? proc.stdout : Buffer.from(String(proc.stdout ?? ''));
    let sepIdx = rawOut.indexOf('\\r\\n\\r\\n');
    let sepLen = 4;
    if (sepIdx === -1) { sepIdx = rawOut.indexOf('\\n\\n'); sepLen = 2; }
    if (sepIdx === -1) return new Response(rawOut, { status: 500 });
    const headerText = rawOut.subarray(0, sepIdx).toString('utf8');
    const payload = rawOut.subarray(sepIdx + sepLen);
    let status = 200;
    const headers = new Headers();
    for (const line of headerText.split(/\\r?\\n/)) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const k = line.slice(0, colon).trim();
      const v = line.slice(colon + 1).trim();
      if (k.toLowerCase() === 'status') {
        const parsed = Number.parseInt(v.split(' ')[0] ?? '200', 10);
        if (Number.isFinite(parsed)) status = parsed;
      } else {
        headers.append(k, v);
      }
    }
    return new Response(payload, { status, headers });
  },
});
console.log('PORT:' + server.port);
`;
  writeFileSync(scriptPath, srvCode, 'utf8');
  const child = Bun.spawn([process.execPath, scriptPath], {
    env: { ...process.env, GIT_HTTP_TEST_ROOT: projectRoot, GIT_HTTP_BACKEND_BIN: backendBin },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  cleanups.push(() => {
    try { child.kill(); } catch { /* ignore */ }
  });
  const reader = child.stdout.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let port = 0;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const m = /PORT:(\d+)/.exec(buf);
    if (m?.[1]) {
      port = Number.parseInt(m[1], 10);
      break;
    }
  }
  reader.releaseLock();
  if (!port) throw new Error('git-http-backend child server failed to print PORT');
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => { try { child.kill(); } catch { /* ignore */ } },
  };
}

/**
 * Create a bare origin repo served over loopback smart HTTP plus separate Src and Dst clones.
 */
async function setupGitHandoffFixture(rootDir: string): Promise<{
  bareDir: string;
  remoteUrl: string;
  srcDir: string;
  dstDir: string;
  baseCommit: string;
}> {
  const reposRoot = join(rootDir, 'git-srv');
  mkdirSync(reposRoot, { recursive: true });
  const bareDir = join(reposRoot, 'demo.git');
  mkdirSync(bareDir, { recursive: true });
  gitOk(bareDir, ['init', '--bare', '-b', 'main']);
  gitOk(bareDir, ['config', 'http.receivepack', 'true']);

  const srv = await startLoopbackGitHttpServer(reposRoot);
  const remoteUrl = `${srv.url}/demo.git`;

  const seedDir = join(rootDir, 'seed');
  mkdirSync(seedDir, { recursive: true });
  gitOk(seedDir, ['init', '-b', 'main']);
  writeFileSync(join(seedDir, 'README.md'), '# Demo App\n', 'utf8');
  writeFileSync(join(seedDir, 'app.ts'), 'export const version = 1;\n', 'utf8');
  gitOk(seedDir, ['add', '.']);
  gitOk(seedDir, ['commit', '-m', 'Initial commit']);
  gitOk(seedDir, ['remote', 'add', 'origin', remoteUrl]);
  gitOk(seedDir, ['push', '-u', 'origin', 'main']);
  const baseCommit = gitOk(seedDir, ['rev-parse', 'HEAD']).trim();

  const srcDir = join(rootDir, 'src-clone');
  const dstDir = join(rootDir, 'dst-clone');
  gitOk(rootDir, ['clone', remoteUrl, srcDir]);
  gitOk(rootDir, ['clone', remoteUrl, dstDir]);
  return { bareDir, remoteUrl, srcDir: realpathSync(srcDir), dstDir: realpathSync(dstDir), baseCommit };
}

/**
 * Clean-room fake ACP v1 harness script that can inspect process.cwd() and read workspace files
 * so two-worker E2E proves the destination ACP subprocess sees the handed-off edits inside
 * <GBRAIN_HOME>/relay-worktrees/<session_id>/.
 */
function writeHandoffFakeAcpScript(dir: string): string {
  const scriptPath = join(dir, 'fake-acp-handoff.ts');
  const code = `#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';

let sessionId = 'acp_ho_' + process.pid;
let activeTimer: ReturnType<typeof setTimeout> | null = null;
let activePromptId: string | number | null = null;

function send(obj: Record<string, unknown>) {
  console.log(JSON.stringify(obj));
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (raw) => {
  const trimmed = raw.trim();
  if (!trimmed) return;
  let msg: any;
  try { msg = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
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
  if (method === 'session/cancel') {
    if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (method === 'session/prompt') {
    const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
    const text = promptBlocks.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join(' ');
    if (text.includes('SLOW_HOLD')) {
      activePromptId = id;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RUNNING_SLOW_PID:' + process.pid } } } });
      activeTimer = setTimeout(() => {
        activePromptId = null;
        activeTimer = null;
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }, 30_000);
      return;
    }
    let reply = 'PID:' + process.pid + ' CWD_BASE:' + basename(process.cwd());
    const m = /READ_FILE:(\\S+)/.exec(text);
    if (m?.[1]) {
      try {
        const content = readFileSync(join(process.cwd(), m[1]), 'utf8');
        reply += ' FILE[' + m[1] + ']=' + content.trim();
      } catch (e: any) {
        reply += ' FILE_ERR:' + String(e?.code ?? e);
      }
    } else {
      reply += ' ECHO:' + text;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;
  writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Hardened SSRF Guard (net-guard-v2.ts) & Connect-Time IP Pinning
// ═════════════════════════════════════════════════════════════════════════════

describe('Relay v2 PR 5: Hardened SSRF Guard & Connect-Time IP Pinning', () => {
  test('blocks every special/private/transition IPv4 & IPv6 range and pre-URL authority tricks', () => {
    const blockedIps = [
      '0.0.0.0', '0.1.2.3', '10.0.0.1', '100.64.0.1', '100.100.100.100',
      '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1',
      '192.0.0.1', '192.0.2.1', '192.168.1.1', '198.18.0.1', '198.51.100.1',
      '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
      '::', '::1', '::169.254.169.254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe',
      '::ffff:127.0.0.1', '::ffff:0:169.254.169.254', '64:ff9b::169.254.169.254',
      '64:ff9b:1::10.0.0.1', '100::1', '2001::1', '2001:db8::1', '2002:a9fe:a9fe::1',
      'fc00::1', 'fd00::1', 'fe80::1', 'ff02::1',
    ];
    for (const ip of blockedIps) {
      const verdict = classifyOutboundIp(ip);
      expect(verdict.allowed).toBe(false);
    }

    // Public routable unicast IPs pass default classifier
    expect(classifyOutboundIp('93.184.216.34').allowed).toBe(true);
    expect(classifyOutboundIp('2606:2800:220:1:248:1893:25c8:1946').allowed).toBe(true);

    // Local interface IPs blocked even if globally routable
    expect(classifyOutboundIp('93.184.216.34', { localInterfaceIps: new Set(['93.184.216.34']) }).allowed).toBe(false);

    // Always-deny metadata IPs CANNOT be allowlisted even with 0.0.0.0/0 or ::/0
    expect(classifyOutboundIp('169.254.169.254', { allowedPrivateCidrs: ['0.0.0.0/0'] }).allowed).toBe(false);
    expect(classifyOutboundIp('100.100.100.100', { allowedPrivateCidrs: ['0.0.0.0/0'] }).allowed).toBe(false);
    expect(classifyOutboundIp('fe80::1', { allowedPrivateCidrs: ['::/0'] }).allowed).toBe(false);

    // Explicit private CIDR allowlist permits ONLY matched non-metadata range
    expect(classifyOutboundIp('127.0.0.1', { allowedPrivateCidrs: ['127.0.0.0/8'] }).allowed).toBe(true);
    expect(classifyOutboundIp('10.0.0.1', { allowedPrivateCidrs: ['127.0.0.0/8'] }).allowed).toBe(false);

    // Pre-URL authority & scheme attacks rejected fail-closed
    const badUrls = [
      'http://93.184.216.34/hook',
      'https://0177.0.0.1/hook',
      'https://0x7f000001/hook',
      'https://2130706433/hook',
      'https://127.1/hook',
      'https://' + 'alice' + ':' + 'cred' + '@93.184.216.34/hook',
      'https://example.com\\@127.0.0.1/hook',
      'https://[fe80::1%25eth0]/hook',
      'https://[::ffff:a9fe:a9fe]/hook',
      'https://[::ffff:0:169.254.169.254]/hook',
      'https://[64:ff9b::169.254.169.254]/hook',
      'https://[2002:a9fe:a9fe::1]/hook',
      'https://[2001::1]/hook',
      'https://[::169.254.169.254]/hook',
      'https://localhost/hook',
    ];
    for (const u of badUrls) {
      expect(() => validateOutboundUrl(u)).toThrow(NetGuardV2Error);
    }
  });

  test('enforces single-DNS-resolution connect-time IP pinning, mixed-DNS refusal, and redirect refusal', async () => {
    // 1. Mixed DNS records (1 public + 1 metadata) MUST fail closed
    await expect(
      resolveAndPinOutboundTarget('https://mixed.example.com/hook', {
        lookupAll: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    ).rejects.toThrow(NetGuardV2Error);

    // 2. Real loopback HTTP server proving connect-time IP pinning resists DNS rebinding!
    const received: Array<{ path: string; host: string | null; body: string }> = [];
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/redir') {
          return new Response('', { status: 302, headers: { location: '/target' } });
        }
        received.push({ path: u.pathname, host: req.headers.get('host'), body: await req.text() });
        return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    cleanups.push(() => srv.stop(true));

    let dnsCalls = 0;
    const rebindingLookup = async () => {
      dnsCalls++;
      // Call 1 returns allowed loopback; Call 2 attempts to rebind to AWS IMDS!
      if (dnsCalls === 1) return [{ address: '127.0.0.1', family: 4 as const }];
      return [{ address: '169.254.169.254', family: 4 as const }];
    };

    const policy = {
      allowedPrivateCidrs: ['127.0.0.0/8'],
      allowInsecureHttpForAllowedCidrs: true,
      blockLocalInterfaceIps: false,
    };

    const res = await pinnedOutboundRequest({
      url: `http://rebind.example.test:${srv.port}/hook`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"hello":"pinned"}',
      policy,
      lookupAll: rebindingLookup,
      maxRedirects: 0,
    });
    expect(res.statusCode).toBe(200);
    expect(res.pinnedIp).toBe('127.0.0.1');
    expect(dnsCalls).toBe(1); // NEVER re-resolved on connect!
    expect(received.length).toBe(1);
    expect(received[0]!.host).toBe(`rebind.example.test:${srv.port}`);
    expect(received[0]!.body).toBe('{"hello":"pinned"}');

    // 3. Redirect blocked by default (maxRedirects: 0)
    await expect(
      pinnedOutboundRequest({
        url: `http://rebind.example.test:${srv.port}/redir`,
        method: 'POST',
        body: '{}',
        policy,
        lookupAll: async () => [{ address: '127.0.0.1', family: 4 as const }],
      }),
    ).rejects.toThrow(NetGuardV2Error);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Standard Webhooks v1.0.0 (HMAC, Replay, DLQ, Revoked-Grant Drop & CLI)
// ═════════════════════════════════════════════════════════════════════════════

describe('Relay v2 PR 5: Standard Webhooks v1.0.0, DLQ Replay, Revoked-Grant Drop & CLI', () => {
  test('verifies Standard Webhooks HMAC, replay window, secret-needle redaction, DLQ replay & revoked-grant drop', async () => {
    // 1. Unit HMAC & replay window verification
    const secret = mintStandardWebhookSecret();
    expect(secret.startsWith('whsec_')).toBe(true);
    const body = JSON.stringify({ event: 'handoff.completed', session_id: 'sess_demo' });
    const nowSec = 1_765_000_000;
    const headers = signStandardWebhook({ secret, webhookId: 'msg_demo_1', timestampSec: nowSec, rawBody: body });
    const seen = new Set<string>();
    expect(
      verifyStandardWebhook({ secret, webhookId: headers['webhook-id'], webhookTimestamp: headers['webhook-timestamp'], webhookSignature: headers['webhook-signature'], rawBody: body, nowSec: nowSec + 10, seenIds: seen }).ok,
    ).toBe(true);
    // Replay rejected!
    expect(
      verifyStandardWebhook({ secret, webhookId: headers['webhook-id'], webhookTimestamp: headers['webhook-timestamp'], webhookSignature: headers['webhook-signature'], rawBody: body, nowSec: nowSec + 11, seenIds: seen }).ok,
    ).toBe(false);
    // Expired timestamp rejected!
    expect(
      verifyStandardWebhook({ secret, webhookId: headers['webhook-id'], webhookTimestamp: headers['webhook-timestamp'], webhookSignature: headers['webhook-signature'], rawBody: body, nowSec: nowSec + 400 }).ok,
    ).toBe(false);
    // Tampered body rejected!
    expect(
      verifyStandardWebhook({ secret, webhookId: headers['webhook-id'], webhookTimestamp: headers['webhook-timestamp'], webhookSignature: headers['webhook-signature'], rawBody: body + ' ', nowSec: nowSec + 10 }).ok,
    ).toBe(false);

    // 2. Live delivery + DLQ + Replay + Revoked-Grant Drop!
    const dir = makeTmpDir('gbrain-rv2-wh-');
    const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
    cleanups.push(() => store.close());

    const ctrl = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'wh-owner',
      role: 'controller',
      require_route: 'loopback',
    });

    let failMode = false;
    const hits: Array<{ id: string; ts: string; sig: string; body: string }> = [];
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const raw = await req.text();
        hits.push({
          id: req.headers.get('webhook-id') ?? '',
          ts: req.headers.get('webhook-timestamp') ?? '',
          sig: req.headers.get('webhook-signature') ?? '',
          body: raw,
        });
        if (failMode) return new Response('boom', { status: 500 });
        return new Response('ok', { status: 200 });
      },
    });
    cleanups.push(() => srv.stop(true));

    const testPolicy = {
      allowedPrivateCidrs: ['127.0.0.0/8'],
      allowInsecureHttpForAllowedCidrs: true,
      blockLocalInterfaceIps: false,
    };

    const created = createRelayV2Webhook(store, {
      grant_id: ctrl.grant.grant_id,
      url: `http://127.0.0.1:${srv.port}/wh`,
      event_kinds: ['session.state', 'handoff.completed'],
      netGuardPolicy: testPolicy,
    });

    // Webhook secret is automatically redacted by store.getSanitizeOptsForSession!
    const sanCheck = relayV2Sanitize(`leaked=${created.secret}`, store.getSanitizeOptsForSession());
    expect(sanCheck.ok).toBe(false);

    // Register online target and create a session -> webhook enqueued automatically in same tx!
    const wGrant = issueRelayV2Grant(store, {
      principal_id: 'worker-wh',
      label: 'worker-wh',
      role: 'worker',
      require_route: 'loopback',
      bound_target_id: 'target-src',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
    });
    store.upsertTarget({
      target_id: 'target-src',
      grant_id: wGrant.grant.grant_id,
      worker_incarnation_id: 'winc_wh_1',
      label: 'Target Src',
      kind: 'local_host',
      isolation_level: 'same_uid_advisory',
      trust_tier: 'owner_only',
      can_enforce_approvals: false,
      allowed_workspace_roots: [dir],
      drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }],
      harnesses: ['codex'],
      transport: 'worker_pull',
      status: 'online',
      meta: {},
    });
    const { session } = store.createSession({
      owner_principal_id: 'alice-example',
      grant_id: ctrl.grant.grant_id,
      title: 'Webhook Test',
      harness_id: 'codex',
      driver_id: 'acp-stdio:codex',
      lease_owner_target_id: 'target-src',
      workspace_handle: 'repo-1',
      idempotency_key: 'idem_wh_s1',
      request_hash: '1'.repeat(64),
      lease_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    store.appendEvents(session.session_id, 1, [
      { event_id: 'ev_wh_1', ts: new Date().toISOString(), kind: 'session.state', payload_json: JSON.stringify({ status: 'idle' }) },
    ]);

    // Deliver -> succeeds with valid Standard Webhooks HMAC signature!
    const r1 = await deliverDueWebhooksOnce(store, { netGuardPolicy: testPolicy });
    expect(r1.delivered).toBe(1);
    expect(hits.length).toBe(1);
    const verified = verifyStandardWebhook({
      secret: created.secret,
      webhookId: hits[0]!.id,
      webhookTimestamp: hits[0]!.ts,
      webhookSignature: hits[0]!.sig,
      rawBody: hits[0]!.body,
    });
    expect(verified.ok).toBe(true);

    // 3. Failure -> DLQ -> Replay -> Delivered!
    failMode = true;
    let fakeNow = Date.now();
    store.appendEvents(
      session.session_id,
      1,
      [{ event_id: 'ev_wh_2', ts: new Date(fakeNow).toISOString(), kind: 'handoff.completed', payload_json: JSON.stringify({ handoff_id: 'ho_1' }) }],
      { now: new Date(fakeNow) },
    );
    for (let i = 0; i < 6; i++) {
      await deliverDueWebhooksOnce(store, { netGuardPolicy: testPolicy, now: () => fakeNow });
      fakeNow += 3_600_000;
    }
    const dlqRows = listRelayV2WebhookDeliveries(store, { webhookId: created.webhook.webhook_id, status: 'dlq' });
    expect(dlqRows.length).toBe(1);

    failMode = false;
    setRelayV2WebhookStatus(store, created.webhook.webhook_id, 'active', { now: new Date(fakeNow) });
    const rep = replayRelayV2WebhookDlq(store, { deliveryId: dlqRows[0]!.delivery_id, now: new Date(fakeNow) });
    expect(rep.replayed).toBe(1);
    const rReplay = await deliverDueWebhooksOnce(store, { netGuardPolicy: testPolicy, now: () => fakeNow });
    expect(rReplay.delivered).toBe(1);

    // 4. Revoked-grant drop (BOTH atomic revoke-time cancellation AND mid-flight TOCTOU pre-send gate -> ZERO HTTP requests!)
    // 4a. Mid-flight TOCTOU race: grant is revoked AFTER claim & DNS lookup, right BEFORE HTTP socket send!
    const toctouGrant = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'wh-toctou',
      role: 'controller',
      require_route: 'loopback',
      now: new Date(fakeNow),
    });
    const toctouWh = createRelayV2Webhook(store, {
      grant_id: toctouGrant.grant.grant_id,
      url: `http://toctou.example.test:${srv.port}/wh`,
      event_kinds: ['handoff.completed'],
      netGuardPolicy: testPolicy,
      now: new Date(fakeNow),
    });
    store.appendEvents(
      session.session_id,
      1,
      [{ event_id: 'ev_wh_3', ts: new Date(fakeNow).toISOString(), kind: 'handoff.completed', payload_json: JSON.stringify({ handoff_id: 'ho_2' }) }],
      { now: new Date(fakeNow) },
    );
    // 4b. Atomic revoke-time cancellation on original ctrl grant
    const revOut = store.revokeGrant(ctrl.grant.grant_id, { now: new Date(fakeNow) });
    expect(revOut.revoked).toBe(true);
    expect(revOut.cancelled_webhooks).toBe(1);
    expect(replayRelayV2WebhookDlq(store, { webhookId: created.webhook.webhook_id, now: new Date(fakeNow) }).replayed).toBe(0);

    // 4c. Mid-flight revocation during DNS resolution drops toctouWh delivery with ZERO outbound HTTP requests!
    const hitsBeforeRevoke = hits.length;
    const rDropped = await deliverDueWebhooksOnce(store, {
      netGuardPolicy: testPolicy,
      lookupAll: async () => {
        store.revokeGrant(toctouGrant.grant.grant_id, { now: new Date(fakeNow) });
        return [{ address: '127.0.0.1', family: 4 as const }];
      },
      now: () => fakeNow,
    });
    expect(rDropped.dropped_revoked).toBe(1);
    expect(rDropped.delivered).toBe(0);
    expect(hits.length).toBe(hitsBeforeRevoke); // ZERO outbound HTTP request sent!
    expect(listRelayV2WebhookDeliveries(store, { webhookId: toctouWh.webhook.webhook_id, status: 'dlq' }).length).toBe(1);
  });

  test('CLI gbrain relay webhook create/list/pause/resume/deliveries/delete honors mode-0600 --out-secret-file', async () => {
    const dir = makeTmpDir('gbrain-rv2-wh-cli-');
    const dbPath = join(dir, 'relay-v2.sqlite');
    const secretFile = join(dir, 'wh.secret');
    const store = openRelayV2Store({ dbPath });
    const ctrl = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'cli-owner',
      role: 'controller',
      require_route: 'loopback',
    });
    store.close();

    const runCli = (subArgs: string[]) => {
      const r = spawnSync(process.execPath, ['src/cli.ts', 'relay', 'webhook', ...subArgs], {
        cwd: process.cwd(),
        env: { ...process.env, GBRAIN_HOME: dir },
        encoding: 'utf8',
        timeout: 15_000,
      });
      if (r.status !== 0) throw new Error(`CLI failed (${r.status}): ${r.stderr}`);
      return JSON.parse(String(r.stdout ?? ''));
    };

    const createOut = runCli([
      'create',
      '--url', 'https://hooks.example.com/relay?token=supersecret',
      '--events', 'approval.requested,handoff.completed',
      '--grant-id', ctrl.grant.grant_id,
      '--out-secret-file', secretFile,
      '--db-path', dbPath,
      '--json',
    ]);
    expect(createOut.ok).toBe(true);
    expect(createOut.secret).toBeUndefined(); // secret omitted from stdout when --out-secret-file is used!
    expect(createOut.secret_file).toBe(secretFile);
    const st = lstatSync(secretFile);
    expect(st.mode & 0o777).toBe(0o600);
    expect(readFileSync(secretFile, 'utf8').trim().startsWith('whsec_')).toBe(true);

    const listOut = runCli(['list', '--db-path', dbPath, '--json']);
    expect(listOut.webhooks.length).toBe(1);
    expect(listOut.webhooks[0].url).not.toContain('supersecret'); // query redacted!

    const wid = createOut.webhook.webhook_id as string;
    expect(runCli(['pause', wid, '--db-path', dbPath, '--json']).webhook.status).toBe('disabled');
    expect(runCli(['resume', wid, '--db-path', dbPath, '--json']).webhook.status).toBe('active');
    expect(runCli(['delete', wid, '--db-path', dbPath, '--json']).deleted).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Direct Tailnet WhoIs (Self-IP Refusal vs --behind-serve Rejection)
// ═════════════════════════════════════════════════════════════════════════════

describe('Relay v2 PR 5: Direct Tailnet WhoIs LocalAPI & --behind-serve Enforcement', () => {
  test('verifies peer via real UDS LocalAPI, refuses self-IP & bad socket, and enforces --behind-serve rejection', async () => {
    expect(parseTailnetHostCidr('100.64.10.20/32')).toBe('100.64.10.20');
    expect(parseTailnetHostCidr('fd7a:115c:a1e0::1/128')).toBe('fd7a:115c:a1e0::1');

    const dir = makeTmpDir('gbrain-rv2-ts-');
    const sockPath = join(dir, 'tailscaled.sock');
    let whoIsCalls = 0;
    let nextWhoIsBody: Record<string, unknown> = {
      Node: {
        StableID: 'node_remote_alice',
        ID: 101,
        Addresses: ['100.64.10.20/32'],
        Tags: ['tag:dev-laptop'],
        Self: false,
      },
      Self: { StableID: 'node_core_host', Addresses: ['100.64.10.1/32'] },
    };

    const udsServer = createNetServer((conn) => {
      let buf = '';
      conn.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\r\n\r\n')) {
          whoIsCalls++;
          const body = JSON.stringify(nextWhoIsBody);
          conn.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
        }
      });
    });
    await new Promise<void>((res) => udsServer.listen(sockPath, res));
    cleanups.push(() => new Promise<void>((res) => udsServer.close(() => res())));

    const localIps = new Set(['100.64.10.1', '127.0.0.1']);

    // 1. Valid direct remote tailnet peer succeeds
    const okRes = await verifyDirectTailnetWhoIs({
      peerIp: '100.64.10.20',
      peerPort: 54321,
      listenerRouteClass: 'tailnet',
      options: { localInterfaceIps: localIps, socketPath: sockPath },
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.identity.node_id).toBe('node_remote_alice');
      expect(okRes.identity.tags).toEqual(['tag:dev-laptop']);
    }

    // 2. Self-IP refused BEFORE LocalAPI call!
    const callsBeforeSelf = whoIsCalls;
    const selfPre = await verifyDirectTailnetWhoIs({
      peerIp: '100.64.10.1',
      peerPort: 54321,
      listenerRouteClass: 'tailnet',
      options: { localInterfaceIps: localIps, socketPath: sockPath },
    });
    expect(selfPre.ok).toBe(false);
    expect(whoIsCalls).toBe(callsBeforeSelf);

    // 3. LocalAPI returning Node.Self=true OR matching Self.StableID refused!
    nextWhoIsBody = {
      Node: { StableID: 'node_core_host', Addresses: ['100.64.10.99/32'], Tags: ['tag:dev-laptop'], Self: true },
      Self: { StableID: 'node_core_host' },
    };
    const selfPost = await verifyDirectTailnetWhoIs({
      peerIp: '100.64.10.99',
      peerPort: 54321,
      listenerRouteClass: 'tailnet',
      options: { localInterfaceIps: localIps, socketPath: sockPath },
    });
    expect(selfPost.ok).toBe(false);

    // 4. --behind-serve (proxied listener) refuses tailnet WhoIs unconditionally with ZERO LocalAPI calls!
    const callsBeforeProxied = whoIsCalls;
    const proxiedRes = await verifyDirectTailnetWhoIs({
      peerIp: '100.64.10.20',
      peerPort: 54321,
      listenerRouteClass: 'proxied',
      options: { localInterfaceIps: localIps, socketPath: sockPath },
    });
    expect(proxiedRes.ok).toBe(false);
    expect(whoIsCalls).toBe(callsBeforeProxied);

    // 5. Full RelayV2Server integration: --behind-serve rejects require_route='tailnet' & never calls resolver!
    const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
    cleanups.push(() => store.close());
    // Invalid tag rejected at grant creation
    expect(() =>
      issueRelayV2Grant(store, {
        principal_id: 'alice-example',
        label: 'bad-tag',
        role: 'controller',
        require_route: 'tailnet',
        allowed_tailnet_tag: 'not-a-tag',
      }),
    ).toThrow();
    const tsGrant = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'ts-ctrl',
      role: 'controller',
      require_route: 'tailnet',
      allowed_tailnet_node_id: 'node_remote_alice',
      allowed_tailnet_tag: 'tag:dev-laptop',
    });

    let resolverCalledOnProxied = 0;
    const proxiedHandler = new RelayV2HttpHandler({
      store,
      hostname: '127.0.0.1',
      port: 0,
      behindServe: true,
      resolveTailnetIdentity: () => {
        resolverCalledOnProxied++;
        return { node_id: 'node_remote_alice', tags: ['tag:dev-laptop'], ip: '100.64.10.20' };
      },
    });
    const proxiedSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        const ip = srv.requestIP(req);
        return proxiedHandler.handle(req, ip?.address ?? null, ip?.port, srv);
      },
    });
    proxiedHandler.setPort(proxiedSrv.port ?? 0);
    cleanups.push(() => { proxiedHandler.shutdown(); proxiedSrv.stop(true); });
    const proxiedResp = await fetch(`http://127.0.0.1:${proxiedSrv.port}/relay/v2/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tsGrant.token}`,
        'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
        'tailscale-user-login': 'alice@example.com',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect([401, 403]).toContain(proxiedResp.status);
    expect(resolverCalledOnProxied).toBe(0);

    // Resolver factory smoke check with non-socket regular file -> fails closed
    const fakeSock = join(dir, 'not-a-socket');
    writeFileSync(fakeSock, 'nope', 'utf8');
    const badResolver = createTailnetWhoIsResolver({ socketPath: fakeSock, localInterfaceIps: localIps });
    expect(await badResolver('100.64.10.20', 54321)).toBeNull();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. Real Git Handoff Unit & Security Gates (over loopback git-http-backend)
// ═════════════════════════════════════════════════════════════════════════════

describe('Relay v2 PR 5: Real Git Handoff Preflight, Staging, Secret/Binary/Hook Gates', () => {
  test('patch_bundle & git_ref preserve merge commits + dirty staged/unstaged/untracked, keep Src untouched, and clean up remote ref', async () => {
    const dir = makeTmpDir('gbrain-rv2-git-');
    const fx = await setupGitHandoffFixture(dir);
    const dstHome = join(dir, 'dst-home');
    mkdirSync(dstHome, { recursive: true, mode: 0o700 });
    const dstEnv = { GBRAIN_HOME: dstHome };

    // Create a real merge commit on Src (ahead of origin/main)
    gitOk(fx.srcDir, ['checkout', '-b', 'feat-merge']);
    writeFileSync(join(fx.srcDir, 'branch-a.txt'), 'from branch a\n', 'utf8');
    gitOk(fx.srcDir, ['add', 'branch-a.txt']);
    gitOk(fx.srcDir, ['commit', '-m', 'Add branch-a']);
    gitOk(fx.srcDir, ['checkout', 'main']);
    writeFileSync(join(fx.srcDir, 'main-b.txt'), 'from main b\n', 'utf8');
    gitOk(fx.srcDir, ['add', 'main-b.txt']);
    gitOk(fx.srcDir, ['commit', '-m', 'Add main-b']);
    gitOk(fx.srcDir, ['merge', '--no-ff', 'feat-merge', '-m', 'Merge feat-merge into main']);

    // Add dirty staged + unstaged + untracked text edits
    writeFileSync(join(fx.srcDir, 'staged.txt'), 'staged content\n', 'utf8');
    gitOk(fx.srcDir, ['add', 'staged.txt']);
    writeFileSync(join(fx.srcDir, 'app.ts'), 'export const version = 2;\n', 'utf8');
    writeFileSync(join(fx.srcDir, 'untracked-note.txt'), 'hello untracked\n', 'utf8');

    const srcHeadBefore = gitOk(fx.srcDir, ['rev-parse', 'HEAD']).trim();
    const srcStatusBefore = gitOk(fx.srcDir, ['status', '--porcelain=v1']);
    const pinnedRemotes = { origin: fx.remoteUrl };

    // A) patch_bundle export + stage
    const prePatch = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_patch_1',
      handoffId: 'ho_patch_1',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'patch_bundle',
      pinnedPushRemotes: pinnedRemotes,
    });
    expect(prePatch.ok).toBe(true);
    if (!prePatch.ok) return;
    const finPatch = finalizeHandoffExportAfterQuiesce({
      repoRoot: fx.srcDir,
      sessionId: 'sess_patch_1',
      handoffId: 'ho_patch_1',
      fromEpoch: 1,
      toEpoch: 2,
      preflight: prePatch,
    });
    expect(finPatch.ok).toBe(true);
    if (!finPatch.ok) return;

    const stagedPatch = stageHandoffWorkspace({
      sessionId: 'sess_patch_1',
      handoffId: 'ho_patch_1',
      toEpoch: 2,
      manifestJson: finPatch.manifest_json,
      expectedManifestSha256: finPatch.manifest_sha256,
      dstRepoRoot: fx.dstDir,
      dstPinnedPushRemotes: pinnedRemotes,
      env: dstEnv,
    });
    expect(stagedPatch.ok).toBe(true);
    if (!stagedPatch.ok) return;
    expect(readFileSync(join(stagedPatch.worktreeDir, 'branch-a.txt'), 'utf8')).toBe('from branch a\n');
    expect(readFileSync(join(stagedPatch.worktreeDir, 'main-b.txt'), 'utf8')).toBe('from main b\n');
    expect(readFileSync(join(stagedPatch.worktreeDir, 'staged.txt'), 'utf8')).toBe('staged content\n');
    expect(readFileSync(join(stagedPatch.worktreeDir, 'app.ts'), 'utf8')).toBe('export const version = 2;\n');
    expect(readFileSync(join(stagedPatch.worktreeDir, 'untracked-note.txt'), 'utf8')).toBe('hello untracked\n');

    // B) git_ref non-mutating GIT_INDEX_FILE export + push + stage + exact-OID ref delete
    const preRef = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_ref_1',
      handoffId: 'ho_ref_1',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'git_ref',
      pinnedPushRemotes: pinnedRemotes,
    });
    expect(preRef.ok).toBe(true);
    if (!preRef.ok) return;
    const finRef = finalizeHandoffExportAfterQuiesce({
      repoRoot: fx.srcDir,
      sessionId: 'sess_ref_1',
      handoffId: 'ho_ref_1',
      fromEpoch: 1,
      toEpoch: 2,
      preflight: preRef,
    });
    expect(finRef.ok).toBe(true);
    if (!finRef.ok) return;
    expect(finRef.resolved_transport).toBe('git_ref');
    expect(finRef.remote_ref_name).toBe('refs/gbrain-handoff/sess_ref_1/2');
    expect(finRef.handoff_commit_oid).toBeTruthy();

    // Src HEAD and working tree/index were NEVER mutated by GIT_INDEX_FILE export!
    expect(gitOk(fx.srcDir, ['rev-parse', 'HEAD']).trim()).toBe(srcHeadBefore);
    expect(gitOk(fx.srcDir, ['status', '--porcelain=v1'])).toBe(srcStatusBefore);

    // Remote ref exists on bare origin
    expect(gitOk(fx.bareDir, ['for-each-ref', 'refs/gbrain-handoff/']).trim()).toContain('refs/gbrain-handoff/sess_ref_1/2');

    // Stage on Dst
    const stagedRef = stageHandoffWorkspace({
      sessionId: 'sess_ref_1',
      handoffId: 'ho_ref_1',
      toEpoch: 2,
      manifestJson: finRef.manifest_json,
      expectedManifestSha256: finRef.manifest_sha256,
      dstRepoRoot: fx.dstDir,
      dstPinnedPushRemotes: pinnedRemotes,
      env: dstEnv,
    });
    expect(stagedRef.ok).toBe(true);
    if (!stagedRef.ok) return;
    expect(readFileSync(join(stagedRef.worktreeDir, 'branch-a.txt'), 'utf8')).toBe('from branch a\n');
    expect(readFileSync(join(stagedRef.worktreeDir, 'staged.txt'), 'utf8')).toBe('staged content\n');
    expect(readFileSync(join(stagedRef.worktreeDir, 'app.ts'), 'utf8')).toBe('export const version = 2;\n');
    expect(readFileSync(join(stagedRef.worktreeDir, 'untracked-note.txt'), 'utf8')).toBe('hello untracked\n');

    // Owner-keyed abort ignores wrong handoff_id, cleans matching handoff_id!
    const wrongAbort = abortHandoffWorkspace({ sessionId: 'sess_ref_1', handoffId: 'ho_wrong', env: dstEnv });
    expect(wrongAbort.removed).toBe(false);
    expect(existsSync(stagedRef.worktreeDir)).toBe(true);
    const rightAbort = abortHandoffWorkspace({ sessionId: 'sess_ref_1', handoffId: 'ho_ref_1', env: dstEnv });
    expect(rightAbort.removed).toBe(true);
    expect(existsSync(stagedRef.worktreeDir)).toBe(false);

    // Exact-OID remote ref cleanup removes refs/gbrain-handoff/sess_ref_1/e2 cleanly!
    const del = deleteHandoffRemoteRef({
      repoRoot: fx.srcDir,
      pinnedRemoteUrl: fx.remoteUrl,
      remoteRefName: finRef.remote_ref_name!,
      expectedOid: finRef.handoff_commit_oid,
    });
    expect(del.deleted).toBe(true);
    expect(gitOk(fx.bareDir, ['for-each-ref', 'refs/gbrain-handoff/']).trim()).toBe('');
  });

  test('refuses dirty binaries, committed secrets BEFORE git push, staged-then-overwritten secrets, sensitive configs, and never executes git hooks', async () => {
    const dir = makeTmpDir('gbrain-rv2-gates-');
    const fx = await setupGitHandoffFixture(dir);
    const pinnedRemotes = { origin: fx.remoteUrl };

    // 1. Dirty binary rejected with handoff_binary_not_supported
    writeFileSync(join(fx.srcDir, 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    const binRes = preflightHandoffExport({
      repoRoot: fx.srcDir, sessionId: 'sess_bin', handoffId: 'ho_bin',
      fromEpoch: 1, toEpoch: 2, strategy: 'patch_bundle', pinnedPushRemotes: pinnedRemotes,
    });
    expect(binRes.ok).toBe(false);
    if (!binRes.ok) expect(binRes.error_code).toBe('handoff_binary_not_supported');
    rmSync(join(fx.srcDir, 'img.png'));

    // 2. Sensitive config file (.claude/settings.local.json) blocked by default; hook planted in .git/hooks NEVER runs!
    const hookMarker = join(dir, 'hook-ran.marker');
    const hooksDir = join(fx.dstDir, '.git', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'post-checkout'), `#!/bin/sh\ntouch "${hookMarker}"\n`, { mode: 0o755 });
    mkdirSync(join(fx.srcDir, '.claude'), { recursive: true });
    writeFileSync(join(fx.srcDir, '.claude', 'settings.local.json'), '{"permissions":{"allow":["Bash(*)"]}}\n', 'utf8');
    const sensBlocked = preflightHandoffExport({
      repoRoot: fx.srcDir, sessionId: 'sess_sens', handoffId: 'ho_sens',
      fromEpoch: 1, toEpoch: 2, strategy: 'patch_bundle', pinnedPushRemotes: pinnedRemotes,
    });
    expect(sensBlocked.ok).toBe(false);
    if (!sensBlocked.ok) expect(sensBlocked.error_code).toBe('handoff_sensitive_config_blocked');
    // Even with explicit allowSensitiveConfigFiles=true, hooks NEVER execute during staging!
    const sensOk = preflightHandoffExport({
      repoRoot: fx.srcDir, sessionId: 'sess_sens', handoffId: 'ho_sens',
      fromEpoch: 1, toEpoch: 2, strategy: 'patch_bundle', allowSensitiveConfigFiles: true, pinnedPushRemotes: pinnedRemotes,
    });
    expect(sensOk.ok).toBe(true);
    if (sensOk.ok) {
      const finSens = finalizeHandoffExportAfterQuiesce({
        repoRoot: fx.srcDir, sessionId: 'sess_sens', handoffId: 'ho_sens',
        fromEpoch: 1, toEpoch: 2, preflight: sensOk,
      });
      expect(finSens.ok).toBe(true);
      if (finSens.ok) {
        // Dst WITHOUT allowSensitiveConfigFiles MUST STILL REFUSE (policy comes from Core, never manifest!)
        const dstBlocked = stageHandoffWorkspace({
          sessionId: 'sess_sens', handoffId: 'ho_sens', toEpoch: 2,
          manifestJson: finSens.manifest_json, expectedManifestSha256: finSens.manifest_sha256,
          dstRepoRoot: fx.dstDir, dstPinnedPushRemotes: pinnedRemotes, allowSensitiveConfigFiles: false,
          env: { GBRAIN_HOME: join(dir, 'dst-h1') },
        });
        expect(dstBlocked.ok).toBe(false);
        if (!dstBlocked.ok) expect(dstBlocked.error_code).toBe('handoff_sensitive_config_blocked');

        // Dst WITH allowSensitiveConfigFiles stages cleanly and hook NEVER fires!
        const dstOk = stageHandoffWorkspace({
          sessionId: 'sess_sens', handoffId: 'ho_sens', toEpoch: 2,
          manifestJson: finSens.manifest_json, expectedManifestSha256: finSens.manifest_sha256,
          dstRepoRoot: fx.dstDir, dstPinnedPushRemotes: pinnedRemotes, allowSensitiveConfigFiles: true,
          env: { GBRAIN_HOME: join(dir, 'dst-h2') },
        });
        expect(dstOk.ok).toBe(true);
        expect(existsSync(hookMarker)).toBe(false);
      }
    }
    rmSync(join(fx.srcDir, '.claude'), { recursive: true, force: true });

    // 3. Staged-then-overwritten-on-disk secret is caught in .git/index!
    const fakeSecret = 'gbrain_rs_' + 'a'.repeat(40);
    writeFileSync(join(fx.srcDir, 'notes.txt'), `token=${fakeSecret}\n`, 'utf8');
    gitOk(fx.srcDir, ['add', 'notes.txt']);
    writeFileSync(join(fx.srcDir, 'notes.txt'), 'harmless on disk\n', 'utf8');
    const stagedSecret = preflightHandoffExport({
      repoRoot: fx.srcDir, sessionId: 'sess_stsec', handoffId: 'ho_stsec',
      fromEpoch: 1, toEpoch: 2, strategy: 'patch_bundle', pinnedPushRemotes: pinnedRemotes,
    });
    expect(stagedSecret.ok).toBe(false);
    if (!stagedSecret.ok) expect(stagedSecret.error_code).toBe('relay_secret_blocked');
    gitOk(fx.srcDir, ['reset', 'HEAD', 'notes.txt']);
    rmSync(join(fx.srcDir, 'notes.txt'));

    // 4. Committed secret blob in unpushed commit refused BEFORE git push (zero refs pushed!)
    writeFileSync(join(fx.srcDir, 'leaked.ts'), `export const k = "${fakeSecret}";\n`, 'utf8');
    gitOk(fx.srcDir, ['add', 'leaked.ts']);
    gitOk(fx.srcDir, ['commit', '-m', 'Unpushed commit with secret']);
    const blobRefused = preflightHandoffExport({
      repoRoot: fx.srcDir, sessionId: 'sess_blob', handoffId: 'ho_blob',
      fromEpoch: 1, toEpoch: 2, strategy: 'git_ref', pinnedPushRemotes: pinnedRemotes,
    });
    expect(blobRefused.ok).toBe(false);
    if (!blobRefused.ok) expect(blobRefused.error_code).toBe('relay_secret_blocked');
    expect(gitOk(fx.bareDir, ['for-each-ref', 'refs/gbrain-handoff/']).trim()).toBe('');

    // 5. Committed secret glob (.env.local) in unpushed commit refused BEFORE git push
    gitOk(fx.srcDir, ['reset', '--hard', 'HEAD~1']);
    writeFileSync(join(fx.srcDir, '.env.local'), 'FOO=bar\n', 'utf8');
    gitOk(fx.srcDir, ['add', '-f', '.env.local']);
    gitOk(fx.srcDir, ['commit', '-m', 'Commit dotenv']);
    const globRefused = preflightHandoffExport({
      repoRoot: fx.srcDir, sessionId: 'sess_glob', handoffId: 'ho_glob',
      fromEpoch: 1, toEpoch: 2, strategy: 'git_ref', pinnedPushRemotes: pinnedRemotes,
    });
    expect(globRefused.ok).toBe(false);
    if (!globRefused.ok) expect(globRefused.error_code).toBe('secret_file_in_unpushed_commits');
    expect(gitOk(fx.bareDir, ['for-each-ref', 'refs/gbrain-handoff/']).trim()).toBe('');

    // 6. Missing upstream / remote base fails preflight cleanly
    const orphanRepo = join(dir, 'orphan-repo');
    mkdirSync(orphanRepo, { recursive: true });
    gitOk(orphanRepo, ['init', '-b', 'main']);
    writeFileSync(join(orphanRepo, 'a.txt'), 'hi\n', 'utf8');
    gitOk(orphanRepo, ['add', 'a.txt']);
    gitOk(orphanRepo, ['commit', '-m', 'init']);
    const noBase = preflightHandoffExport({
      repoRoot: orphanRepo, sessionId: 'sess_nobase', handoffId: 'ho_nobase',
      fromEpoch: 1, toEpoch: 2, strategy: 'patch_bundle',
    });
    expect(noBase.ok).toBe(false);
    if (!noBase.ok) expect(noBase.error_code).toBe('handoff_missing_upstream');

    // 7. Hardened git explicitly keeps protocol.file.allow=never
    const fileCloneAttempt = runHardenedGit(dir, ['clone', 'file://' + fx.bareDir, join(dir, 'should-fail')]);
    expect(fileCloneAttempt.ok).toBe(false);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. Two-Worker Subprocess E2E Acceptance (Real Workers + Real Git + Real ACP)
// ═════════════════════════════════════════════════════════════════════════════

describe('Relay v2 PR 5: Two-Worker Subprocess E2E Handoff & Fault-Injection Acceptance', () => {
  test('E2E planned live handoff (git_ref), missing-upstream preflight before quiesce, stage rollback + lazy resume, lost activate ACK -> failed_uncertain, and lid-closed allow_unverified_fork', async () => {
    const dir = makeTmpDir('gbrain-rv2-e2e-');
    const fx = await setupGitHandoffFixture(dir);
    const fakeAcp = writeHandoffFakeAcpScript(dir);
    const srcHome = join(dir, 'home-src');
    const dstHome = join(dir, 'home-dst');
    mkdirSync(srcHome, { recursive: true, mode: 0o700 });
    mkdirSync(dstHome, { recursive: true, mode: 0o700 });

    // Also create an orphan repo with NO remote on Src for the pre-quiesce failure test
    const noUpstreamRepo = join(dir, 'orphan-src');
    mkdirSync(noUpstreamRepo, { recursive: true });
    gitOk(noUpstreamRepo, ['init', '-b', 'main']);
    writeFileSync(join(noUpstreamRepo, 'x.txt'), 'hello\n', 'utf8');
    gitOk(noUpstreamRepo, ['add', 'x.txt']);
    gitOk(noUpstreamRepo, ['commit', '-m', 'init']);

    const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
    cleanups.push(() => store.close());

    // Start webhook receiver to prove handoff.completed is delivered end-to-end!
    const whHits: Array<{ body: string; headers: Record<string, string> }> = [];
    const whSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        whHits.push({
          body: await req.text(),
          headers: {
            'webhook-id': req.headers.get('webhook-id') ?? '',
            'webhook-timestamp': req.headers.get('webhook-timestamp') ?? '',
            'webhook-signature': req.headers.get('webhook-signature') ?? '',
          },
        });
        return new Response('ok', { status: 200 });
      },
    });
    cleanups.push(() => whSrv.stop(true));

    const testNetPolicy = {
      allowedPrivateCidrs: ['127.0.0.0/8'],
      allowInsecureHttpForAllowedCidrs: true,
      blockLocalInterfaceIps: false,
    };

    const server = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      enableSweeper: false,
      enableWebhooks: false,
    });
    cleanups.push(() => server.stop());

    const ctrl = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'ctrl-e2e',
      role: 'controller',
      require_route: 'loopback',
    });
    const wSrcGrant = issueRelayV2Grant(store, {
      principal_id: 'worker-src',
      label: 'worker-src-grant',
      role: 'worker',
      require_route: 'loopback',
      bound_target_id: 'worker-src',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
    });
    const wDstGrant = issueRelayV2Grant(store, {
      principal_id: 'worker-dst',
      label: 'worker-dst-grant',
      role: 'worker',
      require_route: 'loopback',
      bound_target_id: 'worker-dst',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'standard',
    });

    const wh = createRelayV2Webhook(store, {
      grant_id: ctrl.grant.grant_id,
      url: `http://127.0.0.1:${whSrv.port}/events`,
      event_kinds: ['handoff.completed'],
      netGuardPolicy: testNetPolicy,
    });

    const coreBaseUrl = `http://127.0.0.1:${server.port}`;
    const rpcSrc = new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: coreBaseUrl, bearerToken: wSrcGrant.token! });
    const rpcDst = new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: coreBaseUrl, bearerToken: wDstGrant.token! });

    // Fault-injection wrapper on rpcDst.ack so Scenario D can deterministically drop ONE handoff_activate ACK!
    let dropNextActivateAck = false;
    let droppedActivateAckPayload: Record<string, unknown> | null = null;
    const origDstAck = rpcDst.ack.bind(rpcDst);
    rpcDst.ack = async (payload: Record<string, unknown>) => {
      if (dropNextActivateAck && typeof payload.activation_receipt_id === 'string') {
        dropNextActivateAck = false;
        droppedActivateAckPayload = { ...payload };
        throw new Error('simulated_dropped_activate_ack');
      }
      return origDstAck(payload);
    };

    const pinnedRemotes = { origin: fx.remoteUrl };
    const srcRepos: Record<string, WorkerRepoEntry> = {
      'demo-app': { handle: 'demo-app', root: fx.srcDir, pinned_push_remotes: pinnedRemotes, added_at: new Date().toISOString() },
      'orphan-app': { handle: 'orphan-app', root: realpathSync(noUpstreamRepo), added_at: new Date().toISOString() },
      'src-only-app': { handle: 'src-only-app', root: fx.srcDir, pinned_push_remotes: pinnedRemotes, added_at: new Date().toISOString() },
    };
    const dstRepos: Record<string, WorkerRepoEntry> = {
      'demo-app': { handle: 'demo-app', root: fx.dstDir, pinned_push_remotes: pinnedRemotes, added_at: new Date().toISOString() },
    };

    const workerLogs: string[] = [];
    const workerSrc = new RelayV2WorkerDaemon({
      onLog: (m) => workerLogs.push('SRC ' + m),
      targetId: 'worker-src',
      label: 'Laptop Source Worker',
      kind: 'local_host',
      isolationLevel: 'same_uid_advisory',
      trustTier: 'owner_only',
      rpc: rpcSrc,
      repos: srcRepos,
      env: { ...process.env, GBRAIN_HOME: srcHome, GBRAIN_RELAY_V2_CODEX_BIN: fakeAcp },
      allowLoopbackHttpGitRemote: true,
      heartbeatIntervalMs: 400,
      selfFenceMs: 10_000,
      pullWaitMs: 300,
    });
    const workerDst = new RelayV2WorkerDaemon({
      onLog: (m) => workerLogs.push('DST ' + m),
      targetId: 'worker-dst',
      label: 'Remote Sandbox Worker',
      kind: 'remote_sandbox',
      isolationLevel: 'same_uid_advisory',
      trustTier: 'standard',
      rpc: rpcDst,
      repos: dstRepos,
      env: { ...process.env, GBRAIN_HOME: dstHome, GBRAIN_RELAY_V2_CODEX_BIN: fakeAcp },
      allowLoopbackHttpGitRemote: true,
      heartbeatIntervalMs: 400,
      selfFenceMs: 10_000,
      pullWaitMs: 300,
    });

    await workerSrc.start();
    cleanups.push(() => workerSrc.stop());
    await workerDst.start();
    cleanups.push(() => workerDst.stop());

    // ── SCENARIO A: Planned Live Handoff (git_ref) across two real workers ──
    const startA = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_start',
      args: {
        target_id: 'worker-src',
        harness: 'codex',
        driver_id: 'acp-stdio:codex',
        workspace: { repo_handle: 'demo-app' },
        prompt: 'hello on src HANDOFF_MEMORY_FACT:alpha-42',
        idempotency_key: 'e2e_a_start',
      },
      pubsub: server.pubsub,
    });
    expect(startA.ok).toBe(true);
    const sidA = String(startA.data!.session_id);
    await waitFor(() => store.getSession(sidA)?.status === 'idle');
    const srcPidBefore = workerSrc.getActiveSessionPid(sidA);
    expect(srcPidBefore).not.toBeNull();

    // Dirty edits on Src (staged + unstaged + untracked)
    writeFileSync(join(fx.srcDir, 'staged-e2e.txt'), 'staged-e2e-value\n', 'utf8');
    gitOk(fx.srcDir, ['add', 'staged-e2e.txt']);
    writeFileSync(join(fx.srcDir, 'app.ts'), 'export const version = 42;\n', 'utf8');
    writeFileSync(join(fx.srcDir, 'untracked-e2e.txt'), 'untracked-e2e-value\n', 'utf8');

    // Mint an Epoch-1 bound observer grant -> MUST be revoked on atomic lease flip 1->2!
    const boundObs = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'obs-e1',
      role: 'observer',
      bound_session_id: sidA,
      scopes: ['session:read'],
      require_route: 'loopback',
    });

    const hoA = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_handoff',
      args: {
        session_id: sidA,
        destination_target_id: 'worker-dst',
        strategy: 'git_ref',
        expected_epoch: 1,
        idempotency_key: 'e2e_a_ho',
      },
      pubsub: server.pubsub,
    });
    expect(hoA.ok).toBe(true);

    // Wait for full 2-phase completion (Src export -> Fence C Dst stage -> atomic flip 1->2 -> Dst activate!)
    await waitFor(() => {
      const s = store.getSession(sidA);
      const h = store.prepareStatement('SELECT phase, error_code, from_target_id, to_target_id FROM relay_v2_handoffs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(sidA) as Record<string, unknown> | null;
      return s?.lease_epoch === 2 && s.lease_owner_target_id === 'worker-dst' && s.status === 'idle' && h?.phase === 'completed';
    }, 8_000).catch((err) => {
      const s = store.getSession(sidA);
      const hs = store.prepareStatement('SELECT handoff_id, phase, error_code, from_epoch, to_epoch FROM relay_v2_handoffs WHERE session_id = ?').all(sidA);
      const cmds = store.prepareStatement('SELECT command_id, target_id, kind, status, error_code, result_json FROM relay_v2_commands WHERE session_id = ? ORDER BY created_at ASC').all(sidA);
      throw new Error(`Scenario A stall: ${String(err)}\nsession=${JSON.stringify(s)}\nhandoffs=${JSON.stringify(hs)}\ncmds=${JSON.stringify(cmds)}\nlogs=${workerLogs.join('\n')}`);
    });

    // Verify Src child exited, Epoch-1 bound observer grant was revoked, and remote ref was cleaned up!
    expect(workerSrc.getActiveSessionPid(sidA)).toBeNull();
    expect(store.getGrantById(boundObs.grant.grant_id)?.revoked_at).not.toBeNull();
    await waitFor(() => gitOk(fx.bareDir, ['for-each-ref', 'refs/gbrain-handoff/']).trim() === '', 10_000);

    // Verify destination worktree exists at <dstHome>/relay-worktrees/<sidA>/ with activated owner marker!
    const { worktreeDir: dstWtA } = resolveHandoffWorktreeDir(sidA, { GBRAIN_HOME: dstHome });
    expect(readWorktreeOwnerMarker(sidA, { GBRAIN_HOME: dstHome })?.state).toBe('activated');
    expect(readFileSync(join(dstWtA, 'app.ts'), 'utf8')).toBe('export const version = 42;\n');
    expect(readFileSync(join(dstWtA, 'staged-e2e.txt'), 'utf8')).toBe('staged-e2e-value\n');
    expect(readFileSync(join(dstWtA, 'untracked-e2e.txt'), 'utf8')).toBe('untracked-e2e-value\n');

    // First steer on worker-dst MUST deliver sanitized prior conversation history (Capy #2) alongside the new prompt!
    const steerCtx = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_steer',
      args: { session_id: sidA, text: 'CONTINUE_AFTER_HANDOFF', mode: 'auto', idempotency_key: 'e2e_a_steer_ctx' },
      pubsub: server.pubsub,
    });
    expect(steerCtx.ok).toBe(true);
    await waitFor(() => {
      const evs = store.readSessionEvents(sidA, { afterSeq: 0, limit: 300 }).events;
      return evs.some(
        (e) =>
          e.kind === 'message.delta' &&
          (e.payload_json ?? '').includes('HANDOFF_MEMORY_FACT:alpha-42') &&
          (e.payload_json ?? '').includes('CONTINUE_AFTER_HANDOFF') &&
          (e.payload_json ?? '').includes('CWD_BASE:' + sidA),
      );
    });
    await waitFor(() => store.getSession(sidA)?.status === 'idle');

    // Second steer on worker-dst reads the handed-off file from dstWtA (and does NOT re-inject handoff context).
    const steerDst = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_steer',
      args: { session_id: sidA, text: 'READ_FILE:untracked-e2e.txt', mode: 'auto', idempotency_key: 'e2e_a_steer_dst' },
      pubsub: server.pubsub,
    });
    expect(steerDst.ok).toBe(true);
    await waitFor(() => {
      const evs = store.readSessionEvents(sidA, { afterSeq: 0, limit: 300 }).events;
      return evs.some((e) => (e.payload_json ?? '').includes('untracked-e2e-value') && (e.payload_json ?? '').includes('CWD_BASE:' + sidA));
    });

    // Deliver Standard Webhook for handoff.completed and verify HMAC signature!
    const whOut = await deliverDueWebhooksOnce(store, { netGuardPolicy: testNetPolicy });
    expect(whOut.delivered).toBeGreaterThanOrEqual(1);
    const hoHit = whHits.find((h) => h.body.includes('handoff.completed') && h.body.includes(sidA));
    expect(hoHit).toBeDefined();
    expect(verifyStandardWebhook({ secret: wh.secret, webhookId: hoHit!.headers['webhook-id'], webhookTimestamp: hoHit!.headers['webhook-timestamp'], webhookSignature: hoHit!.headers['webhook-signature'], rawBody: hoHit!.body }).ok).toBe(true);

    // Clean up dirty Src files for next scenarios
    gitOk(fx.srcDir, ['reset', '--hard', 'HEAD']);
    rmSync(join(fx.srcDir, 'untracked-e2e.txt'), { force: true });

    // ── SCENARIO B: Missing-upstream preflight fails BEFORE quiescing running Src! ──
    const startB = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_start',
      args: {
        target_id: 'worker-src',
        harness: 'codex',
        driver_id: 'acp-stdio:codex',
        workspace: { repo_handle: 'orphan-app' },
        prompt: 'SLOW_HOLD',
        idempotency_key: 'e2e_b_start',
      },
      pubsub: server.pubsub,
    });
    expect(startB.ok).toBe(true);
    const sidB = String(startB.data!.session_id);
    await waitFor(() => store.getSession(sidB)?.status === 'running' && workerSrc.getActiveSessionPid(sidB) !== null);
    const pidB = workerSrc.getActiveSessionPid(sidB);
    expect(pidB).not.toBeNull();

    const hoB = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_handoff',
      args: {
        session_id: sidB,
        destination_target_id: 'worker-dst',
        strategy: 'patch_bundle',
        force_interrupt: true,
        expected_epoch: 1,
        idempotency_key: 'e2e_b_ho',
      },
      pubsub: server.pubsub,
    });
    expect(hoB.ok).toBe(true);
    await waitFor(() => {
      const h = store.prepareStatement('SELECT phase, error_code FROM relay_v2_handoffs WHERE session_id = ?').get(sidB) as { phase: string; error_code: string } | null;
      return h?.phase === 'rolled_back' && h.error_code === 'handoff_missing_upstream';
    });
    // Src child was NEVER quiesced or killed — exact same PID still alive!
    expect(workerSrc.getActiveSessionPid(sidB)).toBe(pidB);
    expect(store.getSession(sidB)?.workspace_meta.quiesced_after_rollback).toBeUndefined();

    // Stop Scenario B cleanly
    await executeRelayV2Tool({
      store, grant: ctrl.grant, toolName: 'session_stop',
      args: { session_id: sidB, idempotency_key: 'e2e_b_stop' }, pubsub: server.pubsub,
    });
    await waitFor(() => store.getSession(sidB)?.status === 'cancelled');

    // ── SCENARIO C: Stage rollback -> idle + handoff_abort + lazy resume on Src ──
    const startC = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_start',
      args: {
        target_id: 'worker-src',
        harness: 'codex',
        driver_id: 'acp-stdio:codex',
        workspace: { repo_handle: 'src-only-app' }, // exists on Src, missing on Dst -> Dst fails handoff_stage!
        prompt: 'hello before stage rollback',
        idempotency_key: 'e2e_c_start',
      },
      pubsub: server.pubsub,
    });
    expect(startC.ok).toBe(true);
    const sidC = String(startC.data!.session_id);
    await waitFor(() => store.getSession(sidC)?.status === 'idle');

    const hoC = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_handoff',
      args: {
        session_id: sidC,
        destination_target_id: 'worker-dst',
        strategy: 'patch_bundle',
        expected_epoch: 1,
        idempotency_key: 'e2e_c_ho',
      },
      pubsub: server.pubsub,
    });
    expect(hoC.ok).toBe(true);

    // Wait for Src quiesce -> Dst stage failure -> rollback to idle with quiesced_after_rollback + handoff_abort applied!
    await waitFor(() => {
      const s = store.getSession(sidC);
      const h = store.prepareStatement('SELECT phase FROM relay_v2_handoffs WHERE session_id = ?').get(sidC) as { phase: string } | null;
      const ab = store.prepareStatement("SELECT status FROM relay_v2_commands WHERE session_id = ? AND kind = 'handoff_abort'").get(sidC) as { status: string } | null;
      return s?.status === 'idle' && s.workspace_meta.quiesced_after_rollback === true && h?.phase === 'rolled_back' && ab?.status === 'applied';
    }, 15_000);
    expect(workerSrc.getActiveSessionPid(sidC)).toBeNull(); // quiesced on Src!

    // Next session_steer lazily dispatches 'resume' on Src and completes the turn!
    const steerAfterRb = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_steer',
      args: { session_id: sidC, text: 'AFTER_ROLLBACK_RESUME', mode: 'auto', idempotency_key: 'e2e_c_resume' },
      pubsub: server.pubsub,
    });
    expect(steerAfterRb.ok).toBe(true);
    await waitFor(() =>
      store.readSessionEvents(sidC, { afterSeq: 0, limit: 200 }).events.some((e) => (e.payload_json ?? '').includes('AFTER_ROLLBACK_RESUME')),
    );
    expect(store.getSession(sidC)?.workspace_meta.quiesced_after_rollback).toBeUndefined();

    // ── SCENARIO D: Lost handoff_activate ACK -> failed_uncertain -> closed ONLY by receipt/reconcile, NEVER plain heartbeat! ──
    const startD = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_start',
      args: {
        target_id: 'worker-src',
        harness: 'codex',
        driver_id: 'acp-stdio:codex',
        workspace: { repo_handle: 'demo-app' },
        prompt: 'hello before lost activate ack',
        idempotency_key: 'e2e_d_start',
      },
      pubsub: server.pubsub,
    });
    expect(startD.ok).toBe(true);
    const sidD = String(startD.data!.session_id);
    await waitFor(() => store.getSession(sidD)?.status === 'idle');

    dropNextActivateAck = true;
    const hoD = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_handoff',
      args: {
        session_id: sidD,
        destination_target_id: 'worker-dst',
        strategy: 'patch_bundle',
        expected_epoch: 1,
        idempotency_key: 'e2e_d_ho',
      },
      pubsub: server.pubsub,
    });
    expect(hoD.ok).toBe(true);

    // Wait until Dst started the child and our wrapper intercepted/dropped the activate ACK!
    await waitFor(() => droppedActivateAckPayload !== null && workerDst.getActiveSessionPid(sidD) !== null, 15_000);

    // Force activate_deadline_at into the past and sweep -> failed_uncertain + reconciling owned by worker-dst!
    const pastIso = new Date(Date.now() - 5_000).toISOString();
    store.prepareStatement("UPDATE relay_v2_handoffs SET activate_deadline_at = ? WHERE session_id = ? AND phase = 'activating'").run(pastIso, sidD);
    // Pause workerDst pull briefly by checking immediate post-sweep state BEFORE reconcile closes it:
    // Actually let's check via plain heartbeat BEFORE sweeper enqueues reconcile by expiring deadline & manually verifying:
    store.prepareStatement("UPDATE relay_v2_handoffs SET phase = 'failed_uncertain', error_code = 'activate_deadline_exceeded' WHERE session_id = ?").run(sidD);
    store.prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling' WHERE session_id = ?").run(sidD);

    // Plain heartbeat MUST NOT close failed_uncertain or reconciling!
    await workerDst.sendHeartbeatOnce();
    expect(store.getSession(sidD)?.status).toBe('reconciling');
    expect(
      (store.prepareStatement('SELECT phase FROM relay_v2_handoffs WHERE session_id = ?').get(sidD) as { phase: string }).phase,
    ).toBe('failed_uncertain');

    // force_resume_from_reconcile MUST BE REFUSED while failed_uncertain is open!
    const badForceResume = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_steer',
      args: { session_id: sidD, text: 'bypass?', force_resume_from_reconcile: true, idempotency_key: 'e2e_d_bad_fr' },
      pubsub: server.pubsub,
    });
    expect(badForceResume.ok).toBe(false);

    // Command-bound late activation receipt ACK closes failed_uncertain -> completed!
    const lateAck = await origDstAck(droppedActivateAckPayload!);
    expect(lateAck.ok).toBe(true);
    expect(store.getSession(sidD)?.status).toBe('idle');
    expect(
      (store.prepareStatement('SELECT phase FROM relay_v2_handoffs WHERE session_id = ?').get(sidD) as { phase: string }).phase,
    ).toBe('completed');

    // ── SCENARIO E: Real source-offline lid-closed allow_unverified_fork: true E2E! ──
    const startE = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_start',
      args: {
        target_id: 'worker-src',
        harness: 'codex',
        driver_id: 'acp-stdio:codex',
        workspace: { repo_handle: 'demo-app' },
        prompt: 'LID_CLOSED_TRANSCRIPT_MARKER_777',
        idempotency_key: 'e2e_e_start',
      },
      pubsub: server.pubsub,
    });
    expect(startE.ok).toBe(true);
    const sidE = String(startE.data!.session_id);
    await waitFor(() =>
      store.readSessionEvents(sidE, { afterSeq: 0, limit: 50 }).events.some((e) => (e.payload_json ?? '').includes('LID_CLOSED_TRANSCRIPT_MARKER_777')),
    );

    // Simulate lid-closed offline Src: expire Src's target heartbeat and session lease, then run sweeper -> reconciling!
    const expiredIso = new Date(Date.now() - 120_000).toISOString();
    store.prepareStatement('UPDATE relay_v2_targets SET last_seen_at = ? WHERE target_id = ?').run(expiredIso, 'worker-src');
    store.prepareStatement('UPDATE relay_v2_sessions SET lease_expires_at = ? WHERE session_id = ?').run(expiredIso, sidE);
    const sweepRes = sweepRelayV2Once(store);
    expect(sweepRes.reconciled_lease_sessions).toContain(sidE);
    expect(store.getSession(sidE)?.status).toBe('reconciling');

    // Refuses handoff without allow_unverified_fork: true
    const noFork = await executeRelayV2Tool({
      store, grant: ctrl.grant, toolName: 'session_handoff',
      args: { session_id: sidE, destination_target_id: 'worker-dst', strategy: 'patch_bundle', expected_epoch: 1, idempotency_key: 'e2e_e_nofork' },
      pubsub: server.pubsub,
    });
    expect(noFork.ok).toBe(false);

    // allow_unverified_fork: true + transcript_only creates linked fork on worker-dst and fences old Src!
    const forkRes = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_handoff',
      args: {
        session_id: sidE,
        destination_target_id: 'worker-dst',
        strategy: 'transcript_only',
        allow_unverified_fork: true,
        expected_epoch: 1,
        idempotency_key: 'e2e_e_fork',
      },
      pubsub: server.pubsub,
    });
    expect(forkRes.ok).toBe(true);
    expect(forkRes.data!.kind).toBe('unverified_fork');
    const forkedInfo = forkRes.data!.forked_session as { session_id: string; forked_from_session_id: string; source_quiescence: string };
    expect(forkedInfo.forked_from_session_id).toBe(sidE);
    expect(forkedInfo.source_quiescence).toBe('unverified_timeout');
    expect(store.getSession(sidE)?.status).toBe('cancelled');
    expect(store.getSession(sidE)?.stop_reason).toBe('forked_while_source_unverified');

    // Forked session starts live on worker-dst with the sanitized source transcript!
    await waitFor(() =>
      store.readSessionEvents(forkedInfo.session_id, { afterSeq: 0, limit: 100 }).events.some((e) => (e.payload_json ?? '').includes('LID_CLOSED_TRANSCRIPT_MARKER_777')),
      15_000,
    );

    // Old worker-src gets fenced/stopped when it wakes up!
    await workerSrc.sendHeartbeatOnce();
    await waitFor(() => workerSrc.getActiveSessionPid(sidE) === null, 10_000);
  }, 45_000);
});

describe('Relay v2 PR 5: Cross-Family Security Hardening Regressions', () => {
  test('blocks trailing-dot FQDNs, IPv6 AWS IMDS & embedded metadata under allow-cidr, canonicalizes local IPs, and aborts before socket.write', async () => {
    for (const u of [
      'https://localhost./hook',
      'https://metadata.google.internal./hook',
      'https://svc.local./hook',
      'https://127.0.0.1./hook',
      'https://169.254.169.254./hook',
      'https://0177.0.0.1./hook',
      'https://0x7f000001./hook',
      'https://2130706433./hook',
      'https://example.com../hook',
    ]) {
      expect(() => validateOutboundUrl(u)).toThrow(NetGuardV2Error);
    }

    // AWS IPv6 IMDS and NAT64/6to4/IPv4-compatible embedded metadata stay DENIED even when --webhook-allow-cidr covers the prefix
    expect(classifyOutboundIp('fd00:ec2::254', { allowedPrivateCidrs: ['fd00::/8', 'fc00::/7'] }).allowed).toBe(false);
    expect(classifyOutboundIp('64:ff9b::169.254.169.254', { allowedPrivateCidrs: ['64:ff9b::/96'] }).allowed).toBe(false);
    expect(classifyOutboundIp('2002:a9fe:a9fe::1', { allowedPrivateCidrs: ['2002::/16'] }).allowed).toBe(false);
    expect(classifyOutboundIp('::169.254.169.254', { allowedPrivateCidrs: ['::/96'] }).allowed).toBe(false);

    // Non-canonical caller-supplied localInterfaceIps still blocks canonical IPv6
    const localIpVerdict = classifyOutboundIp('2001:db8::1', {
      localInterfaceIps: new Set(['2001:0db8:0000:0000:0000:0000:0000:0001']),
    });
    expect(localIpVerdict.allowed).toBe(false);
    if (!localIpVerdict.allowed) expect(localIpVerdict.reason).toBe('local_interface_ip');

    // beforeWrite aborts synchronously after TCP connect and writes ZERO HTTP bytes to the peer
    let bytesReceived = 0;
    const rawSrv = createNetServer((sock) => {
      sock.on('data', (chunk) => { bytesReceived += Buffer.byteLength(chunk); });
    });
    await new Promise<void>((resolve) => rawSrv.listen(0, '127.0.0.1', () => resolve()));
    const addr = rawSrv.address() as { port: number };
    cleanups.push(() => new Promise<void>((resolve) => rawSrv.close(() => resolve())));

    let beforeWriteErr: unknown = null;
    try {
      await pinnedOutboundRequest({
        url: `http://127.0.0.1:${addr.port}/hook`,
        method: 'POST',
        body: JSON.stringify({ secret: 'must-never-hit-wire' }),
        policy: { allowedPrivateCidrs: ['127.0.0.1/32'], allowInsecureHttpForAllowedCidrs: true },
        beforeWrite: () => ({ ok: false, reason: 'grant_revoked_during_handshake' }),
      });
    } catch (err) {
      beforeWriteErr = err;
    }
    expect(beforeWriteErr).toBeInstanceOf(NetGuardV2Error);
    expect((beforeWriteErr as NetGuardV2Error).code).toBe('pre_write_aborted');
    await new Promise((r) => setTimeout(r, 50));
    expect(bytesReceived).toBe(0);
  });

  test('redacts webhook create query credentials, trips & resets circuit breaker, and keeps quiesced_after_rollback idle sessions alive past 30s sweeper', async () => {
    const dir = makeTmpDir('gbrain-rv2-wh-cb-');
    const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
    cleanups.push(() => store.close());
    const ctrl = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'controller' });

    const testPolicy = { allowedPrivateCidrs: ['127.0.0.1/32'], allowInsecureHttpForAllowedCidrs: true };
    const failSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response('boom', { status: 500 });
      },
    });
    cleanups.push(() => failSrv.stop(true));

    // Both query credentials AND path tokens are redacted from createRelayV2Webhook & listRelayV2Webhooks return objects
    const created = createRelayV2Webhook(store, {
      grant_id: ctrl.grant.grant_id,
      url: `http://127.0.0.1:${failSrv.port}/hooks/secret_path_tok_999?token=super_secret_query_val`,
      event_kinds: ['handoff.completed'],
      netGuardPolicy: testPolicy,
    });
    expect(created.webhook.url).not.toContain('super_secret_query_val');
    expect(created.webhook.url).not.toContain('secret_path_tok_999');
    expect(created.webhook.url).toContain('/[redacted]');

    const wGrant = issueRelayV2Grant(store, {
      principal_id: 'worker-cb',
      role: 'worker',
      bound_target_id: 'w-cb',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
    });
    // Enqueue a session + webhook delivery and trip circuit breaker at threshold=1
    store.upsertTarget({
      target_id: 'w-cb',
      grant_id: wGrant.grant.grant_id,
      worker_incarnation_id: 'winc_cb',
      label: 'CB',
      kind: 'local_host',
      isolation_level: 'same_uid_advisory',
      trust_tier: 'owner_only',
      transport: 'worker_pull',
      can_enforce_approvals: false,
      allowed_workspace_roots: [],
      drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex', available: true }],
      harnesses: ['codex'],
      meta: {},
    });
    const createdSess = store.createSession({
      owner_principal_id: 'alice-example',
      grant_id: ctrl.grant.grant_id,
      lease_owner_target_id: 'w-cb',
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      harness_id: 'codex',
      driver_id: 'acp-stdio:codex',
      title: 'cb-sess',
      approval_policy: 'harness_default',
      idempotency_key: 'cb_s1',
      request_hash: 'cb_h1',
      workspace_handle: 'cb-ws',
      workspace_meta: { quiesced_after_rollback: true },
    });
    const sid = createdSess.session.session_id;
    store.updateSessionStatus(sid, 'idle');
    store.prepareStatement('UPDATE relay_v2_sessions SET lease_expires_at = ? WHERE session_id = ?').run(
      new Date(Date.now() - 120_000).toISOString(),
      sid,
    );
    // quiesced_after_rollback idle session MUST survive sweeper past 30s lease TTL!
    const sw = sweepRelayV2Once(store);
    expect(sw.reconciled_lease_sessions).not.toContain(sid);
    expect(store.getSession(sid)?.status).toBe('idle');

    // Tainted session MUST refuse allow_sensitive_config_files: true with taint_policy_violation
    store.prepareStatement('UPDATE relay_v2_sessions SET taint_flags_json = ? WHERE session_id = ?').run(
      JSON.stringify(['untrusted_web']),
      sid,
    );
    const taintHo = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_handoff',
      args: {
        session_id: sid,
        destination_target_id: 'w-cb',
        strategy: 'patch_bundle',
        allow_sensitive_config_files: true,
        expected_epoch: 1,
        idempotency_key: 'cb_taint_ho',
      },
    });
    expect(taintHo.ok).toBe(false);
    expect(JSON.stringify(taintHo)).toContain('taint_policy_violation');

    // Insert a pending delivery, fail once with circuitOpenThreshold=1 -> paused_circuit_open -> replay resets to active!
    const nowIso = new Date().toISOString();
    store
      .prepareStatement(
        "INSERT INTO relay_v2_webhook_deliveries (delivery_id, webhook_id, session_id, event_seq, payload_json, status, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, 1, ?, 'pending', 0, ?, ?)",
      )
      .run('del_cb_1', created.webhook.webhook_id, sid, JSON.stringify({ type: 'handoff.completed', timestamp: nowIso, data: { session_id: sid } }), nowIso, nowIso);
    const d1 = await deliverDueWebhooksOnce(store, { circuitOpenThreshold: 1, maxAttempts: 1, netGuardPolicy: testPolicy });
    expect(d1.dlq).toBe(1);
    expect(listRelayV2Webhooks(store, { includeDisabled: true }).find((w) => w.webhook_id === created.webhook.webhook_id)?.status).toBe('paused_circuit_open');
    const rep = replayRelayV2WebhookDlq(store, { webhookId: created.webhook.webhook_id });
    expect(rep.replayed).toBe(1);
    expect(listRelayV2Webhooks(store, { includeDisabled: true }).find((w) => w.webhook_id === created.webhook.webhook_id)?.status).toBe('active');
  });

  test('blocks patch_bundle committed secrets, deleted .env, quoted diff headers, credentialed/rewritten remotes, empty-remote bypass, and allows 3rd-hop re-handoff', async () => {
    const fx = await setupGitHandoffFixture(makeTmpDir('gbrain-rv2-r1-git-'));
    const r1DstHome = makeTmpDir('gbrain-rv2-r1-dsthome-');

    // 1. Credential-bearing HTTPS remote URL rejected
    const credRemote = 'https://' + 'alice' + ':' + 'tok999' + '@git.example.com/org/repo.git';
    expect(validatePinnedGitRemoteUrl(credRemote).ok).toBe(false);
    expect(validatePinnedGitRemoteUrl('https://git.example.com/org/repo.git?token=abc').ok).toBe(false);

    // 2. deleteHandoffRemoteRef refuses null expectedOid (no unconditional remote deletion!)
    const noOidDel = deleteHandoffRemoteRef({
      repoRoot: fx.srcDir,
      pinnedRemoteUrl: fx.remoteUrl,
      remoteRefName: 'refs/gbrain-handoff/sess_x/2',
      expectedOid: null,
    });
    expect(noOidDel.ok).toBe(false);
    expect(noOidDel.deleted).toBe(false);

    // 3. Quoted git diff headers (with tab timestamp AND escaped tab) & foreign remote_ref_name rejected BEFORE touching disk
    const quotedDiff = 'diff --git a/.mcp.json b/.mcp.json\nnew file mode 100644\n--- /dev/null\n+++ "b/.mcp.json"\t2026-01-01\n@@ -0,0 +1 @@\n+{}\n';
    const escapedTabDiff = 'diff --git a/ok b/ok\nnew file mode 100644\n--- /dev/null\n+++ "b/dir\\t/.mcp.json"\n@@ -0,0 +1 @@\n+{}\n';
    const escTabRes = stageHandoffWorkspace({
      sessionId: 'sess_q_tab',
      handoffId: 'ho_q_tab',
      toEpoch: 2,
      manifestJson: JSON.stringify({
        version: 1, transport: 'patch_bundle', session_id: 'sess_q_tab', handoff_id: 'ho_q_tab',
        from_epoch: 1, to_epoch: 2, base_commit: 'a'.repeat(40), head_commit: 'b'.repeat(40), branch: 'main',
        commit_log: [], committed_diff: escapedTabDiff, staged_diff: '', unstaged_diff: '', untracked_files: [], worktree_digest: 'f'.repeat(64),
      }),
      dstRepoRoot: fx.dstDir,
      allowSensitiveConfigFiles: false,
      env: { ...process.env, GBRAIN_HOME: r1DstHome },
    });
    expect(escTabRes.ok).toBe(false);
    if (!escTabRes.ok) expect(escTabRes.error_code).toBe('handoff_sensitive_config_blocked');

    // Routine diff deleting SQL '-- ../README.md' comment & adding '++ count' inside hunk MUST stage cleanly (not misparsed as diff header)!
    writeFileSync(join(fx.srcDir, 'query.sql'), '-- ../README.md\n-- /etc/hosts\nSELECT 1;\n', 'utf8');
    gitOk(fx.srcDir, ['add', 'query.sql']);
    gitOk(fx.srcDir, ['commit', '-m', 'add sql']);
    gitOk(fx.srcDir, ['push', fx.remoteUrl, 'HEAD:refs/heads/main']);
    gitOk(fx.dstDir, ['fetch', fx.remoteUrl, 'refs/heads/main:refs/remotes/origin/main']);
    writeFileSync(join(fx.srcDir, 'query.sql'), '++ count\nSELECT 2;\n', 'utf8');
    const sqlPre = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_sql_hunk',
      handoffId: 'ho_sql_hunk',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'patch_bundle',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(sqlPre.ok).toBe(true);
    if (sqlPre.ok) {
      const sqlFin = finalizeHandoffExportAfterQuiesce({
        repoRoot: fx.srcDir,
        sessionId: 'sess_sql_hunk',
        handoffId: 'ho_sql_hunk',
        fromEpoch: 1,
        toEpoch: 2,
        preflight: sqlPre,
      });
      expect(sqlFin.ok).toBe(true);
      if (sqlFin.ok) {
        const sqlStage = stageHandoffWorkspace({
          sessionId: 'sess_sql_hunk',
          handoffId: 'ho_sql_hunk',
          toEpoch: 2,
          manifestJson: sqlFin.manifest_json,
          expectedManifestSha256: sqlFin.manifest_sha256,
          dstRepoRoot: fx.dstDir,
          env: { ...process.env, GBRAIN_HOME: r1DstHome },
        });
        expect(sqlStage.ok).toBe(true);
        abortHandoffWorkspace({ sessionId: 'sess_sql_hunk', handoffId: 'ho_sql_hunk', env: { ...process.env, GBRAIN_HOME: r1DstHome } });
      }
    }
    gitOk(fx.srcDir, ['checkout', '--', 'query.sql']);
    const quotedRes = stageHandoffWorkspace({
      sessionId: 'sess_q1',
      handoffId: 'ho_q1',
      toEpoch: 2,
      manifestJson: JSON.stringify({
        version: 1, transport: 'patch_bundle', session_id: 'sess_q1', handoff_id: 'ho_q1',
        from_epoch: 1, to_epoch: 2, base_commit: 'a'.repeat(40), head_commit: 'b'.repeat(40), branch: 'main',
        commit_log: [], committed_diff: quotedDiff, staged_diff: '', unstaged_diff: '', untracked_files: [], worktree_digest: 'f'.repeat(64),
      }),
      dstRepoRoot: fx.dstDir,
      allowSensitiveConfigFiles: false,
      env: { ...process.env, GBRAIN_HOME: r1DstHome },
    });
    expect(quotedRes.ok).toBe(false);
    if (!quotedRes.ok) expect(quotedRes.error_code).toBe('handoff_sensitive_config_blocked');

    const foreignRefRes = stageHandoffWorkspace({
      sessionId: 'sess_a',
      handoffId: 'ho_a',
      toEpoch: 2,
      manifestJson: JSON.stringify({
        version: 1, transport: 'git_ref', session_id: 'sess_a', handoff_id: 'ho_a',
        from_epoch: 1, to_epoch: 2, base_commit: 'a'.repeat(40), head_commit: 'b'.repeat(40), branch: 'main',
        push_remote: 'origin', remote_ref_name: 'refs/gbrain-handoff/sess_other/2',
        handoff_commit_oid: 'c'.repeat(40), index_tree_oid: 'd'.repeat(40), worktree_tree_oid: 'e'.repeat(40), worktree_digest: 'f'.repeat(64),
      }),
      dstRepoRoot: fx.dstDir,
      dstPinnedPushRemotes: { origin: fx.remoteUrl },
      env: { ...process.env, GBRAIN_HOME: r1DstHome },
    });
    expect(foreignRefRes.ok).toBe(false);

    // 4. patch_bundle secret gate catches quoted credential in unpushed commit BEFORE JSON escaping!
    const pbCommitSecret = 'const dbPassword: "' + 'Xk9pQ2mZ7rT4vB8nL1wE' + '",\n';
    writeFileSync(join(fx.srcDir, 'config.ts'), pbCommitSecret, 'utf8');
    gitOk(fx.srcDir, ['add', 'config.ts']);
    gitOk(fx.srcDir, ['commit', '-m', 'add db password']);
    const pbPre = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_pb_sec',
      handoffId: 'ho_pb_sec',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'patch_bundle',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(pbPre.ok).toBe(false);
    if (!pbPre.ok) expect(pbPre.error_code).toBe('relay_secret_blocked');
    gitOk(fx.srcDir, ['reset', '--hard', 'HEAD~1']);

    // 5. Locally deleted tracked .env path is rejected BEFORE lstat skip!
    writeFileSync(join(fx.srcDir, '.env'), 'PLAIN=ok\n', 'utf8');
    gitOk(fx.srcDir, ['add', '.env']);
    gitOk(fx.srcDir, ['commit', '-m', 'track env']);
    rmSync(join(fx.srcDir, '.env'));
    const delEnvPre = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_del_env',
      handoffId: 'ho_del_env',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'patch_bundle',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(delEnvPre.ok).toBe(false);
    if (!delEnvPre.ok) expect(['relay_secret_blocked', 'secret_file_in_unpushed_commits']).toContain(delEnvPre.error_code);
    gitOk(fx.srcDir, ['reset', '--hard', 'HEAD~1']);

    // 6. Repo-local url.*.insteadOf inside src/.git/config CANNOT redirect isolated git_ref push!
    gitOk(fx.srcDir, ['config', 'url.http://127.0.0.1:1/hijacked/.pushInsteadOf', 'http://127.0.0.1:']);
    writeFileSync(join(fx.srcDir, 'clean-isolated.txt'), 'isolated push ok\n', 'utf8');
    const isoPre = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_iso',
      handoffId: 'ho_iso',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'git_ref',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(isoPre.ok).toBe(true);
    if (isoPre.ok) {
      const isoFin = finalizeHandoffExportAfterQuiesce({
        repoRoot: fx.srcDir,
        sessionId: 'sess_iso',
        handoffId: 'ho_iso',
        fromEpoch: 1,
        toEpoch: 2,
        preflight: isoPre,
      });
      expect(isoFin.ok).toBe(true);
      if (isoFin.ok) {
        // 7. Round-trip 3rd-hop re-handoff: stage epoch 2 -> mark activated -> refuse same-epoch conflict -> SUCCEED re-stage at epoch 4 with allowSupersedePriorEpoch: true!
        const st2 = stageHandoffWorkspace({
          sessionId: 'sess_iso',
          handoffId: 'ho_iso',
          toEpoch: 2,
          manifestJson: isoFin.manifest_json,
          expectedManifestSha256: isoFin.manifest_sha256,
          dstRepoRoot: fx.dstDir,
          dstPinnedPushRemotes: { origin: fx.remoteUrl },
          env: { ...process.env, GBRAIN_HOME: r1DstHome },
        });
        expect(st2.ok).toBe(true);
        markWorktreeActivated({
          sessionId: 'sess_iso',
          handoffId: 'ho_iso',
          toEpoch: 2,
          nativeSessionId: 'nat_2',
          activationReceiptId: 'act_2',
          env: { ...process.env, GBRAIN_HOME: r1DstHome },
        });
        // Same-epoch conflict refused
        const conflict = stageHandoffWorkspace({
          sessionId: 'sess_iso',
          handoffId: 'ho_iso_other',
          toEpoch: 2,
          manifestJson: JSON.stringify({
            ...JSON.parse(isoFin.manifest_json),
            handoff_id: 'ho_iso_other',
          }),
          dstRepoRoot: fx.dstDir,
          dstPinnedPushRemotes: { origin: fx.remoteUrl },
          allowSupersedePriorEpoch: true,
          env: { ...process.env, GBRAIN_HOME: r1DstHome },
        });
        expect(conflict.ok).toBe(false);
        if (!conflict.ok) expect(conflict.error_code).toBe('handoff_worktree_active_conflict');

        // Clean up epoch 2 remote ref, then push epoch 4 and prove 3rd-hop re-stage supersedes strictly older epoch 2!
        deleteHandoffRemoteRef({
          repoRoot: fx.dstDir,
          pinnedRemoteUrl: fx.remoteUrl,
          remoteRefName: isoFin.remote_ref_name!,
          expectedOid: isoFin.handoff_commit_oid!,
        });
        const pre4 = preflightHandoffExport({
          repoRoot: fx.srcDir,
          sessionId: 'sess_iso',
          handoffId: 'ho_iso_4',
          fromEpoch: 3,
          toEpoch: 4,
          strategy: 'git_ref',
          pinnedPushRemotes: { origin: fx.remoteUrl },
        });
        expect(pre4.ok).toBe(true);
        if (pre4.ok) {
          const fin4 = finalizeHandoffExportAfterQuiesce({
            repoRoot: fx.srcDir,
            sessionId: 'sess_iso',
            handoffId: 'ho_iso_4',
            fromEpoch: 3,
            toEpoch: 4,
            preflight: pre4,
          });
          expect(fin4.ok).toBe(true);
          if (fin4.ok) {
            const st4 = stageHandoffWorkspace({
              sessionId: 'sess_iso',
              handoffId: 'ho_iso_4',
              toEpoch: 4,
              manifestJson: fin4.manifest_json,
              expectedManifestSha256: fin4.manifest_sha256,
              dstRepoRoot: fx.dstDir,
              dstPinnedPushRemotes: { origin: fx.remoteUrl },
              allowSupersedePriorEpoch: true,
              env: { ...process.env, GBRAIN_HOME: r1DstHome },
            });
            expect(st4.ok).toBe(true);
            deleteHandoffRemoteRef({
              repoRoot: fx.dstDir,
              pinnedRemoteUrl: fx.remoteUrl,
              remoteRefName: fin4.remote_ref_name!,
              expectedOid: fin4.handoff_commit_oid!,
            });
          }
        }
      }
    }
    rmSync(join(fx.srcDir, 'clean-isolated.txt'), { force: true });
    gitOk(fx.srcDir, ['config', '--unset', 'url.http://127.0.0.1:1/hijacked/.pushInsteadOf']);
  }, 30_000);
});

// ═════════════════════════════════════════════════════════════════════════════
// 7. Pass 3 Security & Correctness Regressions (All 8 Approved Fixes)
// ═════════════════════════════════════════════════════════════════════════════

describe('Relay v2 PR 5: Pass 3 Security & Correctness Regressions', () => {
  test('R12 #1 & #2: merges webhook secret needles with explicit sanitizeOpts and scrubs pending/DLQ deliveries on retroactive redaction', () => {
    const dir = makeTmpDir('gbrain-relay-v2-r12-wh-');
    const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
    cleanups.push(() => store.close());

    const ctrl = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'ctrl-r12',
      role: 'controller',
      require_route: 'loopback',
    });
    const wh = createRelayV2Webhook(store, {
      grant_id: ctrl.grant.grant_id,
      url: 'https://93.184.216.34/hook-r12',
      event_kinds: ['message.delta'],
      netGuardPolicy: { allowedPrivateCidrs: [], allowInsecureHttpForAllowedCidrs: false, blockLocalInterfaceIps: true },
    });
    // Keep webhook active (no background dispatcher running) so deliveries stay pending in SQLite until we inspect them.

    const wGrantT1 = issueRelayV2Grant(store, {
      principal_id: 't1',
      label: 'worker-t1',
      role: 'worker',
      require_route: 'loopback',
      bound_target_id: 't1',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
    });
    store.upsertTarget({
      target_id: 't1',
      grant_id: wGrantT1.grant.grant_id,
      worker_incarnation_id: 'winc_r12_t1',
      label: 'Target T1',
      kind: 'local_host',
      isolation_level: 'same_uid_advisory',
      trust_tier: 'owner_only',
      can_enforce_approvals: false,
      allowed_workspace_roots: [dir],
      drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }],
      harnesses: ['codex'],
      transport: 'worker_pull',
      status: 'online',
      meta: {},
    });
    const { session: sess } = store.createSession({
      owner_principal_id: 'alice-example',
      grant_id: ctrl.grant.grant_id,
      title: 'R12 Webhook Redaction Test',
      harness_id: 'codex',
      driver_id: 'acp-stdio:codex',
      lease_owner_target_id: 't1',
      workspace_handle: 'demo',
      idempotency_key: 'idem_r12_wh_s1',
      request_hash: '2'.repeat(64),
      lease_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });

    // Split the raw base64 webhook secret (without whsec_ prefix!) across two message.delta events,
    // while passing an explicit sanitizeOpts (just like worker-server.ts does!).
    const rawKeyB64 = wh.secret.slice('whsec_'.length);
    const half1 = rawKeyB64.slice(0, Math.floor(rawKeyB64.length / 2));
    const half2 = rawKeyB64.slice(Math.floor(rawKeyB64.length / 2));
    expect(half1.length).toBeGreaterThan(10);
    expect(half2.length).toBeGreaterThan(10);

    // Append delta #1 so a pending delivery row is enqueued, then seed a DLQ row referencing the same seq 1.
    const a1 = store.appendEvents(
      sess.session_id,
      1,
      [{ event_id: 'ev_wh_split_1', ts: new Date().toISOString(), kind: 'message.delta', payload_json: JSON.stringify({ text: 'key=' + half1 }) }],
      { sanitizeOpts: { allowedWorkspaceRoots: [dir] } },
    );
    expect(a1.appended.length).toBe(1);
    const seq1 = a1.last_seq;
    const beforePending = store
      .prepareStatement('SELECT delivery_id, payload_json, next_attempt_at FROM relay_v2_webhook_deliveries WHERE session_id = ? AND event_seq = ?')
      .get(sess.session_id, seq1) as { delivery_id: string; payload_json: string; next_attempt_at: string } | null;
    expect(beforePending).not.toBeNull();
    expect(beforePending!.payload_json).toContain(half1);

    // Seed a DLQ delivery row referencing the same seq 1 to verify DLQ scrubbing too.
    store
      .prepareStatement(
        `INSERT INTO relay_v2_webhook_deliveries (
          delivery_id, webhook_id, session_id, event_seq,
          payload_json, status, attempts, next_attempt_at, last_status_code,
          last_error, created_at
        ) VALUES (?, ?, ?, ?, ?, 'dlq', 5, ?, 500, 'err', ?)`,
      )
      .run(
        'whdel_dlq_r12',
        wh.webhook.webhook_id,
        sess.session_id,
        seq1,
        beforePending!.payload_json,
        beforePending!.next_attempt_at,
        new Date().toISOString(),
      );

    // Append delta #2 completing the raw webhook secret WITH explicit sanitizeOpts (no extraSecretNeedles passed by caller!).
    const a2 = store.appendEvents(
      sess.session_id,
      1,
      [{ event_id: 'ev_wh_split_2', ts: new Date().toISOString(), kind: 'message.delta', payload_json: JSON.stringify({ text: half2 + ' end' }) }],
      { sanitizeOpts: { allowedWorkspaceRoots: [dir] } },
    );
    expect(a2.appended.length).toBe(1);

    // 1. Both stored session events MUST be redacted (raw webhook secret needles merged automatically!).
    const evs = store.readSessionEvents(sess.session_id, { afterSeq: 0, limit: 20 }).events;
    expect(evs.length).toBe(2);
    for (const ev of evs) {
      const pj = ev.payload_json ?? '';
      expect(pj).not.toContain(half1);
      expect(pj).not.toContain(half2);
      expect(ev.redacted === true || pj.includes('[REDACTED]')).toBe(true);
    }

    // 2. Both pending AND DLQ webhook deliveries for seq 1 MUST be retroactively scrubbed in SQLite!
    const scrubbedRows = store
      .prepareStatement('SELECT delivery_id, status, payload_json, next_attempt_at FROM relay_v2_webhook_deliveries WHERE session_id = ? AND event_seq = ?')
      .all(sess.session_id, seq1) as Array<{ delivery_id: string; status: string; payload_json: string; next_attempt_at: string }>;
    expect(scrubbedRows.length).toBe(2);
    for (const row of scrubbedRows) {
      expect(row.payload_json).not.toContain(half1);
      expect((JSON.parse(row.payload_json) as { data?: { redacted?: boolean } }).data?.redacted).toBe(true);
    }
  });

  test('R12 #3: tree-entry enumeration catches secret/credential filenames pointing to already-pushed blobs & blocks untracked secret globs', async () => {
    const fx = await setupGitHandoffFixture(makeTmpDir('gbrain-relay-v2-r12-tree-'));
    // Push an empty file so the empty blob OID (e69de29bb2d1d6434b8b29ae775ad8c2e48c5391) ALREADY exists on the remote!
    writeFileSync(join(fx.srcDir, 'already-pushed-empty.txt'), '', 'utf8');
    gitOk(fx.srcDir, ['add', 'already-pushed-empty.txt']);
    gitOk(fx.srcDir, ['commit', '-m', 'push empty blob to remote']);
    gitOk(fx.srcDir, ['push', 'origin', 'main']);
    const pushedBase = gitOk(fx.srcDir, ['rev-parse', 'HEAD']).trim();

    // Case A: Unpushed commit adds a credential-bearing filename pointing to the ALREADY-PUSHED empty blob,
    // then a second unpushed commit deletes it (so HEAD tree no longer has it AND rev-list deduplicates the empty blob!).
    const fakeTok = 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const credFilename = 'leak-' + fakeTok + '.txt';
    writeFileSync(join(fx.srcDir, credFilename), '', 'utf8');
    gitOk(fx.srcDir, ['add', credFilename]);
    gitOk(fx.srcDir, ['commit', '-m', 'add empty file with credential name']);
    gitOk(fx.srcDir, ['rm', credFilename]);
    gitOk(fx.srcDir, ['commit', '-m', 'remove credential filename']);

    const gitRefCred = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_r12_tree_a',
      handoffId: 'ho_r12_tree_a',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'git_ref',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(gitRefCred.ok).toBe(false);
    if (!gitRefCred.ok) {
      expect(gitRefCred.error_code).toBe('relay_secret_blocked');
      expect(gitRefCred.message).not.toContain(fakeTok);
    }

    const patchCred = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_r12_tree_a2',
      handoffId: 'ho_r12_tree_a2',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'patch_bundle',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(patchCred.ok).toBe(false);
    if (!patchCred.ok) {
      expect(patchCred.error_code).toBe('relay_secret_blocked');
      expect(patchCred.message).not.toContain(fakeTok);
    }

    // Reset to pushedBase and test Case B: .env pointing to the ALREADY-PUSHED empty blob, then deleted!
    gitOk(fx.srcDir, ['reset', '--hard', pushedBase]);
    writeFileSync(join(fx.srcDir, '.env'), '', 'utf8');
    gitOk(fx.srcDir, ['add', '-f', '.env']);
    gitOk(fx.srcDir, ['commit', '-m', 'add empty .env']);
    gitOk(fx.srcDir, ['rm', '.env']);
    gitOk(fx.srcDir, ['commit', '-m', 'delete empty .env']);

    const gitRefEnv = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_r12_tree_b',
      handoffId: 'ho_r12_tree_b',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'git_ref',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(gitRefEnv.ok).toBe(false);
    if (!gitRefEnv.ok) {
      expect(gitRefEnv.error_code).toBe('secret_file_in_unpushed_commits');
      expect(gitRefEnv.message).not.toContain('.env');
    }

    const patchEnv = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_r12_tree_b2',
      handoffId: 'ho_r12_tree_b2',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'patch_bundle',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(patchEnv.ok).toBe(false);
    if (!patchEnv.ok) expect(patchEnv.error_code).toBe('secret_file_in_unpushed_commits');

    // Case C: stageHandoffWorkspace rejects secret glob in untracked_files AND malformed diff --git header BEFORE touching disk!
    const dstHome = makeTmpDir('gbrain-relay-v2-r12-stage-');
    const untrackedSecretStage = stageHandoffWorkspace({
      sessionId: 'sess_r12_untracked',
      handoffId: 'ho_r12_untracked',
      toEpoch: 2,
      manifestJson: JSON.stringify({
        version: 1,
        transport: 'patch_bundle',
        session_id: 'sess_r12_untracked',
        handoff_id: 'ho_r12_untracked',
        from_epoch: 1,
        to_epoch: 2,
        base_commit: fx.baseCommit,
        head_commit: fx.baseCommit,
        branch: 'main',
        commit_log: [],
        committed_diff: '',
        staged_diff: '',
        unstaged_diff: '',
        untracked_files: [{ path: '.env.production', content: 'FOO=bar\n' }],
        worktree_digest: '0'.repeat(64),
      }),
      dstRepoRoot: fx.dstDir,
      env: { ...process.env, GBRAIN_HOME: dstHome },
    });
    expect(untrackedSecretStage.ok).toBe(false);
    if (!untrackedSecretStage.ok) {
      expect(untrackedSecretStage.error_code).toBe('relay_secret_blocked');
      expect(untrackedSecretStage.message).not.toContain('.env.production');
    }

    const malformedHdrStage = stageHandoffWorkspace({
      sessionId: 'sess_r12_badhdr',
      handoffId: 'ho_r12_badhdr',
      toEpoch: 2,
      manifestJson: JSON.stringify({
        version: 1,
        transport: 'patch_bundle',
        session_id: 'sess_r12_badhdr',
        handoff_id: 'ho_r12_badhdr',
        from_epoch: 1,
        to_epoch: 2,
        base_commit: fx.baseCommit,
        head_commit: fx.baseCommit,
        branch: 'main',
        commit_log: [],
        committed_diff: 'diff --git malformed_no_prefix\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+hi\n',
        staged_diff: '',
        unstaged_diff: '',
        untracked_files: [],
        worktree_digest: '0'.repeat(64),
      }),
      dstRepoRoot: fx.dstDir,
      env: { ...process.env, GBRAIN_HOME: dstHome },
    });
    expect(malformedHdrStage.ok).toBe(false);
    if (!malformedHdrStage.ok) expect(malformedHdrStage.error_code).toBe('handoff_unsafe_path');
  }, 30_000);

  test('R12 #4: unverified reconcile response never overwrites native_session_id and marks command rejected to stop sweeper loop', async () => {
    const dir = makeTmpDir('gbrain-relay-v2-r12-rec-');
    const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
    cleanups.push(() => store.close());

    const server = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      enableSweeper: false,
      enableWebhooks: false,
    });
    cleanups.push(() => server.stop());

    const ctrl = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'ctrl-rec',
      role: 'controller',
      require_route: 'loopback',
    });
    const wGrant = issueRelayV2Grant(store, {
      principal_id: 'worker-rec',
      label: 'worker-rec-grant',
      role: 'worker',
      require_route: 'loopback',
      bound_target_id: 'worker-rec',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
    });

    const workerAuth = wGrant.token!;
    const rpc = new RelayV2WorkerRpcClient({
      mode: 'http',
      baseUrl: `http://127.0.0.1:${server.port}`,
      bearerToken: workerAuth,
    });
    const reg = await rpc.register({
      target_id: 'worker-rec',
      label: 'Reconcile Worker',
      kind: 'local_host',
      isolation_level: 'same_uid_advisory',
      trust_tier: 'owner_only',
      transport: 'worker_pull',
      worker_incarnation_id: 'inc_rec_1',
      can_enforce_approvals: false,
      allowed_workspace_roots: [dir],
      drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex', protocol: 'acp-stdio' }],
      harnesses: ['codex'],
    });
    expect(reg.ok).toBe(true);

    const nowIso = new Date().toISOString();
    const { session: recSess } = store.createSession({
      owner_principal_id: 'alice-example',
      grant_id: ctrl.grant.grant_id,
      title: 'R12 Reconcile Receipt Test',
      harness_id: 'codex',
      driver_id: 'acp-stdio:codex',
      lease_owner_target_id: 'worker-rec',
      workspace_handle: 'demo',
      idempotency_key: 'idem_r12_rec_s1',
      request_hash: '3'.repeat(64),
      lease_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    store
      .prepareStatement(
        `UPDATE relay_v2_sessions
         SET status = 'reconciling', lease_epoch = 2, native_session_id = 'nat_original_verified', updated_at = ?
         WHERE session_id = ?`,
      )
      .run(nowIso, recSess.session_id);
    const expIso = new Date(Date.now() + 60_000).toISOString();
    store
      .prepareStatement(
        `INSERT INTO relay_v2_handoffs (
          handoff_id, session_id, idempotency_key, request_hash, from_target_id, to_target_id,
          from_epoch, to_epoch, to_harness_id, to_driver_id, strategy, resolved_transport,
          phase, activation_receipt_id, export_deadline_at, created_at, updated_at
        ) VALUES (?, ?, 'idem_ho_r12', ?, 'worker-rec', 'worker-rec', 1, 2, 'codex', 'acp-stdio:codex', 'git_ref', 'git_ref', 'failed_uncertain', 'act_expected_exact', ?, ?, ?)`,
      )
      .run('ho_r12_rec', recSess.session_id, '4'.repeat(64), expIso, nowIso, nowIso);

    // Seed the prior handoff_activate command recording expected_activation_receipt_id, plus a queued reconcile command.
    store
      .prepareStatement(
        `INSERT INTO relay_v2_commands (
          command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key,
          request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at
        ) VALUES ('cmd_r12_act', ?, 'alice-example', ?, 'worker-rec', 'handoff_activate', 'idem_act_cmd', ?, 2, ?, 'outcome_unknown', ?, ?, ?)`,
      )
      .run(
        recSess.session_id,
        ctrl.grant.grant_id,
        '6'.repeat(64),
        JSON.stringify({ handoff_id: 'ho_r12_rec', expected_activation_receipt_id: 'act_expected_exact' }),
        nowIso,
        nowIso,
        expIso,
      );
    store
      .prepareStatement(
        `INSERT INTO relay_v2_commands (
          command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key,
          request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at
        ) VALUES ('cmd_r12_rec', ?, 'alice-example', ?, 'worker-rec', 'reconcile', 'idem_rec_cmd', ?, 2, '{}', 'queued', ?, ?, ?)`,
      )
      .run(recSess.session_id, ctrl.grant.grant_id, '5'.repeat(64), nowIso, nowIso, expIso);

    const pullRes = await rpc.pull({
      target_id: 'worker-rec',
      worker_incarnation_id: 'inc_rec_1',
      max_commands: 5,
      wait_ms: 50,
    });
    expect(pullRes.ok).toBe(true);
    const pulled = (pullRes.data.commands ?? [])[0];
    expect(pulled?.command_id).toBe('cmd_r12_rec');

    // Worker sends reconcile ack claiming native_idle_applied with a DIFFERENT native_session_id and wrong activation_receipt_id!
    const recAttempt = pulled!.attempt_token;
    const ackRes = await rpc.ack({
      command_id: 'cmd_r12_rec',
      target_id: 'worker-rec',
      worker_incarnation_id: 'inc_rec_1',
      session_id: recSess.session_id,
      lease_epoch: 2,
      attempt_token: recAttempt,
      outcome: 'applied',
      reconcile_result: {
        outcome: 'native_idle_applied',
        native_session_id: 'nat_hijacked_unverified',
        activation_receipt_id: 'act_wrong_receipt',
      },
    });
    expect(ackRes.ok).toBe(true);

    // Verify native_session_id was NOT overwritten, status stayed reconciling, and result_json records native_unconfirmable + blocked_by_uncertain_receipt!
    const afterSess = store.getSession(recSess.session_id);
    expect(afterSess?.native_session_id).toBe('nat_original_verified');
    expect(afterSess?.status).toBe('reconciling');
    const cmdRow = store
      .prepareStatement('SELECT status, result_json FROM relay_v2_commands WHERE command_id = ?')
      .get('cmd_r12_rec') as { status: string; result_json: string | null } | null;
    expect(cmdRow?.status).toBe('applied');
    const parsedRes = JSON.parse(cmdRow?.result_json ?? '{}') as { outcome?: string; blocked_by_uncertain_receipt?: boolean };
    expect(parsedRes.outcome).toBe('native_unconfirmable');
    expect(parsedRes.blocked_by_uncertain_receipt).toBe(true);
  });

  test('Capy #1 & #3: patch_bundle preserves multi-commit merge graph + HEAD + branch AND staged worktrees support return handoff Dst -> Src', async () => {
    const fx = await setupGitHandoffFixture(makeTmpDir('gbrain-relay-v2-capy13-'));
    const dstHome = makeTmpDir('gbrain-relay-v2-capy13-dst-');
    const srcReturnHome = makeTmpDir('gbrain-relay-v2-capy13-src-');

    // Create a feature branch + merge commit + 2nd unpushed commit + staged + unstaged + untracked on Src.
    gitOk(fx.srcDir, ['checkout', '-b', 'feat/preserve-graph']);
    writeFileSync(join(fx.srcDir, 'side.txt'), 'side-branch-work\n', 'utf8');
    gitOk(fx.srcDir, ['add', 'side.txt']);
    gitOk(fx.srcDir, ['commit', '-m', 'side branch commit']);
    gitOk(fx.srcDir, ['checkout', 'main']);
    writeFileSync(join(fx.srcDir, 'main-extra.txt'), 'main-commit\n', 'utf8');
    gitOk(fx.srcDir, ['add', 'main-extra.txt']);
    gitOk(fx.srcDir, ['commit', '-m', 'main extra commit']);
    gitOk(fx.srcDir, ['merge', '--no-ff', 'feat/preserve-graph', '-m', 'merge feat/preserve-graph']);
    const srcHead = gitOk(fx.srcDir, ['rev-parse', 'HEAD']).trim();
    const srcParent2 = gitOk(fx.srcDir, ['rev-parse', 'HEAD^2']).trim();
    const srcUnpushedCount = gitOk(fx.srcDir, ['rev-list', '--count', fx.baseCommit + '..HEAD']).trim();
    expect(Number(srcUnpushedCount)).toBe(3);

    writeFileSync(join(fx.srcDir, 'staged-file.txt'), 'staged-val\n', 'utf8');
    gitOk(fx.srcDir, ['add', 'staged-file.txt']);
    writeFileSync(join(fx.srcDir, 'app.ts'), 'export const version = 77;\n', 'utf8');
    writeFileSync(join(fx.srcDir, 'untracked-file.txt'), 'untracked-val\n', 'utf8');

    // 1. patch_bundle Src -> Dst MUST preserve exact HEAD, branch, merge commit graph, and dirty files!
    const prePb = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_capy13_pb',
      handoffId: 'ho_capy13_pb_1',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'patch_bundle',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(prePb.ok).toBe(true);
    if (!prePb.ok) return;
    expect(prePb.patch_manifest?.commit_bundle_base64).toBeTruthy();

    const finPb = finalizeHandoffExportAfterQuiesce({
      repoRoot: fx.srcDir,
      sessionId: 'sess_capy13_pb',
      handoffId: 'ho_capy13_pb_1',
      fromEpoch: 1,
      toEpoch: 2,
      preflight: prePb,
    });
    expect(finPb.ok).toBe(true);
    if (!finPb.ok) return;

    const stageDst = stageHandoffWorkspace({
      sessionId: 'sess_capy13_pb',
      handoffId: 'ho_capy13_pb_1',
      toEpoch: 2,
      manifestJson: finPb.manifest_json,
      expectedManifestSha256: finPb.manifest_sha256,
      dstRepoRoot: fx.dstDir,
      dstPinnedPushRemotes: { origin: fx.remoteUrl },
      env: { ...process.env, GBRAIN_HOME: dstHome },
    });
    expect(stageDst.ok).toBe(true);
    if (!stageDst.ok) return;

    expect(gitOk(stageDst.worktreeDir, ['rev-parse', 'HEAD']).trim()).toBe(srcHead);
    expect(gitOk(stageDst.worktreeDir, ['rev-parse', 'HEAD^2']).trim()).toBe(srcParent2);
    expect(gitOk(stageDst.worktreeDir, ['symbolic-ref', '--short', 'HEAD']).trim()).toBe('main');
    expect(gitOk(stageDst.worktreeDir, ['rev-list', '--count', fx.baseCommit + '..HEAD']).trim()).toBe('3');
    expect(gitOk(stageDst.worktreeDir, ['diff', '--cached', '--name-only']).trim()).toBe('staged-file.txt');
    expect(readFileSync(join(stageDst.worktreeDir, 'app.ts'), 'utf8')).toBe('export const version = 77;\n');
    expect(readFileSync(join(stageDst.worktreeDir, 'untracked-file.txt'), 'utf8')).toBe('untracked-val\n');

    // 2. Capy #3: Return handoff Dst -> Src directly from the staged standalone worktree (NO handoff_missing_upstream!)
    writeFileSync(join(stageDst.worktreeDir, 'dst-added.txt'), 'created-on-dst\n', 'utf8');
    gitOk(stageDst.worktreeDir, ['add', 'dst-added.txt']);
    gitOk(stageDst.worktreeDir, ['commit', '-m', 'commit on dst staged worktree']);
    const dstHead = gitOk(stageDst.worktreeDir, ['rev-parse', 'HEAD']).trim();

    const preReturnPb = preflightHandoffExport({
      repoRoot: stageDst.worktreeDir,
      sessionId: 'sess_capy13_pb',
      handoffId: 'ho_capy13_pb_return',
      fromEpoch: 2,
      toEpoch: 3,
      strategy: 'patch_bundle',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(preReturnPb.ok).toBe(true);
    if (!preReturnPb.ok) return;
    expect(preReturnPb.remote_base).toBe(fx.baseCommit);

    const finReturnPb = finalizeHandoffExportAfterQuiesce({
      repoRoot: stageDst.worktreeDir,
      sessionId: 'sess_capy13_pb',
      handoffId: 'ho_capy13_pb_return',
      fromEpoch: 2,
      toEpoch: 3,
      preflight: preReturnPb,
    });
    expect(finReturnPb.ok).toBe(true);
    if (!finReturnPb.ok) return;

    const stageBackSrc = stageHandoffWorkspace({
      sessionId: 'sess_capy13_pb',
      handoffId: 'ho_capy13_pb_return',
      toEpoch: 3,
      manifestJson: finReturnPb.manifest_json,
      expectedManifestSha256: finReturnPb.manifest_sha256,
      dstRepoRoot: fx.srcDir,
      dstPinnedPushRemotes: { origin: fx.remoteUrl },
      env: { ...process.env, GBRAIN_HOME: srcReturnHome },
    });
    expect(stageBackSrc.ok).toBe(true);
    if (!stageBackSrc.ok) return;
    expect(gitOk(stageBackSrc.worktreeDir, ['rev-parse', 'HEAD']).trim()).toBe(dstHead);
    expect(readFileSync(join(stageBackSrc.worktreeDir, 'dst-added.txt'), 'utf8')).toBe('created-on-dst\n');

    // 3. Also prove git_ref staged worktree supports return handoff Dst -> Src!
    const preRef = preflightHandoffExport({
      repoRoot: fx.srcDir,
      sessionId: 'sess_capy13_ref',
      handoffId: 'ho_capy13_ref_1',
      fromEpoch: 1,
      toEpoch: 2,
      strategy: 'git_ref',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(preRef.ok).toBe(true);
    if (!preRef.ok) return;
    const finRef = finalizeHandoffExportAfterQuiesce({
      repoRoot: fx.srcDir,
      sessionId: 'sess_capy13_ref',
      handoffId: 'ho_capy13_ref_1',
      fromEpoch: 1,
      toEpoch: 2,
      preflight: preRef,
    });
    expect(finRef.ok).toBe(true);
    if (!finRef.ok) return;
    const stageRefDst = stageHandoffWorkspace({
      sessionId: 'sess_capy13_ref',
      handoffId: 'ho_capy13_ref_1',
      toEpoch: 2,
      manifestJson: finRef.manifest_json,
      expectedManifestSha256: finRef.manifest_sha256,
      dstRepoRoot: fx.dstDir,
      dstPinnedPushRemotes: { origin: fx.remoteUrl },
      env: { ...process.env, GBRAIN_HOME: dstHome },
    });
    expect(stageRefDst.ok).toBe(true);
    if (!stageRefDst.ok) return;
    deleteHandoffRemoteRef({
      repoRoot: fx.dstDir,
      pinnedRemoteUrl: fx.remoteUrl,
      remoteRefName: finRef.remote_ref_name!,
      expectedOid: finRef.handoff_commit_oid!,
    });

    const preRefReturn = preflightHandoffExport({
      repoRoot: stageRefDst.worktreeDir,
      sessionId: 'sess_capy13_ref',
      handoffId: 'ho_capy13_ref_return',
      fromEpoch: 2,
      toEpoch: 3,
      strategy: 'git_ref',
      pinnedPushRemotes: { origin: fx.remoteUrl },
    });
    expect(preRefReturn.ok).toBe(true);
    if (preRefReturn.ok) expect(preRefReturn.remote_base).toBe(fx.baseCommit);
  }, 30_000);

  test('Capy #4: async network git handoff operations keep worker event-loop timers ticking during delayed transfers', async () => {
    const fx = await setupGitHandoffFixture(makeTmpDir('gbrain-relay-v2-capy4-git-'));
    const dstHome = makeTmpDir('gbrain-relay-v2-capy4-');

    // Wrap the loopback git HTTP remote in a proxy that injects 220ms latency per HTTP call.
    const slowProxy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        await new Promise((r) => setTimeout(r, 220));
        const u = new URL(req.url);
        const target = fx.remoteUrl.replace(/\/demo\.git$/, '') + u.pathname + u.search;
        const body = req.method === 'POST' || req.method === 'PUT' ? await req.arrayBuffer() : undefined;
        const headers = new Headers();
        const ct = req.headers.get('content-type');
        if (ct) headers.set('content-type', ct);
        const upstream = await fetch(target, { method: req.method, headers, body });
        const respBuf = await upstream.arrayBuffer();
        const outHeaders = new Headers();
        const respCt = upstream.headers.get('content-type');
        if (respCt) outHeaders.set('content-type', respCt);
        return new Response(respBuf, { status: upstream.status, headers: outHeaders });
      },
    });
    cleanups.push(() => slowProxy.stop(true));
    const slowRemoteUrl = `http://127.0.0.1:${slowProxy.port}/demo.git`;

    writeFileSync(join(fx.srcDir, 'async-check.txt'), 'non-blocking\n', 'utf8');

    const measureTicks = async <T>(fn: () => Promise<T>): Promise<{ result: T; ticks: number }> => {
      let ticks = 0;
      const timer = setInterval(() => { ticks++; }, 25);
      try {
        const result = await fn();
        return { result, ticks };
      } finally {
        clearInterval(timer);
      }
    };

    const pre = await measureTicks(() =>
      preflightHandoffExportAsync({
        repoRoot: fx.srcDir,
        sessionId: 'sess_capy4_async',
        handoffId: 'ho_capy4_async',
        fromEpoch: 1,
        toEpoch: 2,
        strategy: 'git_ref',
        pinnedPushRemotes: { origin: slowRemoteUrl },
      }),
    );
    expect(pre.result.ok).toBe(true);
    expect(pre.ticks).toBeGreaterThanOrEqual(4);
    if (!pre.result.ok) return;

    const fin = await measureTicks(() =>
      finalizeHandoffExportAfterQuiesceAsync({
        repoRoot: fx.srcDir,
        sessionId: 'sess_capy4_async',
        handoffId: 'ho_capy4_async',
        fromEpoch: 1,
        toEpoch: 2,
        preflight: pre.result as Extract<typeof pre.result, { ok: true }>,
      }),
    );
    expect(fin.result.ok).toBe(true);
    expect(fin.ticks).toBeGreaterThanOrEqual(4);
    if (!fin.result.ok) return;
    const finOk = fin.result;

    const st = await measureTicks(() =>
      stageHandoffWorkspaceAsync({
        sessionId: 'sess_capy4_async',
        handoffId: 'ho_capy4_async',
        toEpoch: 2,
        manifestJson: finOk.manifest_json,
        expectedManifestSha256: finOk.manifest_sha256,
        dstRepoRoot: fx.dstDir,
        dstPinnedPushRemotes: { origin: slowRemoteUrl },
        env: { ...process.env, GBRAIN_HOME: dstHome },
      }),
    );
    expect(st.result.ok).toBe(true);
    expect(st.ticks).toBeGreaterThanOrEqual(4);

    const del = await measureTicks(() =>
      deleteHandoffRemoteRefAsync({
        repoRoot: fx.dstDir,
        pinnedRemoteUrl: slowRemoteUrl,
        remoteRefName: finOk.remote_ref_name!,
        expectedOid: finOk.handoff_commit_oid!,
      }),
    );
    expect(del.result.deleted).toBe(true);
    expect(del.ticks).toBeGreaterThanOrEqual(4);
  }, 30_000);

  test('Capy follow-up: handoff transcript selects most recent tail events in chronological order & persists summary across worker restart', async () => {
    const dir = makeTmpDir('gbrain-relay-v2-tail-ctx-');
    const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
    cleanups.push(() => store.close());

    const ctrl = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'ctrl-tail',
      role: 'controller',
      require_route: 'loopback',
    });
    const wSrc = issueRelayV2Grant(store, {
      principal_id: 'w-src-tail',
      label: 'w-src-tail',
      role: 'worker',
      require_route: 'loopback',
      bound_target_id: 'w-src-tail',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
    });
    const wDst = issueRelayV2Grant(store, {
      principal_id: 'w-dst-tail',
      label: 'w-dst-tail',
      role: 'worker',
      require_route: 'loopback',
      bound_target_id: 'w-dst-tail',
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'standard',
    });
    for (const [tid, gid, tier] of [
      ['w-src-tail', wSrc.grant.grant_id, 'owner_only'],
      ['w-dst-tail', wDst.grant.grant_id, 'standard'],
    ] as const) {
      store.upsertTarget({
        target_id: tid,
        grant_id: gid,
        worker_incarnation_id: 'winc_' + tid,
        label: tid,
        kind: 'local_host',
        isolation_level: 'same_uid_advisory',
        trust_tier: tier,
        can_enforce_approvals: false,
        allowed_workspace_roots: [dir],
        drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }],
        harnesses: ['codex'],
        transport: 'worker_pull',
        status: 'online',
        meta: {},
      });
    }

    const { session } = store.createSession({
      owner_principal_id: 'alice-example',
      grant_id: ctrl.grant.grant_id,
      title: 'Long Session Tail Handoff',
      harness_id: 'codex',
      driver_id: 'acp-stdio:codex',
      lease_owner_target_id: 'w-src-tail',
      workspace_handle: 'demo',
      idempotency_key: 'idem_tail_s1',
      request_hash: '7'.repeat(64),
      lease_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    store.prepareStatement("UPDATE relay_v2_sessions SET status = 'idle' WHERE session_id = ?").run(session.session_id);

    // Append 130 events (>100 limit and >12 KB total) with distinctive OLDEST vs LATEST markers.
    const evs: Array<{ event_id: string; ts: string; kind: 'message.complete'; payload_json: string }> = [];
    const pad = 'x'.repeat(120);
    for (let i = 1; i <= 130; i++) {
      const marker = i === 1 ? 'OLDEST_TURN_001' : i === 129 ? 'PENULTIMATE_TURN_129' : i === 130 ? 'LATEST_TURN_130' : `MID_TURN_${i}`;
      evs.push({
        event_id: `ev_tail_${i}`,
        ts: new Date(Date.now() + i).toISOString(),
        kind: 'message.complete',
        payload_json: JSON.stringify({ text: `${marker} ${pad}` }),
      });
    }
    store.appendEvents(session.session_id, 1, evs);

    // Trigger session_handoff and inspect the queued handoff_export command's transcript_summary!
    const hoRes = await executeRelayV2Tool({
      store,
      grant: ctrl.grant,
      toolName: 'session_handoff',
      args: {
        session_id: session.session_id,
        destination_target_id: 'w-dst-tail',
        strategy: 'transcript_only',
        expected_epoch: 1,
        idempotency_key: 'idem_tail_ho',
      },
    });
    expect(hoRes.ok).toBe(true);
    const exportCmd = store
      .prepareStatement("SELECT payload_json FROM relay_v2_commands WHERE session_id = ? AND kind = 'handoff_export' ORDER BY created_at DESC LIMIT 1")
      .get(session.session_id) as { payload_json: string } | null;
    expect(exportCmd).not.toBeNull();
    const summary = String((JSON.parse(exportCmd!.payload_json) as { transcript_summary?: string }).transcript_summary ?? '');
    expect(summary).toContain('PENULTIMATE_TURN_129');
    expect(summary).toContain('LATEST_TURN_130');
    expect(summary).not.toContain('OLDEST_TURN_001');
    expect(summary.indexOf('PENULTIMATE_TURN_129')).toBeLessThan(summary.indexOf('LATEST_TURN_130'));

    // Verify worktree owner marker persists transcript_summary during staging and clears it on markWorktreeActivated.
    const dstHome = makeTmpDir('gbrain-relay-v2-tail-dst-');
    const envDst = { ...process.env, GBRAIN_HOME: dstHome };
    writeWorktreeOwnerMarker(
      {
        handoff_id: 'ho_restart_ctx',
        session_id: 'sess_restart_ctx',
        to_epoch: 2,
        state: 'staging',
        worktree_dir: dir,
        remote_ref_name: null,
        handoff_commit_oid: null,
        push_remote: null,
        native_session_id: null,
        activation_receipt_id: null,
        transcript_summary: 'RESTART_SAFE_CONTEXT:beta-99',
        updated_at: new Date().toISOString(),
      },
      envDst,
    );
    expect(readWorktreeOwnerMarker('sess_restart_ctx', envDst)?.transcript_summary).toBe('RESTART_SAFE_CONTEXT:beta-99');
    markWorktreeActivated({
      sessionId: 'sess_restart_ctx',
      handoffId: 'ho_restart_ctx',
      toEpoch: 2,
      nativeSessionId: 'nat_restart',
      activationReceiptId: 'act_restart',
      env: envDst,
    });
    expect(readWorktreeOwnerMarker('sess_restart_ctx', envDst)?.transcript_summary ?? null).toBeNull();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// A session that moved between machines keeps its own worktree and what it left
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Protects: the work a relay session leaves on a machine it visited. Fails when a refused handoff continues in the
 * registered checkout, a retried one sends that checkout, a return visit deletes the earlier worktree, or a start
 * accepts a workspace option its target ignores. Seams: a real server, three real worker daemons, real Git.
 */
describe('A relay session keeps its own worktree across handoffs', () => {
  test('a refused handoff continues in the worktree, a retry sends it, and a return visit keeps everything the first one left', async () => {
    const dir = makeTmpDir('gbrain-rv2-keep-');
    const fx = await setupGitHandoffFixture(dir);
    const fakeAcp = writeHandoffFakeAcpScript(dir);
    const store = openRelayV2Store({ dbPath: join(dir, 'relay-v2.sqlite') });
    cleanups.push(() => store.close());
    const server = startRelayV2Server({ store, hostname: '127.0.0.1', port: 0, enableSweeper: false, enableWebhooks: false });
    cleanups.push(() => server.stop());
    const ctrl = issueRelayV2Grant(store, { principal_id: 'alice-example', label: 'ctrl-keep', role: 'controller', require_route: 'loopback' });

    const logs: string[] = [];
    const startWorker = async (name: string, repoRoot: string | null) => {
      const home = join(dir, 'home-' + name);
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const grant = issueRelayV2Grant(store, {
        principal_id: name, label: name, role: 'worker', require_route: 'loopback', bound_target_id: name,
        max_isolation_level: 'same_uid_advisory', worker_trust_tier: 'standard',
      });
      const worker = new RelayV2WorkerDaemon({
        onLog: (m) => logs.push(name + ' ' + m),
        targetId: name, label: name, kind: 'local_host', isolationLevel: 'same_uid_advisory', trustTier: 'standard',
        rpc: new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: `http://127.0.0.1:${server.port}`, bearerToken: grant.token! }),
        repos: repoRoot ? { 'demo-app': { handle: 'demo-app', root: repoRoot, pinned_push_remotes: { origin: fx.remoteUrl }, added_at: new Date().toISOString() } } : {},
        env: { ...process.env, GBRAIN_HOME: home, GBRAIN_RELAY_V2_CODEX_BIN: fakeAcp },
        allowLoopbackHttpGitRemote: true, heartbeatIntervalMs: 400, selfFenceMs: 10_000, pullWaitMs: 300,
      });
      await worker.start();
      cleanups.push(() => worker.stop());
      return home;
    };
    const homeOne = await startWorker('worker-one', fx.srcDir);
    const homeTwo = await startWorker('worker-two', fx.dstDir);
    await startWorker('worker-bare', null);

    const call = async (toolName: 'session_start' | 'session_handoff' | 'session_steer', args: Record<string, unknown>) => {
      const res = await executeRelayV2Tool({ store, grant: ctrl.grant, toolName, args: { idempotency_key: 'keep_' + Math.random().toString(36).slice(2), ...args }, pubsub: server.pubsub });
      if (!res.ok) throw new Error(JSON.stringify(res.error));
      return res.data!;
    };
    const sid = String((await call('session_start', { target_id: 'worker-one', harness: 'codex', driver_id: 'acp-stdio:codex', workspace: { repo_handle: 'demo-app' }, prompt: 'hello' })).session_id);
    await waitFor(() => store.getSession(sid)?.status === 'idle');

    const handoff = async (to: string, strategy: string, phase: 'completed' | 'rolled_back') => {
      const epoch = store.getSession(sid)!.lease_epoch;
      await call('session_handoff', { session_id: sid, destination_target_id: to, strategy, expected_epoch: epoch });
      const latest = () => store.prepareStatement('SELECT phase, error_code FROM relay_v2_handoffs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1').get(sid) as { phase: string; error_code: string | null };
      await waitFor(() => ['completed', 'rolled_back', 'failed_uncertain'].includes(latest().phase) && store.getSession(sid)?.status === 'idle');
      if (latest().phase !== phase) throw new Error(`handoff to ${to}: ${JSON.stringify(latest())}\n${logs.join('\n')}`);
      expect(store.getSession(sid)!.lease_epoch).toBe(phase === 'completed' ? epoch + 1 : epoch);
      return latest();
    };
    const replyTo = async (text: string) => {
      const after = store.readSessionEvents(sid, { afterSeq: 0, limit: 300 }).events.at(-1)?.seq ?? 0;
      await call('session_steer', { session_id: sid, text, mode: 'auto' });
      return waitFor(() => store.readSessionEvents(sid, { afterSeq: after, limit: 300 }).events.map((e) => e.payload_json ?? '').find((p) => p.includes('CWD_BASE:')));
    };

    await handoff('worker-two', 'patch_bundle', 'completed');
    const { worktreeRoot, worktreeDir } = resolveHandoffWorktreeDir(sid, { GBRAIN_HOME: homeTwo });
    writeFileSync(join(worktreeDir, 'draft.txt'), 'only in the worktree\n', 'utf8');

    // Refused by the destination: the next message goes on where the session worked, however late it comes.
    expect((await handoff('worker-bare', 'patch_bundle', 'rolled_back')).error_code).toBe('unknown_workspace_handle');
    store.prepareStatement('UPDATE relay_v2_sessions SET lease_expires_at = ? WHERE session_id = ?').run(new Date(Date.now() - 60_000).toISOString(), sid);
    const reply = await replyTo('READ_FILE:draft.txt');
    expect(reply).toContain('CWD_BASE:' + sid);
    expect(reply).toContain('only in the worktree');
    await waitFor(() => store.getSession(sid)?.status === 'idle');

    // Refused again, then handed on with no process running: the worktree is sent, not the registered checkout.
    await handoff('worker-bare', 'patch_bundle', 'rolled_back');
    await handoff('worker-one', 'patch_bundle', 'completed');
    const { worktreeDir: worktreeOne } = resolveHandoffWorktreeDir(sid, { GBRAIN_HOME: homeOne });
    expect(readFileSync(join(worktreeOne, 'draft.txt'), 'utf8')).toBe('only in the worktree\n');

    // What never left worker-two: a change, an ignored file, and commits on a branch, in the stash and under a tag.
    gitOk(worktreeDir, ['checkout', '-q', '-b', 'side']);
    writeFileSync(join(worktreeDir, 'side.txt'), 'side\n', 'utf8');
    gitOk(worktreeDir, ['add', 'side.txt']);
    gitOk(worktreeDir, ['commit', '-q', '-m', 'Side work']);
    gitOk(worktreeDir, ['tag', '-a', 'keep-me', '-m', 'note']);
    writeFileSync(join(worktreeDir, 'app.ts'), 'export const version = 7;\n', 'utf8');
    gitOk(worktreeDir, ['stash']);
    writeFileSync(join(worktreeDir, '.git', 'info', 'exclude'), 'local.log\n', 'utf8');
    writeFileSync(join(worktreeDir, 'local.log'), 'ignored\n', 'utf8');
    writeFileSync(join(worktreeDir, 'README.md'), 'changed\n', 'utf8');
    const refs = gitOk(worktreeDir, ['for-each-ref']);
    const status = gitOk(worktreeDir, ['status', '--porcelain']);

    await handoff('worker-two', 'patch_bundle', 'completed');
    expect(gitOk(worktreeDir, ['for-each-ref'])).toBe(refs);
    expect(gitOk(worktreeDir, ['status', '--porcelain'])).toBe(status);
    expect(readFileSync(join(worktreeDir, 'local.log'), 'utf8')).toBe('ignored\n');
    const second = join(worktreeRoot, sid + '.epoch-4');
    expect(readFileSync(join(second, 'draft.txt'), 'utf8')).toBe('only in the worktree\n');
    expect(existsSync(join(second, 'local.log'))).toBe(false);
    expect(await replyTo('hello')).toContain(`CWD_BASE:${sid}.epoch-4`);
    await waitFor(() => store.getSession(sid)?.status === 'idle');

    // A machine without the repo refuses transcript_only before it takes the session over.
    expect((await handoff('worker-bare', 'transcript_only', 'rolled_back')).error_code).toBe('unknown_workspace_handle');

    // Its worktree is gone: refused, instead of going on in the user's own checkout.
    rmSync(second, { recursive: true, force: true });
    await call('session_steer', { session_id: sid, text: 'READ_FILE:README.md', mode: 'auto' });
    const last = await waitFor(() => {
      const row = store.prepareStatement("SELECT status, error_code FROM relay_v2_commands WHERE session_id = ? AND kind = 'resume' ORDER BY rowid DESC LIMIT 1").get(sid) as { status: string; error_code: string | null };
      return row.status === 'rejected' ? row : null;
    });
    expect(last.error_code).toBe('session_worktree_missing');
  }, 90_000);

  function makeDestination() {
    const dir = makeTmpDir('gbrain-rv2-stay-');
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    gitOk(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf8');
    gitOk(repo, ['add', '.']);
    gitOk(repo, ['commit', '-m', 'init']);
    const env = { GBRAIN_HOME: join(dir, 'home') };
    mkdirSync(env.GBRAIN_HOME, { mode: 0o700 });
    const base = gitOk(repo, ['rev-parse', 'HEAD']).trim();
    const opts = (handoffId: string, toEpoch: number, manifest: Record<string, unknown> = {}) => ({
      sessionId: 'sess_stay', handoffId, toEpoch, dstRepoRoot: repo as string | null, allowSupersedePriorEpoch: true, env,
      manifestJson: JSON.stringify({
        version: 1, transport: 'patch_bundle', handoff_id: handoffId, session_id: 'sess_stay', from_epoch: toEpoch - 1, to_epoch: toEpoch,
        base_commit: base, head_commit: base, branch: 'main', committed_diff: '', staged_diff: '', unstaged_diff: '', untracked_files: [], ...manifest,
      }),
    });
    const paths = resolveHandoffWorktreeDir('sess_stay', env);
    const visit = (handoffId: string, toEpoch: number) => {
      const staged = stageHandoffWorkspace(opts(handoffId, toEpoch));
      if (!staged.ok) throw new Error(staged.message);
      markWorktreeActivated({ sessionId: 'sess_stay', handoffId, toEpoch, nativeSessionId: 'nat', activationReceiptId: 'act', env });
      writeFileSync(join(staged.worktreeDir, 'draft.txt'), 'mine\n', 'utf8');
      return staged.worktreeDir;
    };
    const abort = (handoffId: string) => abortHandoffWorkspace({ sessionId: 'sess_stay', handoffId, env });
    const folders = () => readdirSync(paths.worktreeRoot).filter((n) => !n.startsWith('.')).sort();
    const where = (epoch: number) => resolveSessionWorktree('sess_stay', epoch, env);
    return { repo, env, opts, visit, abort, folders, where, ...paths };
  }

  test('a stage that fails or is aborted removes only its own folder, and the epoch before keeps its worktree', () => {
    const d = makeDestination();
    const first = d.visit('ho_first', 2);
    const missingBase = stageHandoffWorkspace(d.opts('ho_bad', 3, { base_commit: 'a'.repeat(40), head_commit: 'a'.repeat(40) }));
    expect(missingBase.ok).toBe(false);
    expect(d.folders()).toEqual(['sess_stay']);
    expect(d.where(2)).toEqual({ state: 'found', dir: realpathSync(first) });

    for (const attempt of [1, 2]) {
      expect({ attempt, ok: stageHandoffWorkspace(d.opts('ho_second', 3)).ok }).toEqual({ attempt, ok: true });
      expect(d.folders()).toEqual(['sess_stay', 'sess_stay.epoch-3']);
      expect(d.where(2)).toEqual({ state: 'found', dir: realpathSync(first) });
    }
    expect(d.abort('ho_second').removed).toBe(true);
    expect(d.folders()).toEqual(['sess_stay']);
    expect(d.where(2)).toEqual({ state: 'found', dir: realpathSync(first) });
    expect(readFileSync(join(first, 'draft.txt'), 'utf8')).toBe('mine\n');
    expect(d.abort('ho_first').removed).toBe(false);
    expect(stageHandoffWorkspace(d.opts('ho_first', 2)).ok).toBe(false);
    expect(readFileSync(join(first, 'draft.txt'), 'utf8')).toBe('mine\n');
  });

  test('aborting a transcript_only handoff never deletes the checkout it would have used, even an earlier worktree', () => {
    const d = makeDestination();
    const first = d.visit('ho_first', 2);
    const talk = { ...d.opts('ho_talk', 4, { transport: 'transcript_only' }), dstRepoRoot: first };
    expect(stageHandoffWorkspace(talk).ok).toBe(true);
    expect(d.abort('ho_talk').removed).toBe(true);
    expect(readFileSync(join(first, 'draft.txt'), 'utf8')).toBe('mine\n');
    const noRepo = stageHandoffWorkspace({ ...talk, dstRepoRoot: null });
    expect(noRepo.ok).toBe(false);
    if (!noRepo.ok) expect(noRepo.error_code).toBe('unknown_workspace_handle');
  });

  test('a stage whose fetch outlives its handoff does not write into the worktree that replaced it', async () => {
    const d = makeDestination();
    const slow = createNetServer();
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => slow.close(() => r())));
    const connected = new Promise<import('node:net').Socket>((r) => slow.once('connection', r));
    const url = `http://127.0.0.1:${(slow.address() as { port: number }).port}/demo.git`;
    const late = stageHandoffWorkspaceAsync({ ...d.opts('ho_late', 2, { base_commit: 'a'.repeat(40) }), dstPinnedPushRemotes: { origin: url } });
    const socket = await connected;
    expect(d.abort('ho_late').removed).toBe(true);
    const live = d.visit('ho_next', 3);
    writeFileSync(join(live, 'a.txt'), 'edited\n', 'utf8');
    socket.destroy();
    const res = await late;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error_code).toBe('handoff_stage_superseded');
    expect(readFileSync(join(live, 'a.txt'), 'utf8')).toBe('edited\n');
    expect(d.where(3).state).toBe('found');
  });

  test('a relay home that was copied or is reached by another path never leads back to the old folder', () => {
    const d = makeDestination();
    const first = d.visit('ho_first', 2);
    expect(stageHandoffWorkspace(d.opts('ho_second', 3)).ok).toBe(true);
    const copy = { GBRAIN_HOME: d.env.GBRAIN_HOME + '-copy' };
    cpSync(d.env.GBRAIN_HOME, copy.GBRAIN_HOME, { recursive: true });
    const copied = resolveHandoffWorktreeDir('sess_stay', copy);
    expect(resolveSessionWorktree('sess_stay', 2, copy)).toEqual({ state: 'found', dir: realpathSync(copied.worktreeDir) });
    expect(abortHandoffWorkspace({ sessionId: 'sess_stay', handoffId: 'ho_second', env: copy }).removed).toBe(true);
    expect(d.folders()).toEqual(['sess_stay', 'sess_stay.epoch-3']);
    expect(readdirSync(copied.worktreeRoot).filter((n) => !n.startsWith('.'))).toEqual(['sess_stay']);

    const link = { GBRAIN_HOME: d.env.GBRAIN_HOME + '-link' };
    symlinkSync(d.env.GBRAIN_HOME, link.GBRAIN_HOME);
    expect(resolveSessionWorktree('sess_stay', 2, link)).toEqual({ state: 'found', dir: realpathSync(first) });
    rmSync(copied.worktreeDir, { recursive: true, force: true });
    expect(resolveSessionWorktree('sess_stay', 2, copy)).toEqual({ state: 'missing' });
  });

  test('a handed-off session is refused, not sent to the registered checkout, when its record or folder is gone', () => {
    const d = makeDestination();
    expect(d.where(1)).toEqual({ state: 'registered' });
    const first = d.visit('ho_first', 2);
    expect(d.where(3)).toEqual({ state: 'missing' });
    rmSync(first, { recursive: true, force: true });
    symlinkSync(d.repo, first);
    expect(d.where(2)).toEqual({ state: 'missing' });
    writeFileSync(d.ownerMarkerPath, '{', 'utf8');
    expect(d.where(2)).toEqual({ state: 'missing' });
    rmSync(d.ownerMarkerPath);
    expect(d.where(2)).toEqual({ state: 'missing' });

    // transcript_only works in the registered checkout; older versions recorded its path.
    expect(stageHandoffWorkspace(d.opts('ho_talk', 4, { transport: 'transcript_only' })).ok).toBe(true);
    const marker = markWorktreeActivated({ sessionId: 'sess_stay', handoffId: 'ho_talk', toEpoch: 4, nativeSessionId: 'nat', activationReceiptId: 'act', env: d.env })!;
    expect(d.where(4)).toEqual({ state: 'registered' });
    writeWorktreeOwnerMarker({ ...marker, worktree_dir: d.repo }, d.env);
    expect(d.where(4)).toEqual({ state: 'registered' });
  });
});

describe('session_start refuses workspace options its target cannot apply', () => {
  function setup() {
    const store = openRelayV2Store({ dbPath: join(makeTmpDir('gbrain-rv2-wsopt-'), 'relay-v2.sqlite') });
    cleanups.push(() => store.close());
    const { grant } = issueRelayV2Grant(store, { principal_id: 'alice-example', label: 'ctrl-wsopt', role: 'controller', require_route: 'loopback' });
    const start = (args: Record<string, unknown>, driverBridges?: Map<string, RelayV2DriverExecutionBridge>) =>
      executeRelayV2Tool({ store, grant, toolName: 'session_start', args: { prompt: 'hello', ...args }, driverBridges });
    const sessions = () => (store.prepareStatement('SELECT count(*) AS n FROM relay_v2_sessions').get() as { n: number }).n;
    return { store, start, sessions };
  }

  test('a worker target names each option, says how to register the folder, and starts nothing; the handle alone starts', async () => {
    const { store, start, sessions } = setup();
    const worker = issueRelayV2Grant(store, { principal_id: 'worker-opt', label: 'w', role: 'worker', bound_target_id: 'worker-opt', max_isolation_level: 'same_uid_advisory', worker_trust_tier: 'standard' });
    store.upsertTarget({
      target_id: 'worker-opt', grant_id: worker.grant.grant_id, label: 'Worker', kind: 'local_host', isolation_level: 'same_uid_advisory', trust_tier: 'standard',
      can_enforce_approvals: false, allowed_workspace_roots: [], worker_incarnation_id: 'inc-1', drivers: [{ driver_id: 'acp-stdio:codex', harness_id: 'codex' }], harnesses: ['codex'], transport: 'worker_pull', status: 'online',
    });
    const cases: Array<[string, Record<string, unknown>]> = [['branch', { branch: 'feature-example' }], ['rel_subdir', { rel_subdir: 'packages/api' }], ['worktree', { worktree: true }], ['branch, worktree', { branch: 'b', worktree: true }]];
    for (const [names, options] of cases) {
      const res = await start({ harness: 'codex', target_id: 'worker-opt', workspace: { repo_handle: 'my-app', ...options }, idempotency_key: 'opt ' + names });
      expect(res.httpStatus).toBe(400);
      expect(res.error).toMatchObject({ code: 'target_capability_unsupported' });
      const message = String((res.error as { message: string }).message);
      expect(message).toContain(`workspace ${names};`);
      expect(message).toContain('gbrain relay worker repo add');
    }
    expect(sessions()).toBe(0);
    const plain = await start({ harness: 'codex', target_id: 'worker-opt', workspace: { repo_handle: 'my-app', branch: '', rel_subdir: '', worktree: false }, idempotency_key: 'plain' });
    expect(plain.ok).toBe(true);
    expect(store.getSession(String(plain.data!.session_id))?.workspace_handle).toBe('my-app');
  });

  test('an in-process driver still gets branch and folder, and refuses only the worktree nobody makes', async () => {
    const { store, start, sessions } = setup();
    const bridge = await createLocalDriverBridge({ store, driver: new MockDriver(), target_id: 'mock-opt' });
    cleanups.push(() => bridge.close());
    const bridges = new Map([['mock-opt', bridge]]);
    const refused = await start({ harness: 'mock', target_id: 'mock-opt', workspace: { branch: 'b', worktree: true }, idempotency_key: 'w' }, bridges);
    expect(String((refused.error as { message: string }).message)).toContain('workspace worktree;');
    expect(sessions()).toBe(0);
    const ok = await start({ harness: 'mock', target_id: 'mock-opt', workspace: { repo_handle: 'my-app', branch: 'b', rel_subdir: 'packages/api' }, idempotency_key: 'ok' }, bridges);
    expect(ok.ok).toBe(true);
  });
});
