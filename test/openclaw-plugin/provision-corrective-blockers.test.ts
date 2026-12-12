import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createProvisioner,
  hasBrainConfig,
} from '../../packages/openclaw-plugin/src/provision.ts';
import {
  adminTokenPathForBrain,
  exposeReceiptPathForBrain,
  matchesManagedServerProcess,
  profileKeyForConfigPath,
  readPluginStateFile,
  sha256Hex,
  stateFilePathForBrain,
  upsertProfileState,
} from '../../packages/openclaw-plugin/src/state.ts';
import { normalizePluginConfig } from '../../packages/openclaw-plugin/src/types.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const TSC_BIN = join(REPO_ROOT, 'node_modules/.bin/tsc');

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

function fakePgUrl(user: string, secret: string, db: string): string {
  return ['postgresql://', user, ':', secret, '@127.0.0.1:5432/', db].join('');
}

function makeTempDir(prefix = 'gbrain-oc-corr-'): string {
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
  acceptedTokens?: string[];
  mintedToken?: string;
  mintedId?: string;
  engine?: string;
}) {
  const cookie = 'gbrain_admin=fixture-cookie-01';
  const calls: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
  let mintCount = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let parsed: any = undefined;
      try { parsed = bodyStr ? JSON.parse(bodyStr) : undefined; } catch { parsed = bodyStr; }
      calls.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body: parsed });

      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', version: '0.60.839.0', engine: opts.engine ?? 'pglite' }));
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
        mintCount += 1;
        const id = opts.mintedId ?? `key-minted-${mintCount}`;
        const token = opts.mintedToken ?? `fixture-bearer-minted-${mintCount}`;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id, name: parsed?.name, token }));
        return;
      }
      if (req.url === '/admin/api/api-keys/revoke') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: parsed?.id, revoked: true }));
        return;
      }
      if (req.url === '/mcp') {
        const valid = new Set(opts.acceptedTokens ?? []);
        if (opts.mintedToken) valid.add(opts.mintedToken);
        for (let i = 1; i <= mintCount; i++) valid.add(`fixture-bearer-minted-${i}`);
        const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        if (!valid.has(bearer)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_token' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-fixture-1' });
        if (parsed?.method === 'initialize') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: { protocolVersion: '2025-03-26', serverInfo: { name: 'gbrain', version: '0.60.839.0' }, capabilities: { tools: {} } },
          }));
          return;
        }
        if (parsed?.method === 'tools/list') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { tools: [{ name: 'search' }, { name: 'query' }] } }));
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
  return { port: addr.port, calls };
}

async function getFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 6000, stepMs = 40): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return pred();
}

