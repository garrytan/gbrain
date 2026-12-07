/**
 * The owner-only gate of `gbrain serve --http` and the legacy HTTP transport when the serving process is a second
 * process on the brain host: another process owns the multi-user Rust brain, and this one reaches it as the owner's
 * client (owner-ipc), with no store of its own to open a principal session in. A member's calls from such a process
 * cross the owner socket as hand reads (owner-ipc/routes.ts OWNER_IPC_REMOTE_HAND_READS), which the brain server does
 * not yet scope by itself, so a member key stays out here until it does (ruled 2026-11-28); members get in on the
 * process that owns the store (rust-serve-http*.serial.test.ts). Without the gate, another member's key got in here
 * with no session.
 *
 * Mode: this process sets GBRAIN_RUST_MULTIUSER=1 in-run (after the preload) and spawns the owner with it; the test
 * asserts the child owns a multi-user store and this engine is its client with `brainMultiuser` true.
 *
 * 1. Protects: on an owner's client, the owner's own key gets in and still reads the owner's private page and a page
 *    only the owner may read (the owner's calls keep the caller record the dispatcher builds, and the dispatcher still
 *    refuses an audience inside tool arguments or a malformed one in request metadata); another member's key and
 *    an unbound key are refused `permission_denied` with the session message and read nothing, on both HTTP surfaces.
 * 2. Fails on: a gate that only looks for a local store or a served client (an owner's client then serves every key
 *    with no session at all); a gate that admits the owner through an empty session (the owner's calls then cross the
 *    owner socket with no caller record and see only world pages, and skip the dispatcher's audience checks).
 * 3. Existing coverage: rust-served-http-owner-gate.serial.test.ts covers a served client of a brain server.
 * 4. Seam: none below HTTP: a real owner process, a real owner socket, the real apps.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const BODY = 'Owner client gate canary nine.';
const PRIVATE_BODY = 'Owner client private canary ten.';
const READERS_BODY = 'Owner client readers canary eleven.';
let dir = '';
let child: ChildProcess | undefined;
let childReady: { role?: unknown; multiuser?: unknown } = {};
let client: RustEngine;
let http: Server;
let servePort = 0;
let transport: { port?: number; stop(force?: boolean): unknown } | undefined;

async function call(port: number, bearer: string, name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }) });
  const text = await response.text();
  let body: { result?: { isError?: boolean; content?: Array<{ text: string }> } } = {};
  try { body = JSON.parse(text.startsWith('event:') ? text.split('\ndata: ')[1]!.split('\n')[0]! : text); } catch { /* not JSON */ }
  const resultText = body.result?.content?.map(c => c.text).join('') ?? '';
  let code: string | undefined;
  try { const parsed = JSON.parse(resultText) as { code?: string; error?: string }; code = parsed.code ?? parsed.error; } catch { /* not JSON */ }
  return { status: response.status, isError: body.result?.isError === true, code, text: resultText };
}

/** A JSON-RPC request to /mcp: the result, or the error's code, message and data. */
async function rpc(port: number, bearer: string, method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await response.text();
  let body: { result?: Record<string, unknown>; error?: { code?: number; message?: string; data?: { code?: string } } } = {};
  try { body = JSON.parse(text.startsWith('event:') ? text.split('\ndata: ')[1]!.split('\n')[0]! : text); } catch { /* not JSON */ }
  return { status: response.status, result: body.result, errorCode: body.error?.data?.code, message: body.error?.message ?? '', text };
}

