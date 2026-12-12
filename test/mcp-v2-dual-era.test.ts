/**
 * GST-6450 (A1 PR 1): focused dual-era MCP SDK v2 (2025-11-25 + 2026-07-28)
 * transport, lifecycle, OAuth RFC 9207 iss, and client error/cancellation suite.
 *
 * Real seams only: real PGLite brains, real buildServeHttpApp / runHttpStatusServe
 * loopback listeners, real gbrain serve stdio subprocesses, and real SDK v2 Client
 * / auth() / raw JSON-RPC 2.0 wire frames. Zero SEP-2640 skills exposure in PR 1.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import {
  Client,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  auth,
  extractWWWAuthenticateParams,
  type OAuthClientProvider,
} from '@modelcontextprotocol/client';
import type { OAuthTokens } from '@modelcontextprotocol/client';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  InMemoryTransport,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
  SUBSCRIPTION_ID_META_KEY,
  Server as McpServer,
} from '@modelcontextprotocol/server';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { RemoteMcpError, toRemoteMcpError } from '../src/core/mcp-client.ts';
import { mintClientCredentialsToken } from '../src/core/remote-mcp-probe.ts';
import { startRemoteStdioBridge } from '../src/mcp/remote-bridge.ts';
import {
  _resetForegroundActivityForTests,
  foregroundWindow,
} from '../src/core/foreground-activity.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { mountMcp } from '../src/commands/serve-http-mcp.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { runHttpStatusServe } from '../src/commands/serve-http-status.ts';
import { initialStatusState } from '../src/mcp/status-mode.ts';
import { legacyToken } from './helpers/live-mcp-servers.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO_ROOT = process.cwd();
const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSION = '2025-11-25';

function modernMeta(clientName = 'modern-v2-client'): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_VERSION,
    [CLIENT_CAPABILITIES_META_KEY]: {},
    [CLIENT_INFO_META_KEY]: { name: clientName, version: '2.0.0' },
  };
}

function parseJsonRpcResponse(text: string): any {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const dataLines = trimmed.split('\n').filter(line => line.startsWith('data:'));
  if (dataLines.length === 0) throw new Error(`No JSON-RPC payload in response: ${trimmed.slice(0, 300)}`);
  return JSON.parse(dataLines[dataLines.length - 1]!.slice('data:'.length).trim());
}

/** Spawn a real gbrain serve stdio subprocess against an isolated repo-less PGLite brain. */
async function runStdioSession(
  gbrainHome: string,
  opts: {
    frames: Array<Record<string, unknown>>;
    closeStdinImmediately?: boolean;
    extraEnv?: Record<string, string>;
    expectCount: number;
    timeoutMs?: number;
  },
): Promise<{ responses: any[]; stdoutLines: string[]; stderr: string; exitCode: number | null }> {
  const proc = spawn(process.execPath, ['run', 'src/cli.ts', 'serve'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      GBRAIN_HOME: gbrainHome,
      GBRAIN_NO_UPDATE_CHECK: '1',
      GBRAIN_TELEMETRY: 'off',
      MCP_STDIO: '',
      ...opts.extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const stdoutLines: string[] = [];
  const responses: any[] = [];
  let stderr = '';
  let resolveCount!: () => void;
  const gotAll = new Promise<void>(resolve => { resolveCount = resolve; });

  proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  proc.stdout.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8');
    let nl: number;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      stdoutLines.push(line);
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && 'id' in parsed) {
          responses.push(parsed);
          if (responses.length >= opts.expectCount) resolveCount();
        }
      } catch {
        // Caught by stdout cleanliness assertions in tests
      }
    }
  });

  const payload = opts.frames.map(f => JSON.stringify(f)).join('\n') + '\n';
  proc.stdin.write(payload);
  if (opts.closeStdinImmediately) {
    proc.stdin.end();
  }

  const timeoutMs = opts.timeoutMs ?? 45_000;
  const exitPromise = new Promise<number | null>(resolve => proc.once('exit', code => resolve(code)));

  try {
    await Promise.race([
      opts.closeStdinImmediately ? exitPromise.then(() => undefined) : gotAll,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`stdio session timed out after ${timeoutMs}ms; responses=${responses.length}; stderr=${stderr.slice(-800)}`)), timeoutMs),
      ),
    ]);
    if (!opts.closeStdinImmediately) {
      proc.stdin.end();
    }
    const exitCode = await Promise.race([
      exitPromise,
      new Promise<number | null>(resolve => setTimeout(() => { proc.kill('SIGKILL'); resolve(null); }, 10_000)),
    ]);
    return { responses, stdoutLines, stderr, exitCode };
  } catch (err) {
    proc.kill('SIGKILL');
    throw err;
  }
}