describe('PR 1 corrective runtime blockers', () => {
  test('Blocker 1a: refuses conflicting ambient DATABASE_URL with an existing PGLite brain (no live DB, no secret leak)', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(brainDir, 'pglite') }));
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({ port: 19991, service: { target: 'none', state: 'manual' } }));

    const syntheticDbUrl = fakePgUrl('fixture-user', 'fixture-pass-xyz', 'unrelated_db');
    const { runtime, getWrites } = makeRuntime(configPath, {});
    const { logger, logs } = makeLogger();
    let ranCommand = false;
    let spawnedChild = false;
    let fetched = false;

    const prov = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: 19991, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: 19991, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home, DATABASE_URL: syntheticDbUrl },
        homeDir: home,
        runCommand: () => { ranCommand = true; return { exitCode: 0, stdout: '', stderr: '' }; },
        spawnChild: () => { spawnedChild = true; throw new Error('should not spawn'); },
        fetchImpl: (async () => { fetched = true; throw new Error('should not fetch'); }) as unknown as typeof fetch,
      },
    });

    const res = await prov.start({ config: {}, stateDir, logger });
    expect(res.phase).toBe('refused');
    expect(prov.isMcpReady()).toBe(false);
    expect(ranCommand).toBe(false);
    expect(spawnedChild).toBe(false);
    expect(fetched).toBe(false);
    expect(getWrites()).toBe(0);
    const combined = [res.detail, ...logs.map((l) => l.msg)].join('\n');
    expect(combined).not.toContain('fixture-pass-xyz');
    expect(combined).not.toContain(syntheticDbUrl);
  });

  test('Blocker 1b: refuses when inferred-pglite brain (database_path only) sees ambient GBRAIN_DATABASE_URL, or when /health engine mismatches', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const fakeBin = makeFakeGbrainBin(home);
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ database_path: join(brainDir, 'pglite') }));
    expect(hasBrainConfig(brainDir).engine).toBe('pglite');

    const { runtime } = makeRuntime(configPath, {});
    const { logger } = makeLogger();
    const provEnv = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: 19992, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: 19992, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home, GBRAIN_DATABASE_URL: fakePgUrl('fixture-user', 'fixture-pw', 'other') },
        homeDir: home,
        runCommand: () => { throw new Error('must refuse before runCommand'); },
      },
    });
    expect((await provEnv.start({ config: {}, stateDir, logger })).phase).toBe('refused');

    // Now no ambient env, but running server reports engine: 'postgres' while config.json intends 'pglite'
    const adminToken = 'fixture-admin-eng-mismatch';
    const mockPg = await startMockGbrainHttp({ adminToken, engine: 'postgres' });
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({ port: mockPg.port, service: { target: 'linux-systemd', state: 'running' } }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    const provEngine = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mockPg.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mockPg.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        runCommand: () => ({ exitCode: 0, stdout: JSON.stringify({ status: 'ok', receipt: { port: mockPg.port, service: { state: 'running' } } }), stderr: '' }),
      },
    });
    const resEng = await provEngine.start({ config: {}, stateDir, logger });
    expect(resEng.phase).toBe('refused');
    expect(provEngine.isMcpReady()).toBe(false);
    expect(mockPg.calls.some((c) => c.url === '/admin/login')).toBe(false);
  });

  test('Blocker 2: recovers from interrupted pending state on disk before openclaw.json commit (without aborting as preserved_custom)', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const adminToken = 'fixture-admin-crash-rec';
    const tokA = 'fixture-tok-committed-a';
    const tokB = 'fixture-tok-uncommitted-b';
    const tokC = 'fixture-tok-recovered-c';
    const mock = await startMockGbrainHttp({ adminToken, mintedId: 'key-c', mintedToken: tokC });
    const fakeBin = makeFakeGbrainBin(home);
    const mcpUrl = `http://127.0.0.1:${mock.port}/mcp`;
    const wrapperPath = join(brainDir, 'serve', 'gbrain-serve.sh');
    writeFileSync(wrapperPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({ port: mock.port, service: { target: 'none', state: 'manual', wrapper_path: wrapperPath } }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    // Exact on-disk state after a crash between persisting pending B and writing openclaw.json:
    // openclaw.json STILL holds token A; state holds pending B with previousTokenSha256 = sha256(A).
    const { runtime, getRaw } = makeRuntime(configPath, {
      mcp: { servers: { gbrain: { url: mcpUrl, transport: 'streamable-http', headers: { Authorization: `Bearer ${tokA}` } } } },
    });
    upsertProfileState(stateFilePathForBrain(brainDir), {
      profileKey: profileKeyForConfigPath(configPath),
      openclawConfigPath: configPath,
      keyId: 'key-b-interrupted',
      keyName: 'openclaw-plugin-crash',
      url: mcpUrl,
      tokenSha256: sha256Hex(tokB),
      previousTokenSha256: sha256Hex(tokA),
      status: 'pending',
      updatedAt: new Date().toISOString(),
    });

    const { logger } = makeLogger();
    let spawned = false;
    const spawnedChildren: ChildProcess[] = [];
    const prov = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mock.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mock.port, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
          if (!spawned) return Promise.reject(new Error('ECONNREFUSED'));
          return fetch(input, init);
        }) as typeof fetch,
        spawnChild: () => {
          spawned = true;
          const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
          spawnedChildren.push(c);
          cleanups.push(() => { try { c.kill('SIGKILL'); } catch {} });
          return c;
        },
      },
    });

    const res = await prov.start({ config: {}, stateDir, logger });
    expect(res.phase, res.detail).toBe('ready');
    expect(spawned).toBe(true);
    const updatedCfg = JSON.parse(getRaw());
    expect(updatedCfg.mcp.servers.gbrain.headers.Authorization).toBe(`Bearer ${tokC}`);
    const st = readPluginStateFile(stateFilePathForBrain(brainDir)).profiles[profileKeyForConfigPath(configPath)];
    expect(st?.status).toBe('active');
    expect(st?.tokenSha256).toBe(sha256Hex(tokC));
    expect(st?.previousTokenSha256).toBeUndefined();
    expect(mock.calls.filter((c) => c.url === '/admin/api/api-keys/revoke').map((c) => (c.body as any)?.id)).toContain('key-b-interrupted');
    await prov.stop();
  });

  test('Blocker 1c & 2b: refuses conflicting ambient Postgres URL without leaking secrets, and preserves operator-owned custom token even with pending state', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const fakeBin = makeFakeGbrainBin(home);

    // 1c: existing postgres brain with config.json database_url vs differing ambient DATABASE_URL
    const fileUrl = fakePgUrl('file-user', 'file-secret-111', 'brain_a');
    const envUrl = fakePgUrl('env-user', 'env-secret-222', 'brain_b');
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'postgres', database_url: fileUrl }));
    const { runtime, getWrites } = makeRuntime(configPath, {});
    const { logger, logs } = makeLogger();
    const provPg = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: 19993, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: 19993, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home, DATABASE_URL: envUrl },
        homeDir: home,
        runCommand: () => { throw new Error('must not run command on DB conflict'); },
      },
    });
    const rPg = await provPg.start({ config: {}, stateDir, logger });
    expect(rPg.phase).toBe('refused');
    expect(getWrites()).toBe(0);
    const outText = [rPg.detail, ...logs.map((l) => l.msg)].join('\n');
    expect(outText).not.toContain('file-secret-111');
    expect(outText).not.toContain('env-secret-222');

    // 2b: pending state with previousTokenSha256 MUST still preserve an unrelated operator-owned token
    const customUrl = 'http://127.0.0.1:19993/mcp';
    const rtCustom = makeRuntime(configPath, {
      mcp: { servers: { gbrain: { url: customUrl, transport: 'streamable-http', headers: { Authorization: 'Bearer operator-custom-tok' } } } },
    });
    upsertProfileState(stateFilePathForBrain(brainDir), {
      profileKey: profileKeyForConfigPath(configPath),
      openclawConfigPath: configPath,
      keyId: 'key-pending-x',
      keyName: 'openclaw-plugin-x',
      url: customUrl,
      tokenSha256: sha256Hex('fixture-tok-b'),
      previousTokenSha256: sha256Hex('fixture-tok-a'),
      status: 'pending',
      updatedAt: new Date().toISOString(),
    });
    const provCustom = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: 19993, binaryPath: fakeBin }, runtime: rtCustom.runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: 19993, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        runCommand: () => { throw new Error('must not run command when operator config preserved'); },
      },
    });
    const rCustom = await provCustom.start({ config: {}, stateDir, logger });
    expect(rCustom.phase).toBe('preserved');
    expect(rtCustom.getWrites()).toBe(0);
  });

  test('Blocker 3: persists moved port URL into active profile so two subsequent restarts stay managed and start the server', async () => {
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const adminToken = 'fixture-admin-port-move';
    const tokA = 'fixture-tok-port-stable';
    const mockOld = await startMockGbrainHttp({ adminToken, acceptedTokens: [tokA], mintedId: 'key-stable', mintedToken: tokA });
    const mockNew = await startMockGbrainHttp({ adminToken, acceptedTokens: [tokA], mintedId: 'key-stable', mintedToken: tokA });
    const fakeBin = makeFakeGbrainBin(home);
    const wrapperPath = join(brainDir, 'serve', 'gbrain-serve.sh');
    writeFileSync(wrapperPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    const oldUrl = `http://127.0.0.1:${mockOld.port}/mcp`;
    const newUrl = `http://127.0.0.1:${mockNew.port}/mcp`;
    const { runtime, getRaw } = makeRuntime(configPath, {
      mcp: { servers: { gbrain: { url: oldUrl, transport: 'streamable-http', headers: { Authorization: `Bearer ${tokA}` } } } },
    });
    upsertProfileState(stateFilePathForBrain(brainDir), {
      profileKey: profileKeyForConfigPath(configPath),
      openclawConfigPath: configPath,
      keyId: 'key-stable',
      keyName: 'openclaw-plugin-port',
      url: oldUrl,
      tokenSha256: sha256Hex(tokA),
      status: 'active',
      updatedAt: new Date().toISOString(),
    });

    // Daemon moves to mockNew.port
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({
      port: mockNew.port,
      service: { target: 'none', state: 'manual', wrapper_path: wrapperPath },
    }));

    const runBoot = async () => {
      const { logger } = makeLogger();
      let spawned = false;
      const prov = createProvisioner({
        api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mockNew.port, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
        pluginConfig: normalizePluginConfig({ port: mockNew.port, binaryPath: fakeBin }),
        deps: {
          env: { HOME: home, GBRAIN_HOME: home },
          homeDir: home,
          fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
            if (!spawned) return Promise.reject(new Error('ECONNREFUSED'));
            return fetch(input, init);
          }) as typeof fetch,
          spawnChild: () => {
            spawned = true;
            const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
            cleanups.push(() => { try { c.kill('SIGKILL'); } catch {} });
            return c;
          },
        },
      });
      const res = await prov.start({ config: {}, stateDir, logger });
      await prov.stop();
      return { res, spawned };
    };

    // Boot 1 after port move: syncs openclaw.json AND persists newUrl into state
    const b1 = await runBoot();
    expect(b1.res.phase, b1.res.detail).toBe('ready');
    expect(b1.spawned).toBe(true);
    expect(JSON.parse(getRaw()).mcp.servers.gbrain.url).toBe(newUrl);
    expect(readPluginStateFile(stateFilePathForBrain(brainDir)).profiles[profileKeyForConfigPath(configPath)]?.url).toBe(newUrl);

    // Boot 2 (first subsequent restart): must NOT classify newUrl as preserved_custom
    const b2 = await runBoot();
    expect(b2.res.phase, b2.res.detail).toBe('ready');
    expect(b2.spawned).toBe(true);

    // Boot 3 (second subsequent restart): still managed and starts cleanly
    const b3 = await runBoot();
    expect(b3.res.phase, b3.res.detail).toBe('ready');
    expect(b3.spawned).toBe(true);
  });

  test('Blocker 4: real Node gateway exit without piped stderr hang, live second consumer preserved, and last consumer stops wrapper & releases lock', async () => {
    const home = makeTempDir();
    const brainDir = join(home, '.gbrain');
    const stateDirA = join(home, '.openclaw-a');
    const stateDirB = join(home, '.openclaw-b');
    const stateDirDead = join(home, '.openclaw-dead');
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    mkdirSync(stateDirA, { recursive: true });
    mkdirSync(stateDirB, { recursive: true });
    mkdirSync(stateDirDead, { recursive: true });
    const configPathA = join(stateDirA, 'openclaw.json');
    const configPathB = join(stateDirB, 'openclaw.json');
    const configPathDead = join(stateDirDead, 'openclaw.json');
    writeFileSync(configPathA, '{}');
    writeFileSync(configPathB, '{}');
    writeFileSync(configPathDead, '{}');

    const port = await getFreePort();
    const lockFile = join(brainDir, 'pglite.writer.lock');
    const pidFile = join(brainDir, 'wrapper.pid');
    const adminToken = 'fixture-admin-real-node';
    const wrapperPath = join(brainDir, 'serve', 'gbrain-serve.sh');
    const fakeBin = join(home, 'gbrain');

    // Fake gbrain binary answering --version and mcp expose --status --json
    writeFileSync(fakeBin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('gbrain 0.60.839.0'); process.exit(0); }
if (args[0] === 'mcp' && args[1] === 'expose' && args.includes('--status')) {
  console.log(JSON.stringify({
    status: 'exposed',
    receipt: { port: ${port}, service: { target: 'none', state: 'manual', wrapper_path: ${JSON.stringify(wrapperPath)} } },
    checks: [{ name: 'service', status: 'ok' }, { name: 'verify.local', status: 'ok' }],
  }));
  process.exit(0);
}
process.exit(0);
`);
    chmodSync(fakeBin, 0o755);

    // Real executable wrapper that acquires lockFile, emits stderr noise, serves /health+/admin+/mcp,
    // and releases lockFile on SIGTERM.
    writeFileSync(wrapperPath, `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const lockFile = ${JSON.stringify(lockFile)};
const pidFile = ${JSON.stringify(pidFile)};
const adminToken = ${JSON.stringify(adminToken)};
const cookie = 'gbrain_admin=fixture-real-cookie';
const tokenStoreFile = lockFile + '.tokens.json';
const tokens = new Set(fs.existsSync(tokenStoreFile) ? JSON.parse(fs.readFileSync(tokenStoreFile, 'utf8')) : []);
let seq = tokens.size;
fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
fs.writeFileSync(pidFile, String(process.pid));
process.stderr.write('wrapper started stderr noise\\n');
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch {}
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', version: '0.60.839.0', engine: 'pglite' }));
      return;
    }
    if (req.url === '/admin/login' && body.token === adminToken) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': cookie + '; HttpOnly' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/admin/api/api-keys' && req.headers.cookie === cookie) {
      seq += 1;
      const tok = 'fixture-live-tok-' + seq;
      tokens.add(tok);
      fs.writeFileSync(tokenStoreFile, JSON.stringify([...tokens]));
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'live-key-' + seq, name: body.name, token: tok }));
      return;
    }
    if (req.url === '/mcp') {
      const b = String(req.headers.authorization || '').replace(/^Bearer\\s+/i, '');
      if (!tokens.has(b)) { res.writeHead(401); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'live-sess' });
      if (body.method === 'initialize') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'gbrain', version: '0.60.839.0' }, capabilities: { tools: {} } } }));
        return;
      }
      if (body.method === 'tools/list') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'search' }] } }));
        return;
      }
    }
    res.writeHead(404); res.end();
  });
});
const shutdown = () => {
  try { fs.rmSync(lockFile, { force: true }); } catch {}
  srv.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 300).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