describeAddon('the owner-only gate on an HTTP server that is the owner\'s client on a multi-user brain', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    const addon = await loadRustArmAddon();
    dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-client-gate-'));
    child = spawn(process.execPath, [join(import.meta.dir, 'helpers', 'rust-multiuser-owner-child.ts'), dir, rustArmAddonPath()],
      { env: { ...process.env, CHILD_BODY: BODY, CHILD_PRIVATE_BODY: PRIVATE_BODY, CHILD_READERS_BODY: READERS_BODY }, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    child.stderr!.on('data', d => { err += d; });
    childReady = await new Promise((resolve, reject) => {
      let out = '';
      child!.stdout!.on('data', d => { out += d; const m = /READY (.*)\n/.exec(out); if (m) resolve(JSON.parse(m[1]!)); });
      child!.on('exit', code => reject(new Error(`owner child exited ${code}: ${err.slice(-2000)}`)));
    });
    client = openRustEngine({ addon, databasePath: dir });
    await client.connect({ engine: 'rust', database_path: dir } as never);
    const app = express();
    http = await new Promise(resolve => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
    servePort = (http.address() as { port: number }).port;
    await buildServeHttpApp(app, client as never, { port: servePort, tokenTtl: 3600, enableDcr: false, publicUrl: `http://127.0.0.1:${servePort}` } as never);
    transport = await startHttpTransport({ port: 0, engine: client as never }) as never;
  }, 120_000);

  afterAll(async () => {
    transport?.stop(true);
    http?.closeAllConnections();
    await new Promise<void>(r => (http ? http.close(() => r()) : r()));
    await client?.disconnect().catch(() => undefined);
    if (child && child.exitCode === null) {
      const exited = new Promise(r => child!.on('exit', r));
      child.stdin!.end();
      await Promise.race([exited, new Promise(r => setTimeout(r, 10_000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  }, 30_000);

  test('the child owns a multi-user brain and this engine is its client', () => {
    const engine = client as unknown as { ownerRole: unknown; brainMultiuser: unknown };
    expect({ child: childReady, role: engine.ownerRole, brainMultiuser: engine.brainMultiuser, served: client.capabilities.has('served') })
      .toEqual({ child: { role: 'owner', multiuser: true }, role: 'client', brainMultiuser: true, served: false });
  });

  for (const surface of ['serve --http', 'legacy transport'] as const) {
    const port = () => (surface === 'serve --http' ? servePort : transport!.port!);

    test(`${surface}: the owner's own key gets in and reads the page`, async () => {
      const r = await call(port(), 'secret-owner', 'get_page', { slug: 'notes/hello' });
      expect({ status: r.status, isError: r.isError }).toEqual({ status: 200, isError: false });
      expect(r.text).toContain(BODY);
    });

    test(`${surface}: the owner's key reads the owner's private page and a page only the owner may read`, async () => {
      for (const [slug, body] of [['notes/private', PRIVATE_BODY], ['notes/owner-only', READERS_BODY]] as const) {
        const r = await call(port(), 'secret-owner', 'get_page', { slug });
        expect({ slug, status: r.status, isError: r.isError, code: r.code }).toEqual({ slug, status: 200, isError: false, code: undefined });
        expect(r.text).toContain(body);
      }
    });

    test(`${surface}: the owner's calls still have their audience checked, in the arguments and in request metadata`, async () => {
      const inArgs = await call(port(), 'secret-owner', 'get_page', { slug: 'notes/private', _meta: { on_behalf_of: ['owner-example'] } });
      expect({ isError: inArgs.isError, code: inArgs.code }).toEqual({ isError: true, code: 'on_behalf_of_in_arguments' });
      expect(inArgs.text).not.toContain(PRIVATE_BODY);
      const badMeta = await call(port(), 'secret-owner', 'get_page', { slug: 'notes/private' }, { on_behalf_of: [] });
      expect({ isError: badMeta.isError, code: badMeta.code }).toEqual({ isError: true, code: 'on_behalf_of_invalid_audience' });
      expect(badMeta.text).not.toContain(PRIVATE_BODY);
    });

    test(`${surface}: another member's key and an unbound key are refused with the session message and read nothing`, async () => {
      for (const bearer of ['secret-alice', 'secret-unbound']) {
        for (const [tool, args] of [['get_page', { slug: 'notes/hello' }], ['get_page', { slug: 'notes/private' }], ['get_page', { slug: 'notes/owner-only' }], ['whoami', {}]] as const) {
          const r = await call(port(), bearer, tool, args);
          expect({ bearer, tool, isError: r.isError, code: r.code }).toEqual({ bearer, tool, isError: true, code: 'permission_denied' });
          expect(r.text).toContain('cannot open a multi-user session on this brain');
          for (const body of [BODY, PRIVATE_BODY, READERS_BODY]) expect(r.text).not.toContain(body);
        }
      }
    });

    // MCP resources are reads too: they take the same owner-only gate as a tool call (resources/list and resources/read).
    test(`${surface}: resources/list and resources/read: the owner gets in; another member and an unbound key are refused`, async () => {
      const list = await rpc(port(), 'secret-owner', 'resources/list');
      expect(JSON.stringify(list.result)).toContain('gbrain://capabilities');
      const read = await rpc(port(), 'secret-owner', 'resources/read', { uri: 'gbrain://capabilities' });
      expect(JSON.stringify(read.result)).toContain('gbrain://capabilities');
      for (const bearer of ['secret-alice', 'secret-unbound']) {
        for (const [method, params] of [['resources/list', {}], ['resources/read', { uri: 'gbrain://capabilities' }], ['resources/read', { uri: 'gbrain://skills' }]] as const) {
          const r = await rpc(port(), bearer, method, params);
          expect({ bearer, method, uri: (params as { uri?: string }).uri, result: r.result, errorCode: r.errorCode }).toEqual({ bearer, method, uri: (params as { uri?: string }).uri, result: undefined, errorCode: 'permission_denied' });
          expect(r.message).toContain('cannot open a multi-user session on this brain');
        }
      }
    });

    // A gate that fails (not a refusal) answers a JSON-RPC internal error with the fault's code only: its message and stack stay on the server.
    test(`${surface}: a resource request whose gate fails answers an internal error that carries none of the fault's text`, async () => {
      const real = client.getConfig.bind(client);
      const fault = Object.assign(new Error('owner read failed: pw-example-canary at /srv/brain-example'), { code: 'store_busy' });
      (client as unknown as { getConfig: unknown }).getConfig = async (key: string) => { if (key === 'access.owner_member') throw fault; return real(key); };
      try {
        for (const [method, params] of [['resources/list', {}], ['resources/read', { uri: 'gbrain://capabilities' }]] as const) {
          const r = await rpc(port(), 'secret-owner', method, params);
          const body = JSON.parse(r.text.startsWith('event:') ? r.text.split('\ndata: ')[1]!.split('\n')[0]! : r.text) as { error?: { code?: number; message?: string; data?: unknown } };
          expect({ method, status: r.status, result: r.result, error: body.error }).toEqual({ method, status: 200, result: undefined,
            error: { code: -32603, message: expect.stringMatching(/^(MCP error -32603: )?Internal error: the request could not be checked, so no resource result was returned\.$/), data: { code: 'store_busy' } } });
          expect(r.text).not.toContain('pw-example-canary');
          expect(r.text).not.toContain('brain-example');
        }
      } finally {
        (client as unknown as { getConfig: unknown }).getConfig = real;
      }
      expect(JSON.stringify((await rpc(port(), 'secret-owner', 'resources/read', { uri: 'gbrain://capabilities' })).result)).toContain('gbrain://capabilities');
    });
  }
});