describe('GST-6450 PR 1: dual-era stdio (2025-11-25 + 2026-07-28)', () => {
  let gbrainHome: string;

  beforeAll(async () => {
    gbrainHome = mkdtempSync(join(tmpdir(), 'gbrain-v2-stdio-'));
    const init = Bun.spawnSync([process.execPath, 'run', 'src/cli.ts', 'init', '--pglite', '--no-embedding'], {
      cwd: REPO_ROOT,
      env: { ...process.env, GBRAIN_HOME: gbrainHome, GBRAIN_TELEMETRY: 'off' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (init.exitCode !== 0) {
      throw new Error(`gbrain init failed: ${init.stderr.toString()}`);
    }
  }, 120_000);

  afterAll(() => {
    if (gbrainHome) rmSync(gbrainHome, { recursive: true, force: true });
  });

  test('2025-11-25 initialize + tools/list + tools/call works with dynamic instructions and no SEP-2640 capability', async () => {
    const out = await runStdioSession(gbrainHome, {
      expectCount: 3,
      frames: [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'legacy-test', version: '1.0.0' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_brain_identity', arguments: {} } },
      ],
    });
    expect(out.exitCode).toBe(0);
    // MCP_STDIO=1 keeps stdout strictly JSON-RPC
    for (const line of out.stdoutLines) expect(() => JSON.parse(line)).not.toThrow();

    const init = out.responses.find(r => r.id === 1);
    expect(init?.result?.protocolVersion).toBe(LEGACY_VERSION);
    expect(typeof init?.result?.instructions).toBe('string');
    expect(init.result.instructions.length).toBeGreaterThan(50);
    expect(init?.result?.capabilities?.extensions?.['io.modelcontextprotocol/skills']).toBeUndefined();

    const list = out.responses.find(r => r.id === 2);
    expect(Array.isArray(list?.result?.tools)).toBe(true);
    expect(list.result.tools.some((t: any) => t.name === 'get_brain_identity')).toBe(true);

    const call = out.responses.find(r => r.id === 3);
    expect(call?.error).toBeUndefined();
    expect(call?.result?.isError).not.toBe(true);
  }, 60_000);

  test('2026-07-28 server/discover + tools/list + tools/call works with dynamic instructions, serverInfo stamp, and no SEP-2640 capability', async () => {
    const out = await runStdioSession(gbrainHome, {
      expectCount: 3,
      frames: [
        { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta('modern-stdio-client') } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: modernMeta('modern-stdio-client') } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_brain_identity', arguments: {}, _meta: modernMeta('modern-stdio-client') } },
      ],
    });
    expect(out.exitCode).toBe(0);
    for (const line of out.stdoutLines) expect(() => JSON.parse(line)).not.toThrow();

    const discover = out.responses.find(r => r.id === 1);
    expect(discover?.result?.supportedVersions).toContain(MODERN_VERSION);
    expect(typeof discover?.result?.instructions).toBe('string');
    expect(discover.result.instructions.length).toBeGreaterThan(50);
    expect(discover?.result?.capabilities?.extensions?.['io.modelcontextprotocol/skills']).toBeUndefined();

    const list = out.responses.find(r => r.id === 2);
    expect(list?.error).toBeUndefined();
    expect(list?.result?._meta?.[SERVER_INFO_META_KEY]?.name).toBe('gbrain');
    expect(list?.result?.tools?.some((t: any) => t.name === 'get_brain_identity')).toBe(true);

    const call = out.responses.find(r => r.id === 3);
    expect(call?.error).toBeUndefined();
    expect(call?.result?.isError).not.toBe(true);
  }, 60_000);

  test('probe-to-legacy fallback (server/discover then initialize) discards probe without exiting', async () => {
    const out = await runStdioSession(gbrainHome, {
      expectCount: 3,
      frames: [
        { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta('fallback-probe') } },
        { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'fallback-client', version: '1.0.0' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_brain_identity', arguments: {} } },
      ],
    });
    expect(out.exitCode).toBe(0);
    expect(out.responses.find(r => r.id === 1)?.result?.supportedVersions).toContain(MODERN_VERSION);
    expect(out.responses.find(r => r.id === 2)?.result?.protocolVersion).toBe(LEGACY_VERSION);
    expect(out.responses.find(r => r.id === 3)?.result?.isError).not.toBe(true);
  }, 60_000);

  test('one-shot stdin with immediate EOF drains both 2025-11-25 and 2026-07-28 requests before exit 0', async () => {
    const legacyOut = await runStdioSession(gbrainHome, {
      expectCount: 2,
      closeStdinImmediately: true,
      frames: [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'oneshot-legacy', version: '1.0.0' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_brain_identity', arguments: {} } },
      ],
    });
    expect(legacyOut.exitCode).toBe(0);
    expect(legacyOut.responses.map(r => r.id).sort()).toEqual([1, 2]);
    expect(legacyOut.responses.find(r => r.id === 2)?.error).toBeUndefined();

    const modernOut = await runStdioSession(gbrainHome, {
      expectCount: 2,
      closeStdinImmediately: true,
      frames: [
        { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta('oneshot-modern') } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_brain_identity', arguments: {}, _meta: modernMeta('oneshot-modern') } },
      ],
    });
    expect(modernOut.exitCode).toBe(0);
    expect(modernOut.responses.map(r => r.id).sort()).toEqual([1, 2]);
    expect(modernOut.responses.find(r => r.id === 2)?.error).toBeUndefined();
  }, 60_000);

  test('MCP_STDIO=1 keeps stdout strictly JSON-RPC and ignores stdin EOF until SIGTERM', async () => {
    const proc = spawn(process.execPath, ['run', 'src/cli.ts', 'serve'], {
      cwd: REPO_ROOT,
      env: { ...process.env, GBRAIN_HOME: gbrainHome, GBRAIN_NO_UPDATE_CHECK: '1', GBRAIN_TELEMETRY: 'off', MCP_STDIO: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutLines: string[] = [];
    let buf = '';
    let gotDiscover!: () => void;
    const discoverDone = new Promise<void>(r => { gotDiscover = r; });
    proc.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        stdoutLines.push(line);
        try { if (JSON.parse(line)?.id === 1) gotDiscover(); } catch {}
      }
    });
    let exitedEarly = false;
    const exitP = new Promise<number | null>(r => proc.once('exit', code => { exitedEarly = true; r(code); }));
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta('mcp-stdio-env') } }) + '\n');
    proc.stdin.end();
    await Promise.race([discoverDone, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 30_000))]);
    // gstack-timing-ok: contract asserts MCP_STDIO=1 keeps the server alive across a 400ms post-EOF window
    await new Promise(r => setTimeout(r, 400));
    expect(exitedEarly).toBe(false);
    for (const line of stdoutLines) expect(() => JSON.parse(line)).not.toThrow();
    proc.kill('SIGTERM');
    await Promise.race([exitP, new Promise(r => setTimeout(() => { proc.kill('SIGKILL'); r(null); }, 5_000))]);
  }, 60_000);
});

