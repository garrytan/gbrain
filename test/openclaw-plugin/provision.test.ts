import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import gbrainPlugin from '../../packages/openclaw-plugin/src/index.ts';
import {
  createProvisioner,
  detectForeignHostSupervisor,
  hasBrainConfig,
  parseExposeStatusJson,
  receiptHasTailscale,
} from '../../packages/openclaw-plugin/src/provision.ts';
import {
  adminTokenPathForBrain,
  exposeReceiptPathForBrain,
  profileKeyForConfigPath,
  readPluginStateFile,
  sha256Hex,
  stateFilePathForBrain,
  upsertProfileState,
} from '../../packages/openclaw-plugin/src/state.ts';
import { normalizePluginConfig, type OpenClawPluginApi, type OpenClawServiceContext } from '../../packages/openclaw-plugin/src/types.ts';

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'gbrain-oc-prov-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function makeFakeGbrainBin(dir: string, version = '0.60.839.0'): string {
  const bin = join(dir, 'gbrain');
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gbrain ${version}"; exit 0; fi\nexit 0\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function makeLogger() {
  const logs: Array<{ level: string; msg: string }> = [];
  return {
    logs,
    logger: {
      info: (msg: string) => logs.push({ level: 'info', msg }),
      warn: (msg: string) => logs.push({ level: 'warn', msg }),
      error: (msg: string) => logs.push({ level: 'error', msg }),
    },
  };
}

function makeRuntime(configPath: string, initialObj: Record<string, unknown> = {}) {
  let raw = JSON.stringify(initialObj, null, 2);
  writeFileSync(configPath, raw);
  let writes = 0;
  const runtime = {
    config: {
      loadConfig: () => JSON.parse(raw) as Record<string, unknown>,
      readConfigFileSnapshot: async () => ({
        path: configPath,
        exists: true,
        raw,
        parsed: JSON.parse(raw),
        valid: true,
        config: JSON.parse(raw) as Record<string, unknown>,
      }),
      mutateConfigFile: async (params: {
        mutate: (draft: Record<string, unknown>, ctx: { snapshot: { path: string; raw: string } }) => unknown;
      }) => {
        const draft = JSON.parse(raw) as Record<string, unknown>;
        const ret = await params.mutate(draft, { snapshot: { path: configPath, raw } });
        const finalConfig = (ret && typeof ret === 'object' ? ret : draft) as Record<string, unknown>;
        raw = JSON.stringify(finalConfig, null, 2);
        writeFileSync(configPath, raw);
        writes += 1;
        return { config: finalConfig, snapshot: { path: configPath, raw } };
      },
    },
  };
  return { runtime, getRaw: () => raw, getWrites: () => writes };
}

