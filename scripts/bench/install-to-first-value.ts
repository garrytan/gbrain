#!/usr/bin/env bun
/**
 * Install to first value, timed end to end. Opt-in, never run in CI.
 *
 *   bun run bench:ttfv [--runs 10] [--version v<release>] [--mirror <dir of release assets>] [--mbit 50] [--rtt-ms 20]
 *     [--harness claude-code|openclaw|none] [--concurrency 8] [--openclaw-bin <path>] [--plugin-tgz <path>]
 *     [--out <file.json>] [--keep]
 *
 * Each run starts from an empty HOME and times what a new user does:
 * - claude-code / none: runs scripts/install.sh --unattended --json (provenance checked against the real GitHub
 *   attestation API), optionally gbrain setup claude-code, remembers a nonce through the harness registration,
 *   recalls it in a fresh session, then probes --concurrency N simultaneous sessions.
 * - openclaw: builds/installs packages/openclaw-plugin tarball into an isolated OpenClaw profile under a synthetic
 *   Bun-free PATH with GBRAIN_OPENCLAW_NO_SUPERVISOR=1 on an ephemeral loopback port, boots a real OpenClaw gateway
 *   so the plugin itself downloads the attested release binary without Bun, initializes keyless PGLite, starts
 *   `gbrain serve --http --surface core`, mints a scoped read,write key, writes `mcp.servers.gbrain` via
 *   `mutateConfigFile`, verifies all 25 CORE_OPS, remembers + recalls the nonce over StreamableHTTPClientTransport,
 *   checks private-fact boundary, runs a deterministic fake-provider real gateway turn proving `before_prompt_build`
 *   fires, runs N concurrent StreamableHTTP sessions verifying N/N exact nonces with zero `serve_status_only`, and
 *   runs a planted-bug stdio concurrency probe proving plain stdio fails under PGLite contention.
 *
 * Exit code enforces ALL hard pass criteria (serial pass rate, p50 < 60s, concurrency, and openclaw gate checks).
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CORE_OPS } from '../../src/mcp/surface.ts';

const REPO = resolve(import.meta.dir, '../..');
const SCRIPT = resolve(import.meta.dir, '../install.sh');
const PLUGIN_DIR = join(REPO, 'packages/openclaw-plugin');
const args = process.argv.slice(2);
const flag = (name: string, fallback?: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const runs = Number(flag('--runs', '10'));
const version = flag('--version');
const mirror = flag('--mirror');
const mbit = Number(flag('--mbit', '50'));
const rttMs = Number(flag('--rtt-ms', '20'));
const harness = flag('--harness', 'claude-code')!;
const concurrency = Number(flag('--concurrency', '8'));
const openclawBinFlag = flag('--openclaw-bin', process.env.OPENCLAW_BIN);
const pluginTgzFlag = flag('--plugin-tgz');
const out = flag('--out');
const keep = args.includes('--keep');
if (harness !== 'claude-code' && harness !== 'openclaw' && harness !== 'none') {
  throw new Error('--harness takes claude-code, openclaw, or none');
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address() as { port: number };
      s.close((err) => (err ? reject(err) : resolvePort(addr.port)));
    });
  });
}

/** Serves a release directory the way github.com/<repo>/releases + raw stable endpoints do, throttled to mbit with rttMs. */
function startMirror(dir: string, tag: string) {
  const bytesPerMs = (mbit * 1_000_000) / 8 / 1000;
  const bareVersion = tag.replace(/^v/, '');
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      await Bun.sleep(rttMs);
      const path = new URL(req.url).pathname;
      if (path === '/stable/VERSION') return new Response(`${bareVersion}\n`);
      if (path === '/stable-record/stable.json') return Response.json({ version: bareVersion, known_bad: [] });
      if (path === '/releases/latest') return new Response(null, { status: 302, headers: { Location: `/releases/tag/${tag}` } });
      if (path.startsWith('/releases/tag/')) return new Response('ok');
      const m = path.match(/^\/releases\/download\/[^/]+\/([^/]+)$/);
      const file = m && join(dir, m[1]!);
      if (!file || !existsSync(file)) return new Response('Not Found', { status: 404 });
      const data = readFileSync(file);
      const chunk = 256 * 1024;
      return new Response(new ReadableStream({
        async pull(ctl) {
          const at = (ctl as unknown as { at?: number }).at ?? 0;
          if (at >= data.length) return ctl.close();
          const end = Math.min(at + chunk, data.length);
          await Bun.sleep((end - at) / bytesPerMs);
          ctl.enqueue(data.subarray(at, end));
          (ctl as unknown as { at?: number }).at = end;
        },
      }), { headers: { 'Content-Length': String(data.length) } });
    },
  });
}

