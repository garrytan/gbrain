/**
 * The official MCP SDK client reports no protocol error on any server a login can reach: `gbrain serve`,
 * `gbrain serve --http` and the bearer-token HTTP server. A server that answers a notification fails here,
 * because the SDK reports a reply without an id as an `invalid_union` error.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const NOTIFICATION = { jsonrpc: '2.0', method: 'notifications/initialized' } as const;

/** Connects, sends one more notification, then asks three things at once. */
async function session(transport: Transport, call: { name: string; arguments: Record<string, unknown> }) {
  const client = new Client({ name: 'sdk-protocol-test', version: '1.0.0' }, { capabilities: {} });
  const errors: string[] = [];
  client.onerror = error => { errors.push(error.message); };
  try {
    await client.connect(transport);
    await client.notification({ method: 'notifications/initialized' });
    const [listed, called, unknown] = await Promise.all([client.listTools(), client.callTool(call), client.callTool({ name: 'no_such_tool', arguments: {} })]);
    return { errors, tools: listed.tools.map(t => t.name), refused: called.isError === true, text: JSON.stringify(called.content), unknownRefused: unknown.isError === true, unknownText: JSON.stringify(unknown.content) };
  } finally {
    await client.close();
  }
}

describe('official MCP SDK client over HTTP', () => {
  let engine: PGLiteEngine;
  let server: Server;
  let bearerServer: Awaited<ReturnType<typeof startHttpTransport>>;
  const at: Record<string, string> = {};
  const token: Record<string, string> = {};

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example keeps the lighthouse note.', timeline: '', frontmatter: {} } as never);
    token.memory = (await mintLegacyToken(engine, { name: 'memory-token', scopes: ['read'], takesHolders: ['world'] })).token;
    token.work = (await mintLegacyToken(engine, { name: 'work-token', scopes: ['work_read'], takesHolders: ['world'] })).token;
    const app = express();
    await buildServeHttpApp(app, engine, { port: 0, tokenTtl: 3600, enableDcr: false, surface: 'full' } as never);
    server = await new Promise<Server>(done => { const s = app.listen(0, '127.0.0.1', () => done(s)); });
    at['serve --http'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    bearerServer = await startHttpTransport({ port: 0, engine, surface: 'full' } as never);
    at['bearer server'] = `http://127.0.0.1:${bearerServer.port}/mcp`;
  }, 120_000);
  afterAll(async () => {
    bearerServer?.stop(true);
    server?.closeAllConnections();
    await new Promise<void>(done => server ? server.close(() => done()) : done());
    await engine?.disconnect();
  }, 60_000);

  const headers = (login: string) => ({ authorization: `Bearer ${token[login]}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' });

  for (const name of ['serve --http', 'bearer server']) {
    for (const login of ['memory', 'work']) {
      test(`${name}, ${login} login: no protocol error, and each reply reaches its own request`, async () => {
        const got = await session(new StreamableHTTPClientTransport(new URL(at[name]!), { requestInit: { headers: { authorization: `Bearer ${token[login]}` } } }),
          { name: 'get_page', arguments: { slug: 'people/alice-example' } });
        expect(got.errors).toEqual([]);
        expect(got.unknownRefused).toBe(true);
        expect(got.unknownText.includes('no_such_tool')).toBe(login === 'memory');
        expect(got.tools.includes('get_page')).toBe(login === 'memory');
        expect(got.refused).toBe(login === 'work');
        expect(got.text.includes('lighthouse')).toBe(login === 'memory');
      });

      test(`${name}, ${login} login: a notification gets no reply`, async () => {
        const res = await fetch(at[name]!, { method: 'POST', headers: headers(login), body: JSON.stringify(NOTIFICATION) });
        expect([202, 204]).toContain(res.status);
        expect(await res.text()).toBe('');
      });
    }
  }
});

describe('official MCP SDK client over stdio', () => {
  let home = '';
  let env: Record<string, string> = {};
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'gb-sdk-protocol-'));
    const inherited = Object.entries(process.env).filter((kv): kv is [string, string] => kv[1] !== undefined && !/^(GBRAIN_|DATABASE_URL$)/.test(kv[0]));
    env = { ...Object.fromEntries(inherited), HOME: home, GBRAIN_HOME: home, GBRAIN_SWEEP: '0', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SERVE_SYNC_IPC: '0' };
    const init = Bun.spawnSync([process.execPath, CLI, 'init', '--pglite', '--no-embedding'], { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
    if (init.exitCode !== 0) throw new Error(`gbrain init exited ${init.exitCode}: ${init.stderr.toString()}`);
  }, 120_000);
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('gbrain serve: no protocol error, no reply to a notification, and each reply reaches its own request', async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'serve'], cwd: home, stderr: 'ignore', env });
    const got = await session(transport, { name: 'get_page', arguments: { slug: 'people/nobody-example' } });
    expect(got.errors).toEqual([]);
    expect(got.unknownRefused).toBe(true);
    expect(got.unknownText).toContain('no_such_tool');
    expect(got.tools).toContain('get_page');
    expect(got.refused).toBe(true);
    expect(got.text).toContain('nobody-example');
  }, 120_000);
});