srv.listen(${port}, '127.0.0.1');
`);
    chmodSync(wrapperPath, 0o755);

    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({
      mode: 'local',
      port,
      service: { target: 'none', state: 'manual', wrapper_path: wrapperPath },
    }));
    writeFileSync(adminTokenPathForBrain(brainDir), adminToken, { mode: 0o600 });
    chmodSync(adminTokenPathForBrain(brainDir), 0o600);

    // Pre-populate a SAVED (non-running!) active sibling profile on disk to prove saved config != live consumer.
    upsertProfileState(stateFilePathForBrain(brainDir), {
      profileKey: profileKeyForConfigPath(configPathDead),
      openclawConfigPath: configPathDead,
      keyId: 'dead-key',
      keyName: 'openclaw-plugin-dead',
      url: `http://127.0.0.1:${port}/mcp`,
      tokenSha256: sha256Hex('fixture-dead-tok'),
      status: 'active',
      updatedAt: new Date().toISOString(),
    });

    // Compile packages/openclaw-plugin into an isolated temp dir so this test works on fresh CI checkouts
    // where packages/openclaw-plugin/dist/ has not been prebuilt yet and stays isolated across stress iterations.
    const pluginDistDir = join(home, 'plugin-dist');
    const build = spawnSync(
      TSC_BIN,
      ['-p', join(REPO_ROOT, 'packages/openclaw-plugin/tsconfig.json'), '--outDir', pluginDistDir],
      { encoding: 'utf8' },
    );
    expect(build.status, build.stdout + build.stderr).toBe(0);
    writeFileSync(join(pluginDistDir, 'package.json'), JSON.stringify({ type: 'module' }));
    const distProvision = join(pluginDistDir, 'provision.js');
    const distTypes = join(pluginDistDir, 'types.js');

    // Helper script that runs a real Node gateway using compiled dist/provision.js (production defaultSpawnChild!),
    // waits for "stop\n" on stdin, calls prov.stop(), closes stdin, and exits ONLY via natural event-loop drain!
    const gwScript = join(home, 'gateway-runner.mjs');
    writeFileSync(gwScript, `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const { createProvisioner } = await import(pathToFileURL(${JSON.stringify(distProvision)}).href);
const { normalizePluginConfig } = await import(pathToFileURL(${JSON.stringify(distTypes)}).href);
const stateDir = process.env.GW_STATE_DIR;
const configPath = stateDir + '/openclaw.json';
const port = Number(process.env.GW_PORT);
const fakeBin = process.env.GW_FAKE_BIN;
const home = process.env.HOME;
const logger = { info() {}, warn() {}, error() {} };
const runtime = {
  config: {
    loadConfig: () => JSON.parse(fs.readFileSync(configPath, 'utf8')),
    readConfigFileSnapshot: async () => {
      const raw = fs.readFileSync(configPath, 'utf8');
      return { path: configPath, exists: true, raw, parsed: JSON.parse(raw), valid: true, config: JSON.parse(raw) };
    },
    mutateConfigFile: async (params) => {
      const raw = fs.readFileSync(configPath, 'utf8');
      const draft = JSON.parse(raw);
      const ret = await params.mutate(draft, { snapshot: { path: configPath, raw } });
      const finalCfg = ret && typeof ret === 'object' ? ret : draft;
      const nextRaw = JSON.stringify(finalCfg, null, 2);
      fs.writeFileSync(configPath, nextRaw);
      return { config: finalCfg, snapshot: { path: configPath, raw: nextRaw } };
    },
  },
};
const prov = createProvisioner({
  api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port, binaryPath: fakeBin }, runtime, logger, registerService() {}, on() {} },
  pluginConfig: normalizePluginConfig({ port, binaryPath: fakeBin }),
  deps: { env: { ...process.env, HOME: home, GBRAIN_HOME: home }, homeDir: home },
});
const res = await prov.start({ config: {}, stateDir, logger });
process.stdout.write('READY:' + JSON.stringify({ phase: res.phase, detail: res.detail, childPid: res.childPid ?? null }) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  if (chunk.includes('STOP')) {
    process.stdin.pause();
    process.stdin.destroy();
    await prov.stop();
    process.stdout.write('STOPPED\\n');
    // Intentionally NO process.exit(): if child.stderr pipe stays referenced, Node hangs here!
  }
});
`);

    const launchGateway = (stateDir: string) => {
      const proc = spawn('node', [gwScript], {
        env: { ...process.env, HOME: home, GBRAIN_HOME: home, GW_STATE_DIR: stateDir, GW_PORT: String(port), GW_FAKE_BIN: fakeBin },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      cleanups.push(() => { try { proc.kill('SIGKILL'); } catch {} });
      let out = '';
      let errOut = '';
      proc.stdout.on('data', (d) => { out += String(d); });
      proc.stderr.on('data', (d) => { errOut += String(d); });
      const exited = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)));
      return {
        proc,
        exited,
        getOut: () => out,
        getErr: () => errOut,
        waitReady: async () => {
          const ok = await waitUntil(() => out.includes('READY:'), 8000);
          if (!ok) throw new Error(`Gateway did not become ready. stdout=${out} stderr=${errOut}`);
          const line = out.split('\n').find((l) => l.startsWith('READY:'))!;
          return JSON.parse(line.slice('READY:'.length)) as { phase: string; detail?: string; childPid: number | null };
        },
        stopAndWaitExit: async (timeoutMs = 4000) => {
          proc.stdin.write('STOP\n');
          const res = await Promise.race([
            exited.then((code) => ({ timedOut: false, code })),
            new Promise<{ timedOut: true; code: null }>((r) => setTimeout(() => r({ timedOut: true, code: null }), timeoutMs)),
          ]);
          return res;
        },
      };
    };

    // Part 1: Single live gateway A with only a DEAD saved sibling on disk -> stop MUST terminate wrapper & release lock!
    const gwSolo = launchGateway(stateDirA);
    const rSolo = await gwSolo.waitReady();
    expect(rSolo.phase, rSolo.detail).toBe('ready');
    expect(existsSync(lockFile)).toBe(true);
    const soloWrapperPid = Number(readFileSync(pidFile, 'utf8').trim());
    cleanups.push(() => { try { process.kill(soloWrapperPid, 'SIGKILL'); } catch {} });
    const soloExit = await gwSolo.stopAndWaitExit(4000);
    expect(soloExit.timedOut, `solo gateway hung on exit; stderr=${gwSolo.getErr()}`).toBe(false);
    expect(soloExit.code).toBe(0);
    expect(await waitUntil(() => !isPidAlive(soloWrapperPid) && !existsSync(lockFile), 4000)).toBe(true);

    // Part 2: Gateway A spawns wrapper, Gateway B adopts it; A exits first (no stderr pipe hang, wrapper stays alive for B);
    // then B exits last and MUST stop the wrapper A spawned and release lockFile!
    const gwA = launchGateway(stateDirA);
    const rA = await gwA.waitReady();
    expect(rA.phase).toBe('ready');
    expect(existsSync(lockFile)).toBe(true);
    const sharedWrapperPid = Number(readFileSync(pidFile, 'utf8').trim());
    cleanups.push(() => { try { process.kill(sharedWrapperPid, 'SIGKILL'); } catch {} });

    const gwB = launchGateway(stateDirB);
    const rB = await gwB.waitReady();
    expect(rB.phase).toBe('ready');

    // A exits while B is still live -> A must NOT hang on piped stderr, AND wrapper must stay alive for B!
    const exitA = await gwA.stopAndWaitExit(4000);
    expect(exitA.timedOut, `Gateway A hung on exit (piped stderr still referenced); stderr=${gwA.getErr()}`).toBe(false);
    expect(exitA.code).toBe(0);
    expect(isPidAlive(sharedWrapperPid)).toBe(true);
    expect(existsSync(lockFile)).toBe(true);
    const midHealth = await fetch(`http://127.0.0.1:${port}/health`);
    expect(midHealth.status).toBe(200);

    // Now B (the last live consumer, which did NOT spawn the wrapper!) stops -> wrapper MUST stop & lock MUST release!
    const exitB = await gwB.stopAndWaitExit(4000);
    expect(exitB.timedOut, `Gateway B hung on exit; stderr=${gwB.getErr()}`).toBe(false);
    expect(exitB.code).toBe(0);
    expect(await waitUntil(() => !isPidAlive(sharedWrapperPid) && !existsSync(lockFile), 4000)).toBe(true);

    // Part 3: Gateway A spawns wrapper, Gateway B adopts it, Gateway B CRASHES via SIGKILL (never calls stop());
    // then Gateway A calls stop() -> A prunes dead B, terminates wrapper, exits 0, and releases lockFile!
    const gwA2 = launchGateway(stateDirA);
    const rA2 = await gwA2.waitReady();
    expect(rA2.phase, rA2.detail).toBe('ready');
    const crashWrapperPid = Number(readFileSync(pidFile, 'utf8').trim());
    cleanups.push(() => { try { process.kill(crashWrapperPid, 'SIGKILL'); } catch {} });

    const gwB2 = launchGateway(stateDirB);
    const rB2 = await gwB2.waitReady();
    expect(rB2.phase, rB2.detail).toBe('ready');

    gwB2.proc.kill('SIGKILL');
    await gwB2.exited;

    const exitA2 = await gwA2.stopAndWaitExit(4000);
    expect(exitA2.timedOut, `Gateway A hung after sibling SIGKILL; stderr=${gwA2.getErr()}`).toBe(false);
    expect(exitA2.code).toBe(0);
    expect(await waitUntil(() => !isPidAlive(crashWrapperPid) && !existsSync(lockFile), 4000)).toBe(true);
  });

  test('Delta hardening: early managedServer persistence, strict startTime identity, config.json URL redaction, dual ambient DB conflict, and post-commit throw recovery', async () => {
    // 1. matchesManagedServerProcess refuses PID-only records without procStartTime
    expect(matchesManagedServerProcess({
      pid: process.pid,
      url: 'http://127.0.0.1:8787/mcp',
      mode: 'wrapper',
      updatedAt: new Date().toISOString(),
    })).toBe(false);

    // 2. Dual ambient DB vars: GBRAIN_DATABASE_URL=A matching config.json + DATABASE_URL=B differing MUST refuse
    const home = makeTempDir();
    const stateDir = join(home, '.openclaw');
    const brainDir = join(home, '.gbrain');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(brainDir, 'serve'), { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    const fakeBin = makeFakeGbrainBin(home);
    const urlA = fakePgUrl('pg-user-a', 'pg-pass-aaa', 'brain_a');
    const urlB = fakePgUrl('pg-user-b', 'pg-pass-bbb', 'brain_b');
    writeFileSync(join(brainDir, 'config.json'), JSON.stringify({ engine: 'postgres', database_url: urlA }));
    const { runtime } = makeRuntime(configPath, {});
    const { logger, logs } = makeLogger();
    const provDual = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: 19994, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: 19994, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home, GBRAIN_DATABASE_URL: urlA, DATABASE_URL: urlB },
        homeDir: home,
        runCommand: () => { throw new Error('must refuse before runCommand'); },
      },
    });
    expect((await provDual.start({ config: {}, stateDir, logger })).phase).toBe('refused');

    // 3. Config-only Postgres URL is redacted BEFORE truncation on expose failure
    const provRedact = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: 19994, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: 19994, binaryPath: fakeBin }),
      deps: {
        env: { HOME: home, GBRAIN_HOME: home },
        homeDir: home,
        runCommand: () => ({ exitCode: 1, stdout: '', stderr: 'x'.repeat(275) + ' ' + urlA + ' tail' }),
      },
    });
    const rRed = await provRedact.start({ config: {}, stateDir, logger });
    expect(rRed.phase).toBe('failed');
    const allText = [rRed.detail, ...logs.map((l) => l.msg)].join('\n');
    expect(allText).not.toContain('pg-pass-aaa');
    expect(allText).not.toContain(urlA);

    // 3b. Long managed-child stderr cut right at 1024-byte boundary still redacts config-only Postgres password
    const wrapperFail = join(brainDir, 'serve', 'gbrain-serve.sh');
    writeFileSync(wrapperFail, '#!/usr/bin/env node\n' +
      `process.stderr.write(${JSON.stringify('prefix ' + urlA + ' ' + 'z'.repeat(1005))});\n` +
      'process.exit(1);\n', { mode: 0o755 });
    writeFileSync(exposeReceiptPathForBrain(brainDir), JSON.stringify({
      port: 19996,
      service: { target: 'none', state: 'manual', wrapper_path: wrapperFail },
    }));
    const provStderr = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: 19996, binaryPath: fakeBin }, runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: 19996, binaryPath: fakeBin }),
      deps: { env: { HOME: home, GBRAIN_HOME: home }, homeDir: home, healthTimeoutMs: 1000 },
    });
    const rStderr = await provStderr.start({ config: {}, stateDir, logger });
    expect(rStderr.phase).toBe('failed');
    const stderrAll = [rStderr.detail, ...logs.map((l) => l.msg)].join('\n');
    expect(stderrAll).not.toContain('pg-pass-aaa');
    expect(stderrAll).not.toContain(urlA);

    // 4. Ambiguous mutateConfigFile throw AFTER committing new port preserves manageability on next boot
    const homePort = makeTempDir();
    const stateDirP = join(homePort, '.openclaw');
    const brainDirP = join(homePort, '.gbrain');
    mkdirSync(stateDirP, { recursive: true });
    mkdirSync(join(brainDirP, 'serve'), { recursive: true });
    const cfgPathP = join(stateDirP, 'openclaw.json');
    const fakeBinP = makeFakeGbrainBin(homePort);
    const wrapperP = join(brainDirP, 'serve', 'gbrain-serve.sh');
    writeFileSync(wrapperP, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const tok = 'fixture-tok-ambig-port';
    const mockNew = await startMockGbrainHttp({ adminToken: 'fixture-admin-ambig', acceptedTokens: [tok] });
    writeFileSync(join(brainDirP, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    writeFileSync(exposeReceiptPathForBrain(brainDirP), JSON.stringify({
      port: mockNew.port,
      service: { target: 'none', state: 'manual', wrapper_path: wrapperP },
    }));
    const oldUrl = 'http://127.0.0.1:19995/mcp';
    const newUrl = `http://127.0.0.1:${mockNew.port}/mcp`;
    const baseRt = makeRuntime(cfgPathP, {
      mcp: { servers: { gbrain: { url: oldUrl, transport: 'streamable-http', headers: { Authorization: `Bearer ${tok}` } } } },
    });
    upsertProfileState(stateFilePathForBrain(brainDirP), {
      profileKey: profileKeyForConfigPath(cfgPathP),
      openclawConfigPath: cfgPathP,
      keyId: 'key-ambig',
      keyName: 'openclaw-plugin-ambig',
      url: oldUrl,
      tokenSha256: sha256Hex(tok),
      status: 'active',
      updatedAt: new Date().toISOString(),
    });
    // Also check early managedServer registration on the VERY FIRST /health probe before health settles!
    let sawManagedServerDuringFirstHealth = false;
    let spawnedChild: ChildProcess | null = null;
    const throwingRuntime = {
      config: {
        ...baseRt.runtime.config,
        mutateConfigFile: async (params: Parameters<typeof baseRt.runtime.config.mutateConfigFile>[0]) => {
          await baseRt.runtime.config.mutateConfigFile(params);
          throw new Error('simulated afterWrite hook failure after config commit');
        },
      },
    };
    const provThrow = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mockNew.port, binaryPath: fakeBinP }, runtime: throwingRuntime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mockNew.port, binaryPath: fakeBinP }),
      deps: {
        env: { HOME: homePort, GBRAIN_HOME: homePort },
        homeDir: homePort,
        fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
          if (!spawnedChild) return Promise.reject(new Error('ECONNREFUSED'));
          if (String(input).endsWith('/health') && !sawManagedServerDuringFirstHealth) {
            const st = readPluginStateFile(stateFilePathForBrain(brainDirP));
            if (st.managedServer?.pid === spawnedChild.pid) sawManagedServerDuringFirstHealth = true;
          }
          return fetch(input, init);
        }) as typeof fetch,
        spawnChild: () => {
          spawnedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
          cleanups.push(() => { try { spawnedChild?.kill('SIGKILL'); } catch {} });
          return spawnedChild;
        },
      },
    });
    const rThrow = await provThrow.start({ config: {}, stateDir: stateDirP, logger });
    expect(rThrow.phase).toBe('failed');
    expect(sawManagedServerDuringFirstHealth).toBe(true);
    expect(JSON.parse(baseRt.getRaw()).mcp.servers.gbrain.url).toBe(newUrl);
    await provThrow.stop();

    // Next boot with working runtime MUST recover as ready (not preserved_custom!) and clear previousUrl
    spawnedChild = null;
    const provRecover = createProvisioner({
      api: { id: 'gbrain', name: 'GBrain', config: {}, pluginConfig: { port: mockNew.port, binaryPath: fakeBinP }, runtime: baseRt.runtime, logger, registerService: () => {}, on: () => {} },
      pluginConfig: normalizePluginConfig({ port: mockNew.port, binaryPath: fakeBinP }),
      deps: {
        env: { HOME: homePort, GBRAIN_HOME: homePort },
        homeDir: homePort,
        fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
          if (!spawnedChild) return Promise.reject(new Error('ECONNREFUSED'));
          return fetch(input, init);
        }) as typeof fetch,
        spawnChild: () => {
          spawnedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
          cleanups.push(() => { try { spawnedChild?.kill('SIGKILL'); } catch {} });
          return spawnedChild;
        },
      },
    });
    const rRec = await provRecover.start({ config: {}, stateDir: stateDirP, logger });
    expect(rRec.phase, rRec.detail).toBe('ready');
    const finalProfile = readPluginStateFile(stateFilePathForBrain(brainDirP)).profiles[profileKeyForConfigPath(cfgPathP)];
    expect(finalProfile?.url).toBe(newUrl);
    expect(finalProfile?.previousUrl).toBeUndefined();
    await provRecover.stop();
  });
});