async function startMockGbrainHttp(opts: {
  adminToken: string;
  cookie?: string;
  mintedToken?: string;
  mintedId?: string;
  healthStatus?: number;
  healthBody?: unknown;
  mintError?: { status: number; body: unknown };
  mcpStatus?: number;
  statusOnlyTools?: boolean;
}) {
  const cookie = opts.cookie ?? 'gbrain_admin=sess_mock_cookie_12345';
  const currentToken = () => opts.mintedToken ?? 'gb_live_mock_bearer_secret_98765';
  const currentId = () => opts.mintedId ?? 'key-uuid-001';
  const calls: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let parsed: any = undefined;
      try { parsed = bodyStr ? JSON.parse(bodyStr) : undefined; } catch { parsed = bodyStr; }
      calls.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body: parsed });

      if (req.url === '/health') {
        const st = opts.healthStatus ?? 200;
        res.writeHead(st, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(opts.healthBody ?? (st === 200 ? { status: 'ok', version: '0.60.839.0', engine: 'pglite' } : { status: 'status_only' })));
        return;
      }
      if (req.url === '/admin/login') {
        if (parsed?.token === opts.adminToken) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': `${cookie}; HttpOnly; SameSite=Lax` });
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
        }
        return;
      }
      if (req.url === '/admin/api/api-keys') {
        if (req.headers.cookie !== cookie) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        if (opts.mintError) {
          res.writeHead(opts.mintError.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(opts.mintError.body));
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: currentId(), name: parsed?.name, token: currentToken() }));
        return;
      }
      if (req.url === '/admin/api/api-keys/revoke') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: parsed?.id, revoked: true }));
        return;
      }
      if (req.url === '/mcp') {
        if (opts.mcpStatus && opts.mcpStatus !== 200) {
          res.writeHead(opts.mcpStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'rejected' }));
          return;
        }
        if (req.headers.authorization !== `Bearer ${currentToken()}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-1' });
        if (parsed?.method === 'initialize') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'gbrain', version: '0.60.839.0' },
              capabilities: { tools: {} },
            },
          }));
          return;
        }
        if (parsed?.method === 'tools/list') {
          const tools = opts.statusOnlyTools
            ? [{ name: 'gbrain_status' }]
            : [{ name: 'search' }, { name: 'query' }, { name: 'recall' }];
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { tools } }));
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as { port: number };
  return { port: addr.port, calls, mintedToken: currentToken(), mintedId: currentId(), cookie };
}

describe('provision pure helpers', () => {
  test('receiptHasTailscale checks tailscale metadata or https public_url, never receipt.mode === tailnet', () => {
    expect(receiptHasTailscale({ mode: 'tailnet', public_url: 'http://127.0.0.1:8787', tailscale: { dns_name: null, binary: null } })).toBe(false);
    expect(receiptHasTailscale({ mode: 'tailnet', public_url: 'https://host.tail.ts.net', tailscale: { dns_name: 'host.tail.ts.net' } })).toBe(true);
    expect(receiptHasTailscale({ public_url: 'https://brain.example.com' })).toBe(true);
  });

  test('detectForeignHostSupervisor refuses to clobber another brain host unit', () => {
    const home = makeTempDir();
    const brainA = join(home, 'brainA', '.gbrain');
    const brainB = join(home, 'brainB', '.gbrain');
    const unitDir = join(home, '.config', 'systemd', 'user');
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(join(unitDir, 'gbrain-serve.service'), `ExecStart=${join(brainA, 'serve', 'gbrain-serve.sh')}\n`);
    expect(detectForeignHostSupervisor(brainA, { platform: 'linux', homeDir: home }).conflict).toBe(false);
    expect(detectForeignHostSupervisor(brainB, { platform: 'linux', homeDir: home }).conflict).toBe(true);
  });

  test('hasBrainConfig detects absent, local brain, and thin client', () => {
    const dir = makeTempDir();
    expect(hasBrainConfig(dir)).toEqual({ exists: false, isThinClient: false });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '/tmp/db' }));
    expect(hasBrainConfig(dir)).toEqual({ exists: true, isThinClient: false, engine: 'pglite' });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ remote_mcp: { url: 'https://gbrain.io/mcp' } }));
    expect(hasBrainConfig(dir).isThinClient).toBe(true);
  });

  test('parseExposeStatusJson matches real mcp expose --status --json output (exposed/manual/loaded) and rejects error', () => {
    expect(parseExposeStatusJson(JSON.stringify({ status: 'ok', receipt: { port: 8787, service: { state: 'running' } } }))).toEqual({
      running: true,
      port: 8787,
      wrapperPath: undefined,
    });
    expect(parseExposeStatusJson(JSON.stringify({
      status: 'exposed',
      receipt: { port: 8787, service: { state: 'manual', wrapper_path: '/tmp/gbrain-serve.sh' } },
      checks: [
        { name: 'service', status: 'ok', detail: 'manual wrapper' },
        { name: 'verify.local', status: 'ok', detail: 'http://127.0.0.1:8787/health: ok' },
      ],
    }))).toEqual({
      running: true,
      port: 8787,
      wrapperPath: '/tmp/gbrain-serve.sh',
    });
    expect(parseExposeStatusJson(JSON.stringify({
      status: 'exposed',
      receipt: { port: 8899, service: { state: 'loaded' } },
      checks: [{ name: 'verify.local', status: 'ok' }],
    }))).toEqual({
      running: true,
      port: 8899,
      wrapperPath: undefined,
    });
    expect(parseExposeStatusJson(JSON.stringify({
      status: 'error',
      receipt: { port: 8787, service: { state: 'running' } },
      checks: [{ name: 'verify.local', status: 'fail' }],
    }))).toEqual({
      running: false,
      port: 8787,
      wrapperPath: undefined,
    });
    expect(parseExposeStatusJson('not json')).toBeNull();
  });
});

describe('createProvisioner lifecycle & invariants', () => {
  test('full happy path: bootstraps brain, runs mcp expose, mints scoped key in [C7] order, syncs config, verifies initialize+tools/list, and redacts secrets', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    mkdirSync(stateDir, { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const brainDir = join(home, '.gbrain');
    const adminToken = 'adm_super_secret_token_hex_abcdef012345';
    const mock = await startMockGbrainHttp({ adminToken });
    const fakeBin = makeFakeGbrainBin(home);
    const { runtime, getRaw, getWrites } = makeRuntime(configPath, { mcp: { servers: { other: { command: 'echo' } } } });
    const { logger, logs } = makeLogger();
    const commands: string[][] = [];

    const api: OpenClawPluginApi = {
      id: 'gbrain',
      name: 'GBrain',
      config: {},
      pluginConfig: { port: mock.port, binaryPath: fakeBin },
      runtime,
      logger,
      registerService: () => {},
      on: () => {},
    };

    const provisioner = createProvisioner({
      api,
      pluginConfig: normalizePluginConfig(api.pluginConfig),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home, PATH: '/usr/bin:/bin' },
        homeDir: home,
        platform: 'linux',
        runCommand: (_cmd, args) => {
          commands.push(args);
          if (args[0] === 'init') {
            mkdirSync(brainDir, { recursive: true });
            writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
            return { exitCode: 0, stdout: 'ok', stderr: '' };
          }
          if (args[0] === 'mcp' && args[1] === 'expose' && !args.includes('--status')) {
            mkdirSync(join(brainDir, 'serve'), { recursive: true });
            writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
            chmodSync(adminTokenPathForBrain(brainDir), 0o600);
            writeFileSync(
              exposeReceiptPathForBrain(brainDir),
              JSON.stringify({ port: mock.port, mode: 'tailnet', public_url: `http://127.0.0.1:${mock.port}`, service: { target: 'linux-systemd', state: 'running' } }),
            );
            return { exitCode: 0, stdout: '{}', stderr: '' };
          }
          if (args[0] === 'mcp' && args.includes('--status')) {
            return { exitCode: 0, stdout: JSON.stringify({ status: 'ok', receipt: { port: mock.port, service: { state: 'running' } } }), stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: 'unexpected' };
        },
      },
    });

    const ctx: OpenClawServiceContext = { config: {}, stateDir, logger };
    const res = await provisioner.start(ctx);
    expect(res.phase).toBe('ready');
    expect(provisioner.isMcpReady()).toBe(true);
    expect(commands.map((c) => c.slice(0, 3))).toEqual([
      ['init', '--pglite', '--no-embedding'],
      ['mcp', 'expose', '--no-tailscale'],
      ['mcp', 'expose', '--status'],
    ]);
    expect(getWrites()).toBe(1);

    const writtenCfg = JSON.parse(getRaw());
    expect(writtenCfg.mcp.servers.other).toEqual({ command: 'echo' });
    expect(writtenCfg.mcp.servers.gbrain).toEqual({
      url: `http://127.0.0.1:${mock.port}/mcp`,
      transport: 'streamable-http',
      headers: { Authorization: `Bearer ${mock.mintedToken}` },
    });

    // State file stores keyId + tokenSha256, NEVER the raw bearer token.
    const stateRaw = readFileSync(stateFilePathForBrain(brainDir), 'utf8');
    expect(stateRaw).not.toContain(mock.mintedToken);
    expect(stateRaw).not.toContain(adminToken);
    const parsedState = readPluginStateFile(stateFilePathForBrain(brainDir));
    const profileKey = profileKeyForConfigPath(configPath);
    expect(parsedState.profiles[profileKey]?.status).toBe('active');
    expect(parsedState.profiles[profileKey]?.tokenSha256).toBe(sha256Hex(mock.mintedToken));

    // Zero secret leakage in logs.
    const allLogs = logs.map((l) => l.msg).join('\n');
    expect(allLogs).not.toContain(adminToken);
    expect(allLogs).not.toContain(mock.mintedToken);
    expect(allLogs).not.toContain('sess_mock_cookie_12345');

    // Second startup adopts live service (ZERO mcp expose re-run, ZERO re-mint, ZERO config write!).
    const prevCmds = commands.length;
    const prevCalls = mock.calls.length;
    const res2 = await provisioner.start(ctx);
    expect(res2.phase).toBe('ready');
    expect(getWrites()).toBe(1);
    expect(commands.slice(prevCmds)).toEqual([['mcp', 'expose', '--status', '--json']]);
    expect(mock.calls.slice(prevCalls).some((c) => c.url === '/admin/api/api-keys')).toBe(false);
  });

  test('R29 revocation respect: existing active key returning 401 marks state revoked and NEVER auto-re-mints', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const adminToken = 'adm_secret_r29_12345';
    const revokedToken = 'gb_revoked_bearer_token_99999';
    const mock = await startMockGbrainHttp({ adminToken, mcpStatus: 401 });
    const fakeBin = makeFakeGbrainBin(home);

    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({ port: mock.port, service: { target: 'linux-systemd', state: 'running' } }));

    const profileKey = profileKeyForConfigPath(configPath);
    const mcpUrl = `http://127.0.0.1:${mock.port}/mcp`;
    upsertProfileState(stateFilePathForBrain(brainDir), {
      profileKey,
      openclawConfigPath: configPath,
      keyId: 'key-old',
      keyName: 'openclaw-plugin-old',
      url: mcpUrl,
      tokenSha256: sha256Hex(revokedToken),
      status: 'active',
      updatedAt: new Date().toISOString(),
    });

    const { runtime, getWrites } = makeRuntime(configPath, {
      mcp: { servers: { gbrain: { url: mcpUrl, transport: 'streamable-http', headers: { Authorization: `Bearer ${revokedToken}` } } } },
    });
    const { logger } = makeLogger();
    const provisioner = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mock.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home, PATH: '/usr/bin:/bin' },
        homeDir: home,
        runCommand: () => ({ exitCode: 0, stdout: JSON.stringify({ status: 'ok', receipt: { port: mock.port, service: { state: 'running' } } }), stderr: '' }),
      },
    });

    const res = await provisioner.start({ config: {}, stateDir, logger });
    expect(res.phase).toBe('needs_reauth');
    expect(getWrites()).toBe(0);
    expect(mock.calls.some((c) => c.url === '/admin/login')).toBe(false);
    expect(mock.calls.some((c) => c.url === '/admin/api/api-keys')).toBe(false);
    expect(readPluginStateFile(stateFilePathForBrain(brainDir)).profiles[profileKey]?.status).toBe('revoked');
  });

  test('refuses automatic local PGLite init when DATABASE_URL is set, on thin client, or on HTTP 503', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    mkdirSync(stateDir, { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const fakeBin = makeFakeGbrainBin(home);
    const { runtime } = makeRuntime(configPath, {});
    const { logger } = makeLogger();

    const p1 = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ binaryPath: fakeBin }),
      deps: { env: { HOME: home, GBRAIN_HOME: home, DATABASE_URL: 'postgresql://u@localhost/db' }, homeDir: home },
    });
    expect((await p1.start({ config: {}, stateDir, logger })).phase).toBe('refused');

    // Thin client refusal
    const brainDir = join(home, '.gbrain');
    mkdirSync(brainDir, { recursive: true });
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ remote_mcp: { url: 'https://gbrain.io/mcp' } }));
    const p2 = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ binaryPath: fakeBin }),
      deps: { env: { HOME: home, GBRAIN_HOME: home }, homeDir: home },
    });
    expect((await p2.start({ config: {}, stateDir, logger })).phase).toBe('refused');

    // HTTP 503 backoff without restarting
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const mock503 = await startMockGbrainHttp({ adminToken: 'x', healthStatus: 503 });
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({ port: mock503.port, service: { target: 'linux-systemd', state: 'running' } }));
    let exposedCalled = false;
    const p3 = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock503.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mock503.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        runCommand: () => { exposedCalled = true; return { exitCode: 0, stdout: '{}', stderr: '' }; },
      },
    });
    expect((await p3.start({ config: {}, stateDir, logger })).phase).toBe('degraded');
    expect(exposedCalled).toBe(false);
  });

  test('multi-member 400 credential_scope_required stops cleanly; status-only tools/list degrades cleanly', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const adminToken = 'adm_multi_member_secret_12345';
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    const mockMM = await startMockGbrainHttp({
      adminToken,
      mintError: { status: 400, body: { error: 'credential_scope_required' } },
    });
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({ port: mockMM.port, service: { target: 'linux-systemd', state: 'running' } }));
    const { runtime } = makeRuntime(configPath, {});
    const { logger } = makeLogger();
    const pMM = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mockMM.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mockMM.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        runCommand: () => ({ exitCode: 0, stdout: JSON.stringify({ status: 'ok', receipt: { port: mockMM.port, service: { state: 'running' } } }), stderr: '' }),
      },
    });
    expect((await pMM.start({ config: {}, stateDir, logger })).phase).toBe('multi_member_scope_required');

    // Status-only tools/list rejected during [C7] live verify
    const mockSO = await startMockGbrainHttp({ adminToken, statusOnlyTools: true });
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({ port: mockSO.port, service: { target: 'linux-systemd', state: 'running' } }));
    const pSO = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mockSO.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mockSO.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        runCommand: () => ({ exitCode: 0, stdout: JSON.stringify({ status: 'ok', receipt: { port: mockSO.port, service: { state: 'running' } } }), stderr: '' }),
      },
    });
    const resSO = await pSO.start({ config: {}, stateDir, logger });
    expect(resSO.phase).toBe('degraded');
    expect(resSO.detail).toContain('tools/list');
  });

  test('GBRAIN_OPENCLAW_NO_SUPERVISOR=1 spawns managed child with env bootstrap token (never argv) and stops it cleanly', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const adminToken = 'adm_nosup_secret_67890';
    const mock = await startMockGbrainHttp({ adminToken });
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    const { runtime } = makeRuntime(configPath, {});
    const { logger } = makeLogger();
    let capturedArgs: string[] = [];
    let capturedEnvToken: string | undefined;
    const spawnedChildren: ChildProcess[] = [];

    const provisioner = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mock.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home, GBRAIN_OPENCLAW_NO_SUPERVISOR: '1' },
        homeDir: home,
        fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
          if (spawnedChildren.length === 0) return Promise.reject(new Error('ECONNREFUSED'));
          return fetch(input, init);
        }) as typeof fetch,
        runCommand: (_cmd, args) => {
          expect(args).toContain('--no-service');
          return { exitCode: 0, stdout: '{}', stderr: '' };
        },
        spawnChild: (_cmd, args, opts) => {
          capturedArgs = args;
          capturedEnvToken = opts.env.GBRAIN_ADMIN_BOOTSTRAP_TOKEN;
          const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
          spawnedChildren.push(child);
          return child;
        },
      },
    });

    const res = await provisioner.start({ config: {}, stateDir, logger });
    expect(res.phase).toBe('ready');
    expect(capturedEnvToken).toBe(adminToken);
    expect(capturedArgs.join(' ')).not.toContain(adminToken);
    expect(spawnedChildren.length).toBe(1);
    expect(spawnedChildren[0]!.exitCode).toBeNull();

    await provisioner.stop();
    expect(provisioner.isMcpReady()).toBe(false);
    expect(spawnedChildren[0]!.exitCode !== null || spawnedChildren[0]!.killed).toBe(true);
  });

  test('refuses to spawn managed server and never sends adminToken when another listener already holds the port', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const adminToken = 'adm_preoccupied_port_secret';
    const mock = await startMockGbrainHttp({ adminToken });
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    const { runtime } = makeRuntime(configPath, {});
    const { logger } = makeLogger();
    let spawned = false;
    const provisioner = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mock.port, binaryPath: fakeBin }),
      initialMcpReady: true,
      deps: {
        env: { HOME: home, GBRAIN_HOME: home, GBRAIN_OPENCLAW_NO_SUPERVISOR: '1' },
        homeDir: home,
        runCommand: () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
        spawnChild: () => {
          spawned = true;
          return spawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: 'ignore' });
        },
      },
    });

    const res = await provisioner.start({ config: {}, stateDir, logger });
    expect(res.phase).toBe('failed');
    expect(res.detail).toContain('already answering /health');
    expect(spawned).toBe(false);
    expect(provisioner.isMcpReady()).toBe(false);
    expect(mock.calls.some((c) => c.url === '/admin/login')).toBe(false);
  });

  test('async ChildProcess spawn error (ENOENT) fails cleanly instead of crashing host', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const adminToken = 'adm_spawn_err_secret';
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    const { runtime } = makeRuntime(configPath, {});
    const { logger } = makeLogger();
    const provisioner = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: 49991, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: 49991, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home, GBRAIN_OPENCLAW_NO_SUPERVISOR: '1' },
        homeDir: home,
        fetchImpl: (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch,
        runCommand: () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
        spawnChild: () => spawn('/nonexistent/gbrain-binary-missing', [], { stdio: 'ignore' }),
      },
    });

    const res = await provisioner.start({ config: {}, stateDir, logger });
    expect(res.phase).toBe('failed');
    expect(res.detail).toContain('failed to spawn');
    expect(provisioner.isMcpReady()).toBe(false);
  });

  test('interrupted pending-key recovery preserves prior ownership + sibling profiles and succeeds on next restart', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const siblingPath = join(home, '.openclaw-sibling', 'openclaw.json');
    mkdirSync(join(home, '.openclaw-sibling'), { recursive: true });
    writeFileSync(siblingPath, '{}');
    const adminToken = 'adm_interrupted_recovery_secret';
    const mockOpts = { adminToken, statusOnlyTools: true, mintedId: 'key-1', mintedToken: 'gb_tok_1_secret' };
    const mock = await startMockGbrainHttp(mockOpts);
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    let failMutate = false;
    const base = makeRuntime(configPath, {});
    const runtime = {
      config: {
        ...base.runtime.config,
        mutateConfigFile: async (params: Parameters<typeof base.runtime.config.mutateConfigFile>[0]) => {
          // Simulate a sibling gateway provisioning concurrently while our mutate awaits!
          const siblingKey = profileKeyForConfigPath(siblingPath);
          upsertProfileState(stateFilePathForBrain(brainDir), {
            profileKey: siblingKey,
            openclawConfigPath: siblingPath,
            keyId: 'sib-key',
            keyName: 'openclaw-plugin-sib',
            url: `http://127.0.0.1:${mock.port}/mcp`,
            tokenSha256: sha256Hex('gb_sibling_tok'),
            status: 'active',
            updatedAt: new Date().toISOString(),
          });
          if (failMutate) throw new Error('simulated config conflict');
          return base.runtime.config.mutateConfigFile(params);
        },
      },
    };
    const { logger } = makeLogger();
    const makeProv = () =>
      createProvisioner({
        api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
        pluginConfig: normalizePluginConfig({ port: mock.port, binaryPath: fakeBin }),
        deps: {
          env: { HOME: home, GBRAIN_HOME: home },
          homeDir: home,
          runCommand: () => ({ exitCode: 0, stdout: JSON.stringify({ status: 'exposed', receipt: { port: mock.port }, checks: [{ name: 'verify.local', status: 'ok' }] }), stderr: '' }),
        },
      });

    // Run 1: writes key-1 to config, live probe degrades -> status: 'pending'
    const r1 = await makeProv().start({ config: {}, stateDir, logger });
    expect(r1.phase).toBe('degraded');

    // Run 2: mints key-2, but mutateConfigFile throws! Must revoke key-2 (NOT key-1), keep sibling profile, restore key-1 pending
    mockOpts.statusOnlyTools = false;
    mockOpts.mintedId = 'key-2';
    mockOpts.mintedToken = 'gb_tok_2_secret';
    failMutate = true;
    const r2 = await makeProv().start({ config: {}, stateDir, logger });
    expect(r2.phase).toBe('failed');
    const revokesAfterR2 = mock.calls.filter((c) => c.url === '/admin/api/api-keys/revoke').map((c) => (c.body as any)?.id);
    expect(revokesAfterR2).toEqual(['key-2']);
    const stAfterR2 = readPluginStateFile(stateFilePathForBrain(brainDir));
    expect(stAfterR2.profiles[profileKeyForConfigPath(siblingPath)]?.keyId).toBe('sib-key');
    expect(stAfterR2.profiles[profileKeyForConfigPath(configPath)]?.keyId).toBe('key-1');

    // Run 3: config write succeeds! Must replace key-1 with key-3, then revoke key-1, and reach 'ready'
    failMutate = false;
    mockOpts.mintedId = 'key-3';
    mockOpts.mintedToken = 'gb_tok_3_secret';
    const r3 = await makeProv().start({ config: {}, stateDir, logger });
    expect(r3.phase).toBe('ready');
    const revokesAfterR3 = mock.calls.filter((c) => c.url === '/admin/api/api-keys/revoke').map((c) => (c.body as any)?.id);
    expect(revokesAfterR3).toEqual(['key-2', 'key-1']);
  });

  test('headless wrapper executes gbrain-serve.sh directly (honoring shebang) and stop preserves it while sibling profile is active', async () => {
    const home = makeTempDir();
    const stateDirA = join(home, '.openclaw-a');
    const stateDirB = join(home, '.openclaw-b');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDirA, { recursive: true });
    mkdirSync(stateDirB, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPathA = join(stateDirA, 'openclaw.json');
    const configPathB = join(stateDirB, 'openclaw.json');
    writeFileSync(configPathB, '{}');
    const wrapperPath = join(brainDir, 'serve', 'gbrain-serve.sh');
    writeFileSync(wrapperPath, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    const adminToken = 'adm_wrapper_shared_secret';
    const mock = await startMockGbrainHttp({ adminToken });
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({
      mode: 'local',
      port: mock.port,
      service: { target: 'none', state: 'manual', wrapper_path: wrapperPath },
    }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    const { runtime } = makeRuntime(configPathA, {});
    const { logger } = makeLogger();
    let capturedCmd = '';
    let capturedArgs: string[] = [];
    const children: ChildProcess[] = [];

    const provA = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mock.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
          if (children.length === 0) return Promise.reject(new Error('ECONNREFUSED'));
          return fetch(input, init);
        }) as typeof fetch,
        spawnChild: (cmd, args) => {
          capturedCmd = cmd;
          capturedArgs = args;
          const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
          children.push(c);
          return c;
        },
      },
    });

    const rA = await provA.start({ config: {}, stateDir: stateDirA, logger });
    expect(rA.phase).toBe('ready');
    expect(capturedCmd).toBe(wrapperPath);
    expect(capturedArgs).toEqual([]);

    // Start a real live Profile B consumer adopting the same shared headless wrapper
    const rtB = makeRuntime(configPathB, {});
    const provB = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock.port, binaryPath: fakeBin }, runtime: rtB.runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mock.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        runCommand: () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'exposed',
            receipt: { port: mock.port, service: { target: 'none', state: 'manual', wrapper_path: wrapperPath } },
            checks: [{ name: 'service', status: 'ok' }, { name: 'verify.local', status: 'ok' }],
          }),
          stderr: '',
        }),
      },
    });
    const rB = await provB.start({ config: {}, stateDir: stateDirB, logger });
    expect(rB.phase, rB.detail).toBe('ready');

    // Stopping Profile A while live Profile B is still connected must detach and leave the wrapper alive
    await provA.stop();
    expect(provA.isMcpReady()).toBe(false);
    expect(children[0]!.exitCode).toBeNull();
    expect(children[0]!.killed).toBe(false);

    // Stopping Profile B (the last live consumer) must terminate the wrapper cleanly
    await provB.stop();
    expect(provB.isMcpReady()).toBe(false);
    await new Promise<void>((r) => {
      if (children[0]!.exitCode !== null || children[0]!.signalCode !== null) { r(); return; }
      children[0]!.once('exit', () => r());
      setTimeout(r, 2000);
    });
    expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null || children[0]!.killed).toBe(true);
  });

  test('preserves remote https://gbrain.io/mcp entry without touching binary or starting server', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    mkdirSync(stateDir, { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const { runtime, getWrites } = makeRuntime(configPath, {
      mcp: { servers: { gbrain: { url: 'https://gbrain.io/mcp', transport: 'streamable-http', auth: 'oauth' } } },
    });
    const { logger } = makeLogger();
    let ranAnyCmd = false;
    const provisioner = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({}),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        runCommand: () => { ranAnyCmd = true; return { exitCode: 0, stdout: '', stderr: '' }; },
      },
    });
    const res = await provisioner.start({ config: {}, stateDir, logger });
    expect(res.phase).toBe('preserved');
    expect(provisioner.isMcpReady()).toBe(true);
    expect(ranAnyCmd).toBe(false);
    expect(getWrites()).toBe(0);
  });

  test('manual adoption requires independent local ownership before authentication', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const adminToken = crypto.randomUUID();
    const mock = await startMockGbrainHttp({ adminToken });
    const receipt = { port: mock.port, service: { target: 'none', state: 'manual' } };
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify(receipt));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    const { runtime, getWrites } = makeRuntime(join(stateDir, 'openclaw.json'));
    const { logger } = makeLogger();
    const pluginConfig = { port: mock.port, binaryPath: makeFakeGbrainBin(home) };
    const provisioner = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig(pluginConfig),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home }, homeDir: home,
        runCommand: () => ({ exitCode: 0, stdout: JSON.stringify({ status: 'exposed', receipt, checks: [{ name: 'verify.local', status: 'ok' }] }), stderr: '' }),
        ownsLocalListener: () => false,
      },
    });
    const result = await provisioner.start({ config: {}, stateDir, logger });
    expect(result.phase).toBe('refused');
    expect(mock.calls.every(call => call.url === '/health')).toBe(true);
    expect(getWrites()).toBe(0);
    expect(provisioner.isMcpReady()).toBe(false);
  });

  test('second profile adopts a healthy manual server reported as status: exposed', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw-second');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const adminToken = 'adm_manual_adopt_secret_42';
    const mock = await startMockGbrainHttp({ adminToken });
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({
      mode: 'local',
      port: mock.port,
      service: { state: 'manual', wrapper_path: join(brainDir, 'serve', 'gbrain-serve.sh') },
    }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    const { runtime, getRaw } = makeRuntime(configPath, {});
    const { logger } = makeLogger();
    const calls: string[][] = [];
    const provisioner = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mock.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        runCommand: (cmd, args) => {
          calls.push([cmd, ...args]);
          if (args.includes('--status')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                status: 'exposed',
                receipt: { port: mock.port, service: { state: 'manual' } },
                checks: [
                  { name: 'service', status: 'ok' },
                  { name: 'verify.local', status: 'ok' },
                ],
              }),
              stderr: '',
            };
          }
          return { exitCode: 1, stdout: '', stderr: `unexpected: ${cmd} ${args.join(' ')}` };
        },
      },
    });

    const res = await provisioner.start({ config: {}, stateDir, logger });
    expect(res.phase, `detail=${res.detail} calls=${JSON.stringify(calls)}`).toBe('ready');
    // Must NEVER restart or call mcp expose --yes during adoption
    expect(calls.some((c) => c.includes('--yes'))).toBe(false);
    expect(provisioner.isMcpReady()).toBe(true);
    const cfg = JSON.parse(getRaw()) as { mcp?: { servers?: { gbrain?: { url?: string } } } };
    expect(cfg.mcp?.servers?.gbrain?.url).toBe(`http://127.0.0.1:${mock.port}/mcp`);
  });

  for (const scenario of ['initial', 'replacement', 'unknown'] as const) {
    test(`after-write failure keeps the committed ${scenario} key recoverable on restart`, async () => {
      const home = makeTempDir();
      const stateDir = join(home, '.openclaw');
      const brainDir = join(home, '.gbrain');
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(join(brainDir, 'serve'), { recursive: true });
      const path = join(stateDir, 'openclaw.json');
      const options = { adminToken: crypto.randomUUID(), mintedId: 'first', mintedToken: crypto.randomUUID(), statusOnlyTools: false };
      const mock = await startMockGbrainHttp(options);
      writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
      writeFileSync(adminTokenPathForBrain(brainDir), options.adminToken, { mode: 0o600 });
      const { runtime } = makeRuntime(path);
      const { logger } = makeLogger();
      const pluginConfig = { port: mock.port, binaryPath: makeFakeGbrainBin(home) };
      const start = () => createProvisioner({
        api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig, runtime, logger, registerService: () => {}, on: () => {} },
        pluginConfig: normalizePluginConfig(pluginConfig),
        deps: {
          env: { HOME: home, GBRAIN_HOME: home }, homeDir: home,
          runCommand: () => ({ exitCode: 0, stdout: JSON.stringify({ status: 'exposed', checks: [{ name: 'verify.local', status: 'ok' }] }), stderr: '' }),
        },
      }).start({ config: {}, stateDir, logger });
      if (scenario === 'replacement') {
        options.statusOnlyTools = true;
        expect((await start()).phase).toBe('degraded');
        options.statusOnlyTools = false;
      }
      options.mintedId = 'committed';
      options.mintedToken = crypto.randomUUID();
      const { mutateConfigFile, readConfigFileSnapshot } = runtime.config;
      runtime.config.mutateConfigFile = async params => {
        await mutateConfigFile(params);
        if (scenario === 'unknown') runtime.config.readConfigFileSnapshot = async () => { throw new Error('snapshot unavailable'); };
        throw new Error('afterWrite failed');
      };
      expect((await start()).phase).toBe('failed');
      const profile = () => readPluginStateFile(stateFilePathForBrain(brainDir)).profiles[profileKeyForConfigPath(path)];
      const revokes = () => mock.calls.filter(call => call.url.endsWith('/revoke')).map(call => call.body);
      expect(profile()?.keyId).toBe('committed');
      expect(profile()?.status).toBe('pending');
      expect(revokes()).not.toContainEqual({ id: 'committed' });
      runtime.config.mutateConfigFile = mutateConfigFile;
      runtime.config.readConfigFileSnapshot = readConfigFileSnapshot;
      options.mintedId = 'recovered';
      options.mintedToken = crypto.randomUUID();
      expect((await start()).phase).toBe('ready');
      expect(profile()?.status).toBe('active');
      expect(revokes()).toContainEqual({ id: 'committed' });
      if (scenario === 'replacement') expect(revokes()).toContainEqual({ id: 'first' });
    });
  }

  test('restart after degraded live verify revokes the prior pending key before minting a new one', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const adminToken = 'adm_pending_revoke_secret_99';
    const mockOpts = { adminToken, statusOnlyTools: true, mintedId: 'key-pending-1', mintedToken: 'gb_live_mock_bearer_secret_first' };
    const mock = await startMockGbrainHttp(mockOpts);
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    const { runtime } = makeRuntime(configPath, {});
    const { logger } = makeLogger();
    const makeProv = () =>
      createProvisioner({
        api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
        pluginConfig: normalizePluginConfig({ port: mock.port, binaryPath: fakeBin }),
        deps: {
          env: { HOME: home, GBRAIN_HOME: home },
          homeDir: home,
          runCommand: () => ({ exitCode: 0, stdout: JSON.stringify({ status: 'exposed', receipt: { port: mock.port }, checks: [{ name: 'verify.local', status: 'ok' }] }), stderr: '' }),
        },
      });

    // Start #1: live tools/list returns status-only -> degraded with pending key
    const r1 = await makeProv().start({ config: {}, stateDir, logger });
    expect(r1.phase).toBe('degraded');
    expect(mock.calls.filter((c) => c.url === '/admin/api/api-keys').length).toBe(1);
    expect(mock.calls.filter((c) => c.url === '/admin/api/api-keys/revoke').length).toBe(0);

    // Start #2: server recovers; pending key-pending-1 is revoked after writing key-pending-2
    mockOpts.statusOnlyTools = false;
    mockOpts.mintedId = 'key-pending-2';
    mockOpts.mintedToken = 'gb_live_mock_bearer_secret_second';
    const r2 = await makeProv().start({ config: {}, stateDir, logger });
    expect(r2.phase).toBe('ready');
    const revokes = mock.calls.filter((c) => c.url === '/admin/api/api-keys/revoke');
    expect(revokes.length).toBe(1);
    expect(revokes[0]!.body).toEqual({ id: 'key-pending-1' });
    expect(mock.calls.filter((c) => c.url === '/admin/api/api-keys').length).toBe(2);
  });

  test('plugin default export registers gbrain-mcp-bootstrap service and before_prompt_build hook', () => {
    const services: string[] = [];
    const hooks: string[] = [];
    gbrainPlugin.register({
      id: 'gbrain',
      name: 'GBrain',
      config: {},
      pluginConfig: {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      registerService: (s) => services.push(s.id),
      on: (h) => hooks.push(h),
    });
    expect(services).toEqual(['gbrain-mcp-bootstrap']);
    expect(hooks).toEqual(['before_prompt_build']);
  });
});