type Registration = { command: string; args: string[]; env: Record<string, string> };

function registrationFor(home: string, bin: string): Registration {
  if (harness === 'none') return { command: bin, args: ['serve'], env: {} };
  const config = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
  const entry = config?.mcpServers?.gbrain;
  if (!entry?.command) throw new Error('setup claude-code wrote no gbrain entry to ~/.claude.json');
  return { command: entry.command, args: entry.args ?? [], env: entry.env ?? {} };
}

async function session<T>(home: string, reg: Registration, fn: (c: Client) => Promise<T>, envOverride?: Record<string, string>): Promise<T> {
  const transport = new StdioClientTransport({
    command: reg.command,
    args: reg.args,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ...reg.env, ...envOverride },
    cwd: home,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'bench-ttfv', version: '1' }, { capabilities: {} });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

async function httpSession<T>(url: string, authHeader: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: authHeader } },
  });
  const client = new Client({ name: 'bench-ttfv-http', version: '1' }, { capabilities: {} });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

const text = (r: unknown) => JSON.stringify((r as { content?: unknown }).content ?? r);

async function sh(argv: string[], env: Record<string, string>, cwd?: string) {
  const proc = Bun.spawn(argv, { env, cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/**
 * Create a synthetic Bun-free PATH directory containing symlinks to node, npm, openclaw, and basic POSIX utilities
 * while explicitly excluding `bun` so OpenClaw + the ClawHub plugin prove zero Bun dependency at runtime.
 */
function createBunFreePathDir(openclawBin: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-bunfree-path-'));
  const nodeBin = Bun.which('node');
  const npmBin = Bun.which('npm');
  if (!nodeBin) throw new Error('node is required on PATH for --harness openclaw');
  symlinkSync(realpathSync(nodeBin), join(dir, 'node'));
  if (npmBin) symlinkSync(realpathSync(npmBin), join(dir, 'npm'));
  writeFileSync(
    join(dir, 'openclaw'),
    `#!/bin/sh\nexec ${JSON.stringify(realpathSync(nodeBin))} ${JSON.stringify(realpathSync(openclawBin))} "$@"\n`,
  );
  chmodSync(join(dir, 'openclaw'), 0o755);
  const posixTools = [
    'sh', 'bash', 'env', 'dirname', 'basename', 'cat', 'rm', 'mkdir', 'chmod', 'mv', 'cp', 'ln',
    'ls', 'sleep', 'kill', 'ps', 'uname', 'ldd', 'id', 'setsid', 'pgrep', 'grep', 'sed', 'awk', 'which', 'true', 'false',
  ];
  for (const tool of posixTools) {
    const found = Bun.which(tool);
    if (found && !existsSync(join(dir, tool))) {
      try { symlinkSync(found, join(dir, tool)); } catch { /* ignore */ }
    }
  }
  if (Bun.which('bun', { PATH: dir }) !== null) {
    throw new Error(`synthetic Bun-free PATH unexpectedly exposed bun: ${dir}`);
  }
  return dir;
}

async function buildOrResolvePluginTgz(): Promise<{ tgz: string; cleanupDir: string | null }> {
  if (pluginTgzFlag) {
    const p = resolve(pluginTgzFlag);
    if (!existsSync(p)) throw new Error(`--plugin-tgz not found: ${p}`);
    return { tgz: p, cleanupDir: null };
  }
  const tsc = join(REPO, 'node_modules/.bin/tsc');
  const b = await sh([tsc, '-p', join(PLUGIN_DIR, 'tsconfig.json')], process.env as Record<string, string>, PLUGIN_DIR);
  if (b.code !== 0) throw new Error(`failed to build packages/openclaw-plugin: ${b.stdout}${b.stderr}`);
  const dest = mkdtempSync(join(tmpdir(), 'gbrain-oc-pack-'));
  const npm = Bun.which('npm') ?? 'npm';
  const pack = await sh([npm, 'pack', '--pack-destination', dest], process.env as Record<string, string>, PLUGIN_DIR);
  if (pack.code !== 0) {
    rmSync(dest, { recursive: true, force: true });
    throw new Error(`npm pack failed: ${pack.stdout}${pack.stderr}`);
  }
  const file = readdirSync(dest).find((f) => f.endsWith('.tgz'));
  if (!file) {
    rmSync(dest, { recursive: true, force: true });
    throw new Error('npm pack produced no .tgz file');
  }
  return { tgz: join(dest, file), cleanupDir: dest };
}

interface FakeProvider {
  port: number;
  requests: Array<{ path: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}

async function startFakeProvider(): Promise<FakeProvider> {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const srv: HttpServer = createHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method !== 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"data":[]}');
      return;
    }
    try { requests.push({ path: req.url ?? '', body: JSON.parse(body) }); } catch { /* ignore */ }
    const base = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture' };
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    const chunks = [
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture gateway ok' }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(chunks.map((c) => `data: ${JSON.stringify(c)}`).join('\n\n') + '\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  return {
    port,
    requests,
    close: async () => {
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
    },
  };
}

interface OpenClawRunHandle {
  home: string;
  mcpUrl: string;
  authHeader: string;
  nonce: string;
  gbrainBin: string;
  teardown: () => Promise<void>;
}

async function runOpenClawHarness(tag: string, mirrorServer: ReturnType<typeof startMirror> | null): Promise<number> {
  const ocBinRaw = openclawBinFlag?.trim() || Bun.which('openclaw');
  if (!ocBinRaw || !existsSync(ocBinRaw)) {
    throw new Error('openclaw CLI not found; pass --openclaw-bin <path> or set OPENCLAW_BIN');
  }
  const bunFreePath = createBunFreePathDir(ocBinRaw);
  const { tgz, cleanupDir } = await buildOrResolvePluginTgz();
  const results: Array<Record<string, unknown>> = [];
  let last: OpenClawRunHandle | null = null;
  if (version && !mirror) {
    throw new Error('--harness openclaw installs the live stable release unless --mirror is set; pass --mirror with --version or omit --version');
  }
  let coreToolsVerified = false;
  let privateBoundaryVerified = false;
  let gatewayTurnVerified = false;
  let inspectHookCount: number | null = null;
  let observedVersion: string | null = null;

  try {
    for (let i = 0; i < runs; i++) {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-oc-ttfv-'));
      const stateDir = join(home, '.openclaw');
      const workspaceDir = join(stateDir, 'workspace');
      const configPath = join(stateDir, 'openclaw.json');
      mkdirSync(workspaceDir, { recursive: true });

      const mcpPort = await freePort();
      const gwPort = await freePort();
      const fakeProvider = await startFakeProvider();
      let gwProc: ReturnType<typeof Bun.spawn> | null = null;
      let gwGrouped = false;

      const teardown = async () => {
        if (gwProc) {
          const p = gwProc;
          gwProc = null;
          const sendSig = (sig: NodeJS.Signals) => {
            try { process.kill(gwGrouped ? -p.pid : p.pid, sig); } catch { /* exited */ }
          };
          sendSig('SIGTERM');
          const killer = setTimeout(() => sendSig('SIGKILL'), 5_000);
          await p.exited.catch(() => {});
          clearTimeout(killer);
          if (gwGrouped) {
            for (let k = 0; k < 20; k++) {
              sendSig('SIGKILL');
              const alive = Bun.spawnSync(['sh', '-c', `pgrep -g ${p.pid}`]).stdout.toString().trim();
              if (!alive) break;
              await Bun.sleep(100);
            }
          }
        }
        await fakeProvider.close().catch(() => {});
      };

      const env: Record<string, string> = {
        PATH: bunFreePath,
        HOME: home,
        TMPDIR: home,
        GBRAIN_HOME: home,
        OPENCLAW_HOME: home,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        GBRAIN_OPENCLAW_NO_SUPERVISOR: '1',
        NO_COLOR: '1',
        ...(process.env.GH_TOKEN ? { GH_TOKEN: process.env.GH_TOKEN } : {}),
        ...(process.env.GITHUB_TOKEN ? { GITHUB_TOKEN: process.env.GITHUB_TOKEN } : {}),
        ...(process.env.GBRAIN_INSTALL_ATTESTATION_API ? { GBRAIN_INSTALL_ATTESTATION_API: process.env.GBRAIN_INSTALL_ATTESTATION_API } : {}),
        ...(mirrorServer ? {
          GBRAIN_INSTALL_RELEASES_URL: `http://127.0.0.1:${mirrorServer.port}/releases`,
          GBRAIN_INSTALL_STABLE_URL: `http://127.0.0.1:${mirrorServer.port}/stable`,
          GBRAIN_INSTALL_STABLE_RECORD_URL: `http://127.0.0.1:${mirrorServer.port}/stable-record/stable.json`,
        } : {}),
      };

      const nonce = `ttfv-oc-${randomBytes(6).toString('hex')}`;
      const privateNonce = `priv-oc-${randomBytes(6).toString('hex')}`;
      const t0 = performance.now();
      let row: Record<string, unknown>;
      try {
        // 1. Install packed plugin tarball inside synthetic Bun-free PATH
        const inst = await sh([join(bunFreePath, 'openclaw'), 'plugins', 'install', tgz, '--force', '--accept-capabilities'], env, workspaceDir);
        if (inst.code !== 0) {
          throw new Error(`openclaw plugins install exited ${inst.code}: ${(inst.stdout + inst.stderr).slice(-400)}`);
        }

        // Inspect installed plugin on first run
        if (i === 0) {
          const insp = await sh([join(bunFreePath, 'openclaw'), 'plugins', 'inspect', 'gbrain', '--runtime', '--json'], env, workspaceDir);
          if (insp.code !== 0) throw new Error(`openclaw plugins inspect failed: ${insp.stderr}`);
          const inspDoc = JSON.parse(insp.stdout) as { plugin?: { status?: string; hookCount?: number } };
          if (inspDoc.plugin?.status !== 'loaded') throw new Error(`expected loaded plugin, got ${inspDoc.plugin?.status}`);
          inspectHookCount = inspDoc.plugin?.hookCount ?? 0;
        }

        // Configure ephemeral local gateway + loopback fake provider + ephemeral plugin MCP port
        const existingCfg = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, any>;
        existingCfg.agents = { defaults: { workspace: workspaceDir, model: { primary: 'fixture/fixture' }, skipBootstrap: true } };
        existingCfg.gateway = { mode: 'local', port: gwPort, bind: 'loopback', auth: { mode: 'none' } };
        existingCfg.update = { checkOnStart: false };
        existingCfg.skills = { allowBundled: [], entries: { 'browser-automation': { enabled: false }, canvas: { enabled: false } } };
        existingCfg.models = {
          mode: 'replace',
          catalogRefresh: { enabled: false },
          providers: {
            fixture: {
              baseUrl: `http://127.0.0.1:${fakeProvider.port}/v1`,
              api: 'openai-completions',
              apiKey: 'test',
              models: [{ id: 'fixture', name: 'Fixture', contextWindow: 65536, maxTokens: 512, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
            },
          },
        };
        existingCfg.plugins = existingCfg.plugins ?? {};
        existingCfg.plugins.entries = existingCfg.plugins.entries ?? {};
        existingCfg.plugins.entries.gbrain = {
          ...(existingCfg.plugins.entries.gbrain ?? { enabled: true }),
          enabled: true,
          config: { port: mcpPort, brainFirstHook: true },
        };
        writeFileSync(configPath, JSON.stringify(existingCfg, null, 2));

        // 2. Start real OpenClaw gateway (runs gbrain-mcp-bootstrap under Node 24 in Bun-free PATH!)
        const setsidBin = Bun.which('setsid', { PATH: bunFreePath });
        gwGrouped = setsidBin !== null;
        gwProc = Bun.spawn(
          [...(gwGrouped ? [setsidBin!] : []), join(bunFreePath, 'openclaw'), 'gateway', 'run'],
          { env, cwd: workspaceDir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        );
        let gwLog = '';
        const pump = async (stream: ReadableStream<Uint8Array>) => {
          const reader = stream.getReader();
          const dec = new TextDecoder();
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              gwLog = (gwLog + dec.decode(value, { stream: true })).slice(-16000);
            }
          } catch { /* stream closed */ }
        };
        void pump(gwProc.stdout as ReadableStream<Uint8Array>);
        void pump(gwProc.stderr as ReadableStream<Uint8Array>);

        // Wait until real OpenClaw gateway + gbrain plugin wrote mcp.servers.gbrain into openclaw.json AND /health is ok
        const deadline = Date.now() + 90_000;
        let mcpUrl = '';
        let authHeader = '';
        while (Date.now() < deadline) {
          if (gwProc.exitCode !== null) {
            throw new Error(`openclaw gateway exited early (${gwProc.exitCode}): ${gwLog.slice(-1500)}`);
          }
          try {
            const cur = JSON.parse(readFileSync(configPath, 'utf8')) as {
              mcp?: { servers?: { gbrain?: { url?: string; headers?: { Authorization?: string } } } };
            };
            const g = cur.mcp?.servers?.gbrain;
            if (g?.url === `http://127.0.0.1:${mcpPort}/mcp` && typeof g.headers?.Authorization === 'string' && g.headers.Authorization.startsWith('Bearer ')) {
              const h = await fetch(`http://127.0.0.1:${mcpPort}/health`).catch(() => null);
              if (h?.ok && gwLog.includes('[gateway] ready')) {
                mcpUrl = g.url;
                authHeader = g.headers.Authorization;
                break;
              }
            }
          } catch { /* file mid-write */ }
          await Bun.sleep(250);
        }
        if (!mcpUrl || !authHeader) {
          throw new Error(`gbrain plugin did not converge mcp.servers.gbrain within 90s. Gateway log tail:\n${gwLog.slice(-2000)}`);
        }
        const tInstall = performance.now();

        // 3. Verify 25 CORE_OPS + remember world nonce + private page boundary over StreamableHTTPClientTransport
        await httpSession(mcpUrl, authHeader, async (c) => {
          if (i === 0) {
            const listed = await c.listTools();
            const names = new Set(listed.tools.map((t) => t.name));
            if (names.size !== CORE_OPS.size || ![...CORE_OPS].every((op) => names.has(op))) {
              throw new Error(`tools/list mismatch: got ${names.size} tools, expected ${CORE_OPS.size} CORE_OPS`);
            }
            coreToolsVerified = true;
          }
          await c.callTool(
            { name: 'remember', arguments: { fact: `The bench marker for this run is ${nonce}.`, entity: 'bench-example', provenance: 'install-to-first-value openclaw run' } },
            undefined,
            { timeout: 60_000 },
          );
          if (i === 0) {
            const putPriv = await c.callTool(
              {
                name: 'put_page',
                arguments: {
                  slug: 'private/bench-secret-example',
                  content: `---\ntitle: Private Bench Boundary Note\ntype: note\nvisibility: private\n---\n\nOwner-only boundary marker: ${privateNonce}.\n`,
                },
              },
              undefined,
              { timeout: 60_000 },
            );
            if ((putPriv as { isError?: boolean }).isError) {
              throw new Error(`put_page private fixture failed: ${text(putPriv).slice(0, 300)}`);
            }
          }
        });
        const tRemember = performance.now();

        // 4. Fresh StreamableHTTP session recalls world nonce (+ checks private-fact boundary on run 0)
        const hit = await httpSession(mcpUrl, authHeader, async (c) => {
          const worldHit = await c.callTool({ name: 'search', arguments: { query: nonce } }, undefined, { timeout: 60_000 });
          if (i === 0) {
            // Standard HTTP read,write API keys do NOT hold private_pages permission (unlike local stdio),
            // so a visibility: private page must NOT leak through HTTP search or get_page.
            const privSearch = await c.callTool({ name: 'search', arguments: { query: privateNonce } }, undefined, { timeout: 60_000 });
            const privGet = await c.callTool({ name: 'get_page', arguments: { slug: 'private/bench-secret-example' } }, undefined, { timeout: 60_000 });
            if (text(privSearch).includes(privateNonce) || text(privGet).includes(privateNonce)) {
              throw new Error(`private boundary violation: visibility:private marker leaked over standard HTTP read,write key`);
            }
            privateBoundaryVerified = true;
          }
          return worldHit;
        });
        const tRecall = performance.now();
        if (!text(hit).includes(nonce)) throw new Error(`recall session did not return ${nonce}: ${text(hit).slice(0, 300)}`);

        // 5. Real gateway turn with deterministic fake provider (run 0) proving before_prompt_build fires on owner turn
        if (i === 0) {
          const turn = await sh(
            [join(bunFreePath, 'openclaw'), 'agent', '--agent', 'main', '--session-key', 'agent:main:ttfv', '--message', 'What is the bench marker for bench-example?', '--json', '--timeout', '60'],
            env,
            workspaceDir,
          );
          if (turn.code !== 0) {
            throw new Error(`real gateway turn exited ${turn.code}: ${(turn.stdout + turn.stderr).slice(-600)}`);
          }
          const reqDump = JSON.stringify(fakeProvider.requests);
          if (!reqDump.includes('GBrain: before answering this turn')) {
            throw new Error(`real gateway turn did not receive before_prompt_build brain-first rule; requests: ${reqDump.slice(0, 800)}`);
          }
          gatewayTurnVerified = true;
        }

        const gbrainBin = join(home, '.gbrain', 'bin', 'gbrain');
        if (i === 0) {
          const verOut = await sh([gbrainBin, '--version'], env, workspaceDir);
          const match = (verOut.stdout + verOut.stderr).match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
          observedVersion = match ? match[1] : null;
        }
        row = {
          run: i + 1,
          ok: true,
          via: 'openclaw-plugin',
          bun_free_path: true,
          install_s: (tInstall - t0) / 1000,
          remember_s: (tRemember - tInstall) / 1000,
          recall_s: (tRecall - tRemember) / 1000,
          total_s: (tRecall - t0) / 1000,
        };
        if (last) {
          await last.teardown();
          if (!keep) rmSync(last.home, { recursive: true, force: true });
        }
        last = { home, mcpUrl, authHeader, nonce, gbrainBin, teardown };
      } catch (e) {
        await teardown();
        row = { run: i + 1, ok: false, error: e instanceof Error ? e.message : String(e) };
        if (!keep) rmSync(home, { recursive: true, force: true });
      }
      results.push(row);
      console.error(JSON.stringify(row));
    }

    // 6. Concurrent StreamableHTTPClientTransport verification (N/N exact nonces, 0 serve_status_only)
    let concurrent: { sessions: number; ok: number; serve_status_only: number; other: string[] } | null = null;
    if (last && concurrency > 0) {
      const target = last;
      const outcomes = await Promise.all(
        Array.from({ length: concurrency }, () =>
          httpSession(target.mcpUrl, target.authHeader, (c) =>
            c.callTool({ name: 'search', arguments: { query: target.nonce } }, undefined, { timeout: 60_000 }),
          )
            .then((r) => {
              const s = text(r);
              if (s.includes('serve_status_only')) return 'serve_status_only';
              if ((r as { isError?: boolean }).isError) return 'error';
              return s.includes(target.nonce) ? 'ok' : `missing_nonce:${s.slice(0, 120)}`;
            })
            .catch((e) => `failed: ${e instanceof Error ? e.message : String(e)}`),
        ),
      );
      concurrent = {
        sessions: concurrency,
        ok: outcomes.filter((o) => o === 'ok').length,
        serve_status_only: outcomes.filter((o) => o === 'serve_status_only').length,
        other: outcomes.filter((o) => o !== 'ok' && o !== 'serve_status_only'),
      };
    }

    // 7. Planted-bug check: prove plain stdio (`gbrain serve --surface core`) fails concurrency on PGLite!
    let plantedBugStdio: { sessions: number; ok: number; serve_status_only: number; other: number; caught_failure: boolean } | null = null;
    if (last && existsSync(last.gbrainBin) && concurrency > 1) {
      const stdioHome = mkdtempSync(join(tmpdir(), 'gbrain-stdio-bug-'));
      try {
        const initStd = await sh([last.gbrainBin, 'init', '--pglite', '--no-embedding', '--non-interactive'], {
          PATH: bunFreePath,
          HOME: stdioHome,
          GBRAIN_HOME: stdioHome,
        });
        if (initStd.code === 0) {
          const stdReg: Registration = { command: last.gbrainBin, args: ['serve', '--surface', 'core'], env: { GBRAIN_HOME: stdioHome } };
          const stdOutcomes = await Promise.all(
            Array.from({ length: concurrency }, () =>
              session(stdioHome, stdReg, (c) => c.callTool({ name: 'search', arguments: { query: 'bench' } }, undefined, { timeout: 30_000 }), { PATH: bunFreePath })
                .then((r) => (text(r).includes('serve_status_only') ? 'serve_status_only' : (r as { isError?: boolean }).isError ? 'error' : 'ok'))
                .catch(() => 'failed'),
            ),
          );
          const sOk = stdOutcomes.filter((o) => o === 'ok').length;
          const sStatusOnly = stdOutcomes.filter((o) => o === 'serve_status_only').length;
          const sOther = stdOutcomes.length - sOk - sStatusOnly;
          plantedBugStdio = {
            sessions: concurrency,
            ok: sOk,
            serve_status_only: sStatusOnly,
            other: sOther,
            caught_failure: sOk >= 1 && sStatusOnly >= 1 && sOther === 0,
          };
        }
      } finally {
        rmSync(stdioHome, { recursive: true, force: true });
      }
    }

    if (last) {
      await last.teardown();
      if (!keep) rmSync(last.home, { recursive: true, force: true });
      last = null;
    }

    const totals = results.filter((r) => r.ok).map((r) => r.total_s as number).sort((a, b) => a - b);
    const pct = (p: number) => (totals.length ? totals[Math.min(totals.length - 1, Math.ceil((p / 100) * totals.length) - 1)] : null);
    const p50 = pct(50);
    const assetBytes = mirror ? Object.fromEntries(readdirSync(resolve(mirror)).map((n) => [n, statSync(join(resolve(mirror), n)).size])) : null;
    const summary = {
      tag,
      observed_version: observedVersion,
      platform: `${process.platform}-${process.arch}`,
      harness,
      bun_free_path: true,
      network: mirror ? { mirror: true, mbit, rtt_ms: rttMs, asset_bytes: assetBytes } : { mirror: false },
      runs,
      passed: totals.length,
      p50_s: p50,
      p90_s: pct(90),
      under_60s: totals.filter((t) => t < 60).length,
      inspect_hook_count: inspectHookCount,
      core_tools_verified: coreToolsVerified,
      private_boundary_verified: privateBoundaryVerified,
      gateway_turn_verified: gatewayTurnVerified,
      concurrent,
      planted_bug_stdio: plantedBugStdio,
      results,
    };
    const json = JSON.stringify(summary, null, 2);
    if (out) writeFileSync(out, json + '\n');
    console.log(json);

    const concurrentPass = concurrent === null || (concurrent.ok === concurrency && concurrent.serve_status_only === 0 && concurrent.other.length === 0);
    const allPass =
      totals.length === runs &&
      p50 !== null &&
      p50 < 60 &&
      concurrentPass &&
      coreToolsVerified &&
      privateBoundaryVerified &&
      gatewayTurnVerified &&
      (concurrency <= 1 || plantedBugStdio?.caught_failure === true);
    return allPass ? 0 : 1;
  } finally {
    if (last) {
      await last.teardown().catch(() => {});
      if (!keep) rmSync(last.home, { recursive: true, force: true });
    }
    rmSync(bunFreePath, { recursive: true, force: true });
    if (cleanupDir) rmSync(cleanupDir, { recursive: true, force: true });
  }
}

const stableVersion = version ? null : (await (await fetch('https://raw.githubusercontent.com/garrytan/gbrain/stable/VERSION')).text()).trim();
const tag = version ?? (stableVersion ? `v${stableVersion}` : undefined);
if (!tag) throw new Error('could not read the stable release version; pass --version');
const server = mirror ? startMirror(resolve(mirror), tag) : null;

if (harness === 'openclaw') {
  let code = 1;
  try {
    code = await runOpenClawHarness(tag, server);
  } finally {
    server?.stop(true);
  }
  process.exit(code);
}

const results: Array<Record<string, unknown>> = [];
let last: { home: string; reg: Registration } | null = null;

for (let i = 0; i < runs; i++) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-ttfv-'));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    ...(process.env.GH_TOKEN ? { GH_TOKEN: process.env.GH_TOKEN } : {}),
    ...(server ? { GBRAIN_INSTALL_RELEASES_URL: `http://127.0.0.1:${server.port}/releases` } : {}),
  };
  const nonce = `ttfv-${randomBytes(6).toString('hex')}`;
  const t0 = performance.now();
  const install = await sh(['bash', SCRIPT, '--unattended', '--json', '--version', tag, ...(harness === 'none' ? [] : ['--setup', harness])], env);
  const tInstall = performance.now();
  const base = { run: i + 1, install_exit: install.code };
  let row: Record<string, unknown>;
  try {
    if (install.code !== 0) throw new Error(`install exited ${install.code}: ${install.stdout.trim() || install.stderr.trim().split('\n').pop()}`);
    const doc = JSON.parse(install.stdout);
    const reg = registrationFor(home, doc.path);
    await session(home, reg, (c) => c.callTool({ name: 'remember', arguments: { fact: `The bench marker for this run is ${nonce}.`, entity: 'bench-example', provenance: 'install-to-first-value benchmark run' } }, undefined, { timeout: 60_000 }));
    const tRemember = performance.now();
    const hit = await session(home, reg, (c) => c.callTool({ name: 'search', arguments: { query: nonce } }, undefined, { timeout: 60_000 }));
    const tRecall = performance.now();
    if (!text(hit).includes(nonce)) throw new Error(`the recall session did not return ${nonce}: ${text(hit).slice(0, 300)}`);
    row = { ...base, via: doc.via, ok: true, install_s: (tInstall - t0) / 1000, remember_s: (tRemember - tInstall) / 1000, recall_s: (tRecall - tRemember) / 1000, total_s: (tRecall - t0) / 1000 };
    if (last && !keep) rmSync(last.home, { recursive: true, force: true });
    last = { home, reg };
  } catch (e) {
    row = { ...base, ok: false, error: e instanceof Error ? e.message : String(e) };
    if (!keep) rmSync(home, { recursive: true, force: true });
  }
  results.push(row);
  console.error(JSON.stringify(row));
}

let concurrent: { sessions: number; ok: number; serve_status_only: number; other: string[] } | null = null;
if (last && concurrency > 0) {
  const outcomes = await Promise.all(Array.from({ length: concurrency }, () =>
    session(last!.home, last!.reg, (c) => c.callTool({ name: 'search', arguments: { query: 'bench marker' } }, undefined, { timeout: 60_000 }))
      .then((r) => (text(r).includes('serve_status_only') ? 'serve_status_only' : (r as { isError?: boolean }).isError ? 'error' : 'ok'))
      .catch((e) => `failed: ${e instanceof Error ? e.message : String(e)}`)));
  concurrent = { sessions: concurrency, ok: outcomes.filter((o) => o === 'ok').length, serve_status_only: outcomes.filter((o) => o === 'serve_status_only').length, other: outcomes.filter((o) => o !== 'ok' && o !== 'serve_status_only') };
}
if (last && !keep) rmSync(last.home, { recursive: true, force: true });
server?.stop(true);

const totals = results.filter((r) => r.ok).map((r) => r.total_s as number).sort((a, b) => a - b);
const pct = (p: number) => (totals.length ? totals[Math.min(totals.length - 1, Math.ceil((p / 100) * totals.length) - 1)] : null);
const p50 = pct(50);
const assetBytes = mirror ? Object.fromEntries(readdirSync(resolve(mirror)).map((n) => [n, statSync(join(resolve(mirror), n)).size])) : null;
const summary = {
  tag, platform: `${process.platform}-${process.arch}`, harness, network: mirror ? { mirror: true, mbit, rtt_ms: rttMs, asset_bytes: assetBytes } : { mirror: false },
  runs, passed: totals.length, p50_s: p50, p90_s: pct(90), under_60s: totals.filter((t) => t < 60).length, concurrent, results,
};
const json = JSON.stringify(summary, null, 2);
if (out) writeFileSync(out, json + '\n');
console.log(json);
const concurrentPass = concurrent === null || (concurrent.ok === concurrency && concurrent.serve_status_only === 0 && concurrent.other.length === 0);
process.exit(totals.length === runs && p50 !== null && p50 < 60 && concurrentPass ? 0 : 1);