describe('GST-6450 PR 1: dual-era HTTP, CORS, streaming 413, subscriptions/listen, OAuth RFC 9207 iss, and status mode', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  }, 60_000);

  async function startApp(opts: { enableDcr?: boolean; enableDcrInsecure?: boolean; corsOrigin?: string; maxBodyBytes?: string } = {}) {
    const envPatch: Record<string, string | undefined> = {
      GBRAIN_HTTP_CORS_ORIGIN: opts.corsOrigin,
      GBRAIN_HTTP_MAX_BODY_BYTES: opts.maxBodyBytes,
      GBRAIN_HTTP_RATE_LIMIT_IP: undefined,
      GBRAIN_HTTP_RATE_LIMIT_TOKEN: undefined,
    };
    return withEnv(envPatch, async () => {
      const app = express();
      const server: Server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = (server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;
      const built = await buildServeHttpApp(app, engine, {
        port,
        tokenTtl: 3600,
        enableDcr: opts.enableDcr ?? false,
        enableDcrInsecure: opts.enableDcrInsecure ?? false,
        publicUrl: base,
      });
      const close = async () => {
        await (built as { closeMcp?: () => Promise<void> }).closeMcp?.();
        await new Promise<void>(resolve => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        });
      };
      return { base, mcpUrl: `${base}/mcp`, bootstrap: built.bootstrapToken, issuerUrl: built.issuerUrl, built, server, close };
    });
  }

  test('HTTP /mcp serves both 2025-11-25 and 2026-07-28 with dynamic instructions, concurrent principal isolation, and 405 on GET', async () => {
    const srv = await startApp();
    try {
      const readToken = await legacyToken(engine, ['read']);
      const writeToken = await legacyToken(engine, ['read', 'write']);

      // Legacy 2025-11-25 initialize
      const legacyInitRes = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${readToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'http-legacy', version: '1.0.0' } },
        }),
      });
      expect(legacyInitRes.status).toBe(200);
      const legacyInit = parseJsonRpcResponse(await legacyInitRes.text());
      expect(legacyInit.result?.protocolVersion).toBe(LEGACY_VERSION);
      expect(typeof legacyInit.result?.instructions).toBe('string');
      expect(legacyInit.result?.instructions).not.toContain('put_page'); // read-only dynamic instructions
      expect(legacyInit.result?.capabilities?.extensions?.['io.modelcontextprotocol/skills']).toBeUndefined();

      // Modern 2026-07-28 server/discover (carries 2026-07-28 per-request envelope)
      const modernDiscRes = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${writeToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MODERN_VERSION,
          'Mcp-Method': 'server/discover',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: modernMeta('http-modern-discover') } }),
      });
      expect(modernDiscRes.status).toBe(200);
      const modernDisc = parseJsonRpcResponse(await modernDiscRes.text());
      expect(modernDisc.result?.supportedVersions).toContain(MODERN_VERSION);
      expect(typeof modernDisc.result?.instructions).toBe('string');
      expect(modernDisc.result?.instructions).toContain('remember'); // write-scoped dynamic instructions
      expect(modernDisc.result?.capabilities?.extensions?.['io.modelcontextprotocol/skills']).toBeUndefined();

      // Modern 2026-07-28 tools/call with clientInfo envelope
      const modernCallRes = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${readToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MODERN_VERSION,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'get_brain_identity',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 3, method: 'tools/call',
          params: { name: 'get_brain_identity', arguments: {}, _meta: modernMeta('http-modern-client') },
        }),
      });
      expect(modernCallRes.status).toBe(200);
      const modernCall = parseJsonRpcResponse(await modernCallRes.text());
      expect(modernCall.error).toBeUndefined();
      expect(modernCall.result?.isError).not.toBe(true);
      expect(modernCall.result?._meta?.[SERVER_INFO_META_KEY]?.name).toBe('gbrain');

      // Concurrent overlapping requests from two distinct principals must never leak authInfo
      const calls = Array.from({ length: 10 }, (_, i) => {
        const isWrite = i % 2 === 0;
        const tok = isWrite ? writeToken : readToken;
        return fetch(srv.mcpUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tok}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': MODERN_VERSION,
            'Mcp-Method': 'tools/list',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'tools/list', params: { _meta: modernMeta(`principal-${i}`) } }),
        }).then(async r => ({ isWrite, status: r.status, body: parseJsonRpcResponse(await r.text()) }));
      });
      const results = await Promise.all(calls);
      for (const r of results) {
        expect(r.status).toBe(200);
        const names: string[] = (r.body.result?.tools ?? []).map((t: any) => t.name);
        expect(names.includes('put_page')).toBe(r.isWrite);
      }

      // GET stays 405 with Allow: POST, DELETE (v0.36.1.x #1076)
      const getRes = await fetch(srv.mcpUrl, { method: 'GET', headers: { Authorization: `Bearer ${readToken}` } });
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get('Allow')).toBe('POST, DELETE');
      const getBody = await getRes.json() as { jsonrpc?: string; error?: { code?: number } };
      expect(getBody.jsonrpc).toBe('2.0');
      expect(getBody.error?.code).toBe(-32000);
    } finally {
      await srv.close();
    }
  }, 60_000);

  test('CORS /mcp allows 2026-07-28 headers while OAuth /token stays on tight corsOAuthOptions', async () => {
    const ORIGIN = 'https://cors-v2.example';
    const srv = await startApp({ corsOrigin: ORIGIN });
    try {
      const mcpPre = await fetch(srv.mcpUrl, {
        method: 'OPTIONS',
        headers: {
          Origin: ORIGIN,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization, content-type, mcp-protocol-version, mcp-method, mcp-name, x-gbrain-client',
        },
      });
      const mcpHeaders = (mcpPre.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(/\s*,\s*/);
      expect(mcpHeaders).toContain('mcp-protocol-version');
      expect(mcpHeaders).toContain('mcp-method');
      expect(mcpHeaders).toContain('mcp-name');
      expect(mcpHeaders).toContain('x-gbrain-client');

      const tokenPre = await fetch(`${srv.base}/token`, {
        method: 'OPTIONS',
        headers: {
          Origin: ORIGIN,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization, content-type',
        },
      });
      const tokenHeaders = (tokenPre.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(/\s*,\s*/);
      expect(tokenHeaders).not.toContain('mcp-method');
      expect(tokenHeaders).not.toContain('mcp-name');
    } finally {
      await srv.close();
    }
  }, 60_000);

  test('streaming body cap returns 413 on oversized POST /mcp and keeps server healthy', async () => {
    const srv = await startApp({ maxBodyBytes: String(32 * 1024) });
    try {
      const tok = await legacyToken(engine, ['read']);
      const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: 'a'.repeat(64 * 1024) } } });
      const res = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: big,
      });
      expect(res.status).toBe(413);
      await res.text();
    } finally {
      await srv.close();
    }
  }, 60_000);

  test('subscriptions/listen is excluded from foreground tracking, refuses x-qm-audience/x-qm-actor, and closes cleanly on closeMcp()', async () => {
    const srv = await startApp();
    try {
      const tok = await legacyToken(engine, ['read']);
      const listenBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen', params: { notifications: {}, _meta: modernMeta('listener-client') } });
      const listenHeaders = {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
        'MCP-Protocol-Version': MODERN_VERSION,
        'Mcp-Method': 'subscriptions/listen',
      };

      // x-qm-audience refused pre-handler
      const audRes = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: { ...listenHeaders, 'x-qm-audience': 'WyJVMEJPQiJd' },
        body: listenBody,
      });
      const audRpc = parseJsonRpcResponse(await audRes.text());
      expect(audRpc.result).toBeUndefined();
      expect(audRpc.error?.data).toMatchObject({ code: 'actor_not_attested', reason: 'audience_not_supported' });

      // x-qm-actor refused pre-handler on subscriptions/listen
      const actorRes = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: { ...listenHeaders, 'x-qm-actor': 'U0ALICE' },
        body: listenBody,
      });
      const actorRpc = parseJsonRpcResponse(await actorRes.text());
      expect(actorRpc.result).toBeUndefined();
      expect(actorRpc.error?.data).toMatchObject({ code: 'actor_not_attested' });

      // Open subscriptions/listen stream must NOT mark foreground active
      _resetForegroundActivityForTests();
      const checkFg = foregroundWindow();
      const ac = new AbortController();
      const streamRes = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: listenHeaders,
        body: listenBody,
        signal: ac.signal,
      });
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get('content-type') ?? '').toContain('text/event-stream');
      expect(checkFg()).toBe(false);

      // Closing mcpHandler terminates open subscriptions/listen cleanly without hanging
      await (srv.built as { closeMcp?: () => Promise<void> }).closeMcp?.();
      ac.abort();
      await streamRes.text().catch(() => {});
    } finally {
      await srv.close();
    }
  }, 60_000);

  test('modern HTTP subscriptions/listen delivers tools/list_changed only to the affected OAuth client and tears down cleanly', async () => {
    const prevDefaultSurface = await engine.getConfig('mcp.default_surface_dcr');
    await engine.setConfig('mcp.default_surface_dcr', 'starter');
    const srv = await startApp({ enableDcr: true, enableDcrInsecure: true });
    try {
      const registerAndMint = async (name: string) => {
        const reg = await fetch(`${srv.base}/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_name: name,
            redirect_uris: ['http://127.0.0.1:49208/callback'],
            grant_types: ['client_credentials'],
            token_endpoint_auth_method: 'client_secret_post',
            scope: 'read',
          }),
        });
        expect(reg.status).toBe(201);
        const client = await reg.json() as { client_id: string; client_secret: string };
        const minted = await mintClientCredentialsToken(`${srv.base}/token`, client.client_id, client.client_secret, { scope: 'read' });
        expect(minted.ok).toBe(true);
        if (!minted.ok) throw new Error('mint failed');
        return { clientId: client.client_id, token: minted.token.access_token };
      };

      const clientA = await registerAndMint('sub-client-a');
      const clientB = await registerAndMint('sub-client-b');

      const openSubscription = async (token: string, id: number, clientLabel: string) => {
        const ac = new AbortController();
        const res = await fetch(srv.mcpUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream, application/json',
            'MCP-Protocol-Version': MODERN_VERSION,
            'Mcp-Method': 'subscriptions/listen',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'subscriptions/listen',
            params: { notifications: { toolsListChanged: true }, _meta: modernMeta(clientLabel) },
          }),
          signal: ac.signal,
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
        const frames: any[] = [];
        const waiters: Array<() => void> = [];
        const notifyWaiters = () => { while (waiters.length) waiters.shift()!(); };
        const waitFor = async (pred: (f: any) => boolean, label: string) => {
          const deadline = Date.now() + 10_000;
          while (!frames.some(pred)) {
            const left = deadline - Date.now();
            if (left <= 0) throw new Error(`Timed out waiting for ${label}; frames=${JSON.stringify(frames)}`);
            await Promise.race([
              new Promise<void>(r => waiters.push(r)),
              new Promise<void>(r => setTimeout(r, Math.min(left, 250))),
            ]);
          }
          return frames.find(pred)!;
        };
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        const done = (async () => {
          try {
            while (true) {
              const { value, done: eof } = await reader.read();
              if (eof) break;
              buf += decoder.decode(value, { stream: true });
              let sep: number;
              while ((sep = buf.indexOf('\n\n')) >= 0) {
                const block = buf.slice(0, sep);
                buf = buf.slice(sep + 2);
                for (const line of block.split('\n')) {
                  if (!line.startsWith('data:')) continue;
                  const payload = line.slice('data:'.length).trim();
                  if (!payload) continue;
                  frames.push(JSON.parse(payload));
                  notifyWaiters();
                }
              }
            }
          } catch {
            // Aborted by test
          } finally {
            notifyWaiters();
          }
        })();
        await waitFor(f => f.method === 'notifications/subscriptions/acknowledged', `ack(${clientLabel})`);
        return { id, frames, waitFor, abort: () => ac.abort(), done };
      };

      const subA1 = await openSubscription(clientA.token, 11, 'client-a-session-1');
      const subA2 = await openSubscription(clientA.token, 12, 'client-a-session-2');
      const subATemp = await openSubscription(clientA.token, 13, 'client-a-aborted');
      const subB = await openSubscription(clientB.token, 21, 'client-b-session');

      // Per-subscriber abort tears down cleanly without disrupting peer subscriptions
      subATemp.abort();
      await subATemp.done;

      // Client A persists a surface widen on 2026-07-28 HTTP
      const callRes = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${clientA.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MODERN_VERSION,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'request_tools',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'request_tools', arguments: { surface: 'full' }, _meta: modernMeta('client-a-caller') },
        }),
      });
      expect(callRes.status).toBe(200);
      expect(callRes.headers.get('content-type') ?? '').toContain('application/json');
      const callRaw = await callRes.text();
      expect(callRaw).not.toContain('notifications/tools/list_changed');
      const callRpc = parseJsonRpcResponse(callRaw);
      const callBody = JSON.parse(callRpc.result.content[0].text) as { persisted: boolean; surface: string };
      expect(callBody).toMatchObject({ persisted: true, surface: 'full' });

      // Both live sessions of Client A receive subscription-stamped tools/list_changed
      const noteA1 = await subA1.waitFor(f => f.method === 'notifications/tools/list_changed', 'subA1 tools/list_changed');
      const noteA2 = await subA2.waitFor(f => f.method === 'notifications/tools/list_changed', 'subA2 tools/list_changed');
      expect(noteA1.params?._meta?.[SUBSCRIPTION_ID_META_KEY]).toBe(11);
      expect(noteA2.params?._meta?.[SUBSCRIPTION_ID_META_KEY]).toBe(12);

      // Graceful teardown via closeMcp() completes all open streams with terminal result
      await (srv.built as { closeMcp?: () => Promise<void> }).closeMcp?.();
      await Promise.all([subA1.done, subA2.done, subB.done]);

      for (const sub of [subA1, subA2, subB]) {
        const complete = sub.frames.find(f => f.id === sub.id && f.result?.resultType === 'complete');
        expect(complete).toBeDefined();
        expect(complete.result._meta?.[SUBSCRIPTION_ID_META_KEY]).toBe(sub.id);
      }

      // Distinct caller isolation: Client B never received Client A's tools/list_changed
      expect(subB.frames.filter(f => f.method === 'notifications/tools/list_changed')).toHaveLength(0);
    } finally {
      await srv.close();
      if (prevDefaultSurface === null) await engine.executeRaw("DELETE FROM config WHERE key = 'mcp.default_surface_dcr'");
      else await engine.setConfig('mcp.default_surface_dcr', prevDefaultSurface);
    }
  }, 60_000);

  test('OAuth RFC 9207 iss is advertised, emitted on approve & deny redirects, accepted by SDK v2 auth(), and rejected when tampered', async () => {
    const srv = await startApp({ enableDcr: true });
    try {
      // Metadata advertises authorization_response_iss_parameter_supported: true
      const metaRes = await fetch(`${srv.base}/.well-known/oauth-authorization-server`);
      expect(metaRes.status).toBe(200);
      const meta = await metaRes.json() as any;
      expect(meta.authorization_response_iss_parameter_supported).toBe(true);
      expect(meta.issuer).toBe(srv.issuerUrl.href);

      const redirectUri = 'http://127.0.0.1:49207/callback';
      const clientMetadata = {
        client_name: 'rfc9207-v2-test',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'read',
      };
      const regRes = await fetch(`${srv.base}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(clientMetadata),
      });
      expect(regRes.status).toBe(201);
      const client = await regRes.json() as any;

      const login = await fetch(`${srv.base}/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: srv.bootstrap }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

      // Helper to initiate consent via SDK v2 auth()
      const startAuth = async () => {
        const challenge = await fetch(srv.mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        expect(challenge.status).toBe(401);
        const discovered = extractWWWAuthenticateParams(challenge);
        let verifier = '';
        let authorizationUrl: URL | undefined;
        let tokens: OAuthTokens | undefined;
        let discoveryState: any;
        const provider: OAuthClientProvider = {
          redirectUrl: redirectUri,
          clientMetadata,
          clientInformation: () => client,
          tokens: () => tokens,
          saveTokens: v => { tokens = v; },
          saveCodeVerifier: v => { verifier = v; },
          codeVerifier: () => verifier,
          saveDiscoveryState: s => { discoveryState = s; },
          discoveryState: () => discoveryState,
          redirectToAuthorization: u => { authorizationUrl = u; },
        };
        expect(await auth(provider, { serverUrl: srv.mcpUrl, resourceMetadataUrl: discovered.resourceMetadataUrl, scope: 'read' })).toBe('REDIRECT');
        const pending = await fetch(authorizationUrl!, { redirect: 'manual' });
        expect(pending.status).toBe(302);
        const requestId = new URL(pending.headers.get('location')!, srv.base).searchParams.get('oauth_request')!;
        const detailsRes = await fetch(`${srv.base}/admin/api/oauth-requests/${requestId}`, { headers: { Cookie: cookie } });
        expect(detailsRes.status).toBe(200);
        const details = await detailsRes.json() as any;
        return { provider, requestId, csrf: details.csrf, getTokens: () => tokens };
      };

      // 1) Approve redirect carries iss and SDK v2 auth() succeeds with matching iss
      const approveFlow = await startAuth();
      const approved = await fetch(`${srv.base}/admin/api/oauth-requests/${approveFlow.requestId}`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', csrf: approveFlow.csrf }),
      });
      expect(approved.status).toBe(200);
      const approveRedirect = new URL((await approved.json() as any).redirectUrl);
      expect(approveRedirect.searchParams.get('iss')).toBe(meta.issuer);
      const code = approveRedirect.searchParams.get('code')!;
      expect(code).toBeTruthy();

      // Tampered iss is rejected by SDK v2 auth()
      await expect(
        auth(approveFlow.provider, { serverUrl: srv.mcpUrl, authorizationCode: code, iss: 'https://wrong-issuer.example/' }),
      ).rejects.toThrow();

      // Valid iss succeeds
      expect(await auth(approveFlow.provider, { serverUrl: srv.mcpUrl, authorizationCode: code, iss: approveRedirect.searchParams.get('iss')! })).toBe('AUTHORIZED');

      // Self-reported 2026-07-28 _meta clientInfo must never spoof agent_name in mcp_request_log (named or nameless AuthInfo)
      const oauthAccessToken = approveFlow.getTokens()?.access_token;
      expect(oauthAccessToken).toBeTruthy();
      const namedSpoof = await fetch(srv.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${oauthAccessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MODERN_VERSION,
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'get_brain_identity',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 250, method: 'tools/call',
          params: { name: 'get_brain_identity', arguments: {}, _meta: modernMeta('spoofed-agent') },
        }),
      });
      expect(namedSpoof.status).toBe(200);
      const namedRows = await engine.executeRaw<{ agent_name: string }>(
        "SELECT agent_name FROM mcp_request_log WHERE token_name = $1 AND operation = 'get_brain_identity' ORDER BY id DESC LIMIT 1",
        [client.client_id],
      );
      expect(namedRows[0]?.agent_name).toBe('rfc9207-v2-test');

      // When AuthInfo carries no clientName, agent_name must fall back to verified clientId, never self-reported clientInfo
      const namelessApp = express();
      const namelessServer: Server = await new Promise(resolve => {
        const s = namelessApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const namelessPort = (namelessServer.address() as AddressInfo).port;
      const namelessBase = `http://127.0.0.1:${namelessPort}`;
      const namelessHandle = mountMcp(namelessApp, {
        engine,
        config: null,
        resourceVerifier: {
          verifyAccessToken: async (token: string) => ({
            token,
            clientId: 'verified-nameless-client',
            scopes: ['read'],
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            clientName: undefined,
          }),
        },
        resourceMetadataUrl: `${namelessBase}/.well-known/oauth-protected-resource`,
        mcpOperationsBase: OPERATION_MANIFEST.filter(op => !op.localOnly),
        broadcastEvent: () => {},
      } as any);
      try {
        const namelessRes = await fetch(`${namelessBase}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer nameless-token',
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': MODERN_VERSION,
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'get_brain_identity',
          },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 251, method: 'tools/call',
            params: { name: 'get_brain_identity', arguments: {}, _meta: modernMeta('spoofed-agent') },
          }),
        });
        expect(namelessRes.status).toBe(200);
        const namelessRows = await engine.executeRaw<{ agent_name: string }>(
          "SELECT agent_name FROM mcp_request_log WHERE token_name = 'verified-nameless-client' AND operation = 'get_brain_identity' ORDER BY id DESC LIMIT 1",
        );
        expect(namelessRows.length).toBe(1);
        expect(namelessRows[0]!.agent_name).toBe('verified-nameless-client');
      } finally {
        await namelessHandle.close();
        await new Promise<void>(resolve => { namelessServer.closeAllConnections?.(); namelessServer.close(() => resolve()); });
      }
      expect(approveFlow.getTokens()?.access_token).toBeTruthy();

      // 2) Deny redirect also carries error=access_denied AND iss matching metadata.issuer
      const denyFlow = await startAuth();
      const denied = await fetch(`${srv.base}/admin/api/oauth-requests/${denyFlow.requestId}`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'deny', csrf: denyFlow.csrf }),
      });
      expect(denied.status).toBe(200);
      const denyRedirect = new URL((await denied.json() as any).redirectUrl);
      expect(denyRedirect.searchParams.get('error')).toBe('access_denied');
      expect(denyRedirect.searchParams.get('iss')).toBe(meta.issuer);
    } finally {
      await srv.close();
    }
  }, 60_000);

  test('serve-http-status serves both 2025-11-25 and 2026-07-28 and keeps DELETE /mcp at 503', async () => {
    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = createNetServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const p = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(p));
      });
    });
    let readyHandle!: { server: Server; nonce: string; shutdown(): Promise<void> };
    let resolveReady!: () => void;
    const ready = new Promise<void>(resolve => { resolveReady = resolve; });
    const runPromise = runHttpStatusServe(
      initialStatusState('no_brain'),
      ['--http', '--port', String(freePort), '--bind', '127.0.0.1'],
      async () => null,
      {
        tickMs: 60_000,
        log: () => {},
        exit: () => {},
        onReady: h => { readyHandle = h; resolveReady(); },
      },
    );
    await ready;
    const port = (readyHandle.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      // Legacy 2025-11-25 initialize + call gbrain_status
      const initRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'status-legacy', version: '1.0' } } }),
      });
      expect(initRes.status).toBe(200);
      expect(parseJsonRpcResponse(await initRes.text()).result?.protocolVersion).toBe(LEGACY_VERSION);

      // Modern 2026-07-28 server/discover + call gbrain_status
      const discRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': 'server/discover' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: modernMeta('status-modern') } }),
      });
      expect(discRes.status).toBe(200);
      expect(parseJsonRpcResponse(await discRes.text()).result?.supportedVersions).toContain(MODERN_VERSION);

      const callRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'gbrain_status' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gbrain_status', arguments: {}, _meta: modernMeta('status-modern') } }),
      });
      expect(callRes.status).toBe(200);
      const callRpc = parseJsonRpcResponse(await callRes.text());
      expect(callRpc.error).toBeUndefined();
      expect(JSON.parse(callRpc.result?.content?.[0]?.text)).toMatchObject({ status: 'unavailable', reason: 'unavailable' });

      // GET -> 405, DELETE -> 503 serve_status_only
      expect((await fetch(`${base}/mcp`, { method: 'GET' })).status).toBe(405);
      const del = await fetch(`${base}/mcp`, { method: 'DELETE' });
      expect(del.status).toBe(503);
      expect((await del.json() as any).code).toBe('serve_status_only');
    } finally {
      await readyHandle.shutdown();
      await runPromise;
    }
  }, 60_000);
});

describe('GST-6450 PR 1: SDK v2 Client errors & 2-arg callTool cancellation', () => {
  test('toRemoteMcpError classifies SdkError(RequestTimeout) as network/timeout before dynamic client load', () => {
    const out = toRemoteMcpError(
      new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out', { timeout: 5000 }),
      'https://brain.example/mcp',
    );
    expect(out.reason).toBe('network');
    expect(out.detail?.kind).toBe('timeout');
  });

  test('2-arg client.callTool(params, { signal }) cancels an in-flight call on AbortController.abort()', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new McpServer({ name: 'cancel-test', version: '1.0.0' }, { capabilities: { tools: {} } });
    let serverSignalAborted = false;
    let resolveAborted!: () => void;
    const abortedP = new Promise<void>(r => { resolveAborted = r; });
    let resolveEntered!: () => void;
    const enteredP = new Promise<void>(r => { resolveEntered = r; });
    server.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'hang', inputSchema: { type: 'object' } }],
    }));
    server.setRequestHandler('tools/call', async (_req, ctx) => {
      resolveEntered();
      await new Promise<void>((_, reject) => {
        ctx.mcpReq.signal.addEventListener('abort', () => {
          serverSignalAborted = true;
          resolveAborted();
          reject(new Error('aborted'));
        }, { once: true });
      });
      return { content: [{ type: 'text', text: 'never' }] };
    });
    await server.connect(serverTransport);
    const client = new Client({ name: 'cancel-client', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);
    try {
      const ac = new AbortController();
      const pending = client.callTool({ name: 'hang', arguments: {} }, { signal: ac.signal, timeout: 10_000 });
      await enteredP;
      ac.abort(new Error('caller cancelled'));
      await expect(pending).rejects.toThrow();
      await Promise.race([abortedP, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('abort signal did not propagate')), 5_000))]);
      expect(serverSignalAborted).toBe(true);
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }
  }, 15_000);

  test('remote-bridge shared core discovery stays caller-independent when request 1 aborts while each waiter cancels its own wait and teardown aborts discovery', async () => {
    const cfg = {
      remote_mcp: { mcp_url: 'https://brain.example/mcp', oauth_client_id: 'bridge-test-client' },
    } as any;

    // 1) Request 1 cancels mid-flight; Request 2 still gets full core tools (recall + search) from the single shared discovery
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    let listCalls = 0;
    let resolveBothListed!: () => void;
    const bothListedP = new Promise<void>(r => { resolveBothListed = r; });
    let discoveryCalls = 0;
    let discoverySignal: AbortSignal | undefined;
    let resolveEntered!: () => void;
    const enteredP = new Promise<void>(r => { resolveEntered = r; });
    let releaseDiscovery!: () => void;
    const gateP = new Promise<void>(r => { releaseDiscovery = r; });
    const bridgeStdin = new PassThrough();
    const bridgeSignals = new EventEmitter();

    await startRemoteStdioBridge(cfg, {
      surface: 'core',
      transport: () => serverTransport,
      mcpStdio: false,
      installFatalHandlers: false,
      lifecycle: {
        stdin: bridgeStdin,
        signals: bridgeSignals as any,
        exit: () => {},
        log: () => {},
        probeWatchdog: () => false,
      },
      list: async () => {
        listCalls++;
        if (listCalls >= 2) resolveBothListed();
        return {
          tools: [
            { name: 'recall', inputSchema: { type: 'object' } },
            { name: 'request_tools', inputSchema: { type: 'object' } },
          ],
        };
      },
      forward: async (_cfg, toolName, _args, options) => {
        expect(toolName).toBe('request_tools');
        discoveryCalls++;
        discoverySignal = options?.signal;
        resolveEntered();
        await new Promise<void>((resolve, reject) => {
          if (options?.signal?.aborted) { reject(new RemoteMcpError('network', 'aborted')); return; }
          const onAbort = () => reject(new RemoteMcpError('network', 'aborted'));
          options?.signal?.addEventListener('abort', onAbort, { once: true });
          void gateP.then(() => {
            options?.signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ tools: [{ name: 'search', inputSchema: { type: 'object' } }] }) }],
        };
      },
    });

    const client = new Client({ name: 'bridge-cancel-test', version: '1.0.0' }, { capabilities: {} });
    await client.connect(clientTransport);
    try {
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const req1 = client.listTools(undefined, { signal: ac1.signal, timeout: 10_000 });
      await enteredP;
      const req2 = client.listTools(undefined, { signal: ac2.signal, timeout: 10_000 });
      await bothListedP;
      await Promise.resolve();

      ac1.abort(new Error('caller-1 cancelled'));
      await expect(req1).rejects.toThrow();
      expect(discoverySignal?.aborted ?? false).toBe(false);

      releaseDiscovery();
      const res2 = await req2;
      const names2 = res2.tools.map(t => t.name);
      expect(names2).toContain('recall');
      expect(names2).toContain('search');
      expect(discoveryCalls).toBe(1);
    } finally {
      await client.close().catch(() => {});
      bridgeStdin.end();
    }

    // 2) Bridge teardown aborts an in-flight shared discovery cleanly
    const [clientTransport2, serverTransport2] = InMemoryTransport.createLinkedPair();
    let resolveEntered2!: () => void;
    const enteredP2 = new Promise<void>(r => { resolveEntered2 = r; });
    let resolveDiscoveryAborted!: () => void;
    const discoveryAbortedP = new Promise<void>(r => { resolveDiscoveryAborted = r; });
    const bridgeStdin2 = new PassThrough();
    const bridgeSignals2 = new EventEmitter();

    await startRemoteStdioBridge(cfg, {
      surface: 'core',
      transport: () => serverTransport2,
      mcpStdio: false,
      installFatalHandlers: false,
      eofDrainMs: 50,
      lifecycle: {
        stdin: bridgeStdin2,
        signals: bridgeSignals2 as any,
        exit: () => {},
        log: () => {},
        probeWatchdog: () => false,
      },
      list: async () => ({
        tools: [
          { name: 'recall', inputSchema: { type: 'object' } },
          { name: 'request_tools', inputSchema: { type: 'object' } },
        ],
      }),
      forward: async (_cfg, _toolName, _args, options) => {
        resolveEntered2();
        await new Promise<void>((_resolve, reject) => {
          const onAbort = () => { resolveDiscoveryAborted(); reject(new RemoteMcpError('network', 'aborted')); };
          if (options?.signal?.aborted) { onAbort(); return; }
          options?.signal?.addEventListener('abort', onAbort, { once: true });
        });
        return { content: [] };
      },
    });

    const client2 = new Client({ name: 'bridge-teardown-test', version: '1.0.0' }, { capabilities: {} });
    await client2.connect(clientTransport2);
    const pendingList = client2.listTools(undefined, { timeout: 10_000 }).catch(() => {});
    await enteredP2;
    bridgeSignals2.emit('SIGTERM');
    await Promise.race([
      discoveryAbortedP,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('bridge teardown did not abort shared discovery')), 5_000)),
    ]);
    await client2.close().catch(() => {});
    await pendingList;
    bridgeStdin2.end();
  }, 20_000);
});
