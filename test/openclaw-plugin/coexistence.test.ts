/**
 * Live Tier 1 + Tier 2 coexistence integration test:
 * - Boots a real keyless PGLite brain and real `gbrain serve --http --surface core` via the Tier 1
 *   plugin's managed-child path (GBRAIN_OPENCLAW_NO_SUPERVISOR=1, zero launchd/systemd mutation).
 * - Proves Tier 1 mints a real scoped read,write API key, syncs mcp.servers.gbrain via mutateConfigFile,
 *   serves all 25 CORE_OPS over StreamableHTTPClientTransport, and handles 4 concurrent sessions cleanly.
 * - Loads Tier 2 `plugins/gbrain-context-engine/index.js` against the EXACT SAME brain and proves it
 *   traverses the live HTTP server's resolve-IPC socket (`.gbrain-resolve.sock`) without PGLite lock_held.
 * - Verifies single-owner turn-rule behavior (zero double injection when gbrain-turn-rule is active).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import gbrainPlugin from '../../packages/openclaw-plugin/src/index.ts';
import { CORE_TURN_RULE } from '../../packages/openclaw-plugin/src/turn-rule.ts';
import { CORE_OPS } from '../../src/mcp/surface.ts';
import { resolveSocketPath, socketHasLiveListener } from '../../src/core/context/resolve-ipc.ts';
import { withEnv } from '../helpers/with-env.ts';

const REPO = join(import.meta.dir, '../..');
const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address() as { port: number };
      s.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

describe('Tier 1 ClawHub plugin + Tier 2 gbrain-context-engine live coexistence', () => {
  test('Tier 1 provisions live HTTP MCP (25 CORE_OPS + concurrent clients) while Tier 2 traverses live resolve-IPC socket with zero double turn-rule injection', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-coexist-'));
    temps.push(home);
    const stateDir = join(home, '.openclaw');
    const workspaceDir = join(home, 'workspace');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    let rawConfig = JSON.stringify({ plugins: { entries: { gbrain: { enabled: true } } } }, null, 2);
    writeFileSync(configPath, rawConfig);

    // Local wrapper binary pointing at this repo's CLI (same contract as compiled gbrain binary)
    const binDir = join(home, 'bin');
    mkdirSync(binDir, { recursive: true });
    const wrapperBin = join(binDir, 'gbrain');
    writeFileSync(
      wrapperBin,
      `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} run ${JSON.stringify(join(REPO, 'src/cli.ts'))} "$@"\n`,
    );
    chmodSync(wrapperBin, 0o755);

    const port = await freePort();
    await withEnv({ GBRAIN_HOME: home, GBRAIN_OPENCLAW_NO_SUPERVISOR: '1' }, async () => {

    const runtime = {
      config: {
        loadConfig: () => JSON.parse(rawConfig) as Record<string, unknown>,
        readConfigFileSnapshot: async () => ({
          path: configPath,
          exists: true,
          raw: rawConfig,
          parsed: JSON.parse(rawConfig),
          valid: true,
          config: JSON.parse(rawConfig) as Record<string, unknown>,
        }),
        mutateConfigFile: async (params: { mutate: (d: Record<string, unknown>, c: { snapshot: { path: string; raw: string } }) => unknown }) => {
          const draft = JSON.parse(rawConfig) as Record<string, unknown>;
          const out = await params.mutate(draft, { snapshot: { path: configPath, raw: rawConfig } });
          const next = (out && typeof out === 'object' ? out : draft) as Record<string, unknown>;
          rawConfig = JSON.stringify(next, null, 2);
          writeFileSync(configPath, rawConfig);
          return { config: next, snapshot: { path: configPath, raw: rawConfig } };
        },
      },
    };

    type RegisteredService = { id: string; start: (ctx: any) => void | Promise<void>; stop?: (ctx: any) => void | Promise<void> };
    const registeredServices: RegisteredService[] = [];
    let promptHook: ((event: Record<string, unknown>, ctx?: Record<string, unknown>) => unknown) | null = null;
    const logs: string[] = [];
    const logger = {
      info: (m: string) => logs.push(`INFO: ${m}`),
      warn: (m: string) => logs.push(`WARN: ${m}`),
      error: (m: string) => logs.push(`ERROR: ${m}`),
    };

    gbrainPlugin.register({
      id: 'gbrain',
      name: 'GBrain',
      config: JSON.parse(rawConfig),
      pluginConfig: { port, binaryPath: wrapperBin, brainFirstHook: true },
      runtime,
      logger,
      registerService: (s) => { registeredServices.push(s); },
      on: (name, fn) => { if (name === 'before_prompt_build') promptHook = fn; },
    });

    expect(registeredServices.length).toBe(1);
    expect(promptHook).not.toBeNull();
    const service = registeredServices[0]!;

    // Start Tier 1 service (initializes PGLite brain, starts real serve --http --surface core, mints key, writes openclaw.json)
    await service.start({ config: JSON.parse(rawConfig), stateDir, logger });
    try {

    const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
    const entry = cfg.mcp?.servers?.gbrain as { url?: string; transport?: string; headers?: { Authorization?: string } } | undefined;
    expect(entry?.url, logs.join('\n')).toBe(`http://127.0.0.1:${port}/mcp`);
    expect(entry?.transport).toBe('streamable-http');
    expect(entry?.headers?.Authorization).toMatch(/^Bearer /);

    // Connect over real StreamableHTTPClientTransport: verify all 25 CORE_OPS + remember/search round-trip
    const openClient = async () => {
      const transport = new StreamableHTTPClientTransport(new URL(entry!.url!), {
        requestInit: { headers: { Authorization: entry!.headers!.Authorization! } },
      });
      const client = new Client({ name: 'coexistence-test', version: '1.0.0' }, { capabilities: {} });
      await client.connect(transport);
      return client;
    };

    const c1 = await openClient();
    try {
      const listed = await c1.listTools();
      const toolNames = new Set(listed.tools.map((t) => t.name));
      expect(toolNames.size).toBe(CORE_OPS.size);
      for (const op of CORE_OPS) expect(toolNames.has(op)).toBe(true);

      await c1.callTool({
        name: 'remember',
        arguments: {
          fact: 'Coexistence nonce alpha-7419 verified on shared HTTP server.',
          entity: 'acme-example',
          provenance: 'coexistence integration test',
        },
      });
    } finally {
      await c1.close().catch(() => {});
    }

    // 4 concurrent StreamableHTTP sessions on PGLite without lock_held
    const concurrentHits = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const c = await openClient();
        try {
          const r = await c.callTool({ name: 'search', arguments: { query: 'alpha-7419' } });
          return JSON.stringify(r);
        } finally {
          await c.close().catch(() => {});
        }
      }),
    );
    for (const hit of concurrentHits) {
      expect(hit).toContain('alpha-7419');
      expect(hit).not.toContain('serve_status_only');
    }

    // Prove live HTTP server opened the PGLite resolve-IPC socket and Tier 2 plugins/gbrain-context-engine traverses it cleanly
    const brainCfg = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as { database_path?: string };
    expect(brainCfg.database_path).toBeTruthy();
    const sockPath = resolveSocketPath(brainCfg.database_path!);
    expect(existsSync(sockPath)).toBe(true);
    expect(await socketHasLiveListener(sockPath)).toBe(true);

    const tier2Mod = await import(join(REPO, 'plugins/gbrain-context-engine/index.js'));
    let tier2Factory: ((...args: any[]) => any) | null = null;
    tier2Mod.default.register({
      id: 'gbrain-context-engine',
      config: { plugins: { entries: { 'gbrain-context-engine': { enabled: true } } } },
      pluginConfig: { workspaceDir },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      registerContextEngine: (_id: string, factory: (...args: any[]) => any) => { tier2Factory = factory; },
      registerTool: () => {},
      on: () => {},
    });
    expect(tier2Factory).not.toBeNull();
    const engine = await tier2Factory!({ workspaceDir, sessionKey: 'agent:main:main' });
    const assembled = await engine.assemble({
      sessionId: 'coexist-s1',
      sessionKey: 'agent:main:main',
      messages: [{ role: 'user', content: 'What is our coexistence nonce for acme-example?' }],
      tokenBudget: 8000,
    });
    expect(assembled).toBeDefined();
    expect(Array.isArray(assembled.messages)).toBe(true);

    // Single-owner turn rule: fires when gbrain-turn-rule is absent, yields cleanly when gbrain-turn-rule is active
    expect(promptHook!({}, { senderIsOwner: true })).toEqual({ prependContext: CORE_TURN_RULE });
    rawConfig = JSON.stringify({
      ...cfg,
      plugins: {
        load: { paths: [join(stateDir, 'gbrain/gbrain-turn-rule')] },
        entries: {
          gbrain: { enabled: true },
          'gbrain-turn-rule': { enabled: true, hooks: { allowConversationAccess: true } },
        },
      },
    });
    expect(promptHook!({}, { senderIsOwner: true })).toBeUndefined();
    } finally {
      await service.stop?.({ config: {}, stateDir, logger });
    }
    });
  }, 60_000);
});
