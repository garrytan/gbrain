/**
 * The legacy bearer HTTP MCP transport (src/mcp/http-transport.ts, `startHttpTransport`) on a Rust brain in multi-user
 * mode (docs/designs/rust-engine/multi-user-server.md, I-6 "Session contract for the server"), the same contract as
 * `gbrain serve --http` (test/rust-serve-http.serial.test.ts).
 *
 * Mode: the brain is created and seeded with the switch off (members, the owner member, tokens), then reopened with
 * GBRAIN_RUST_MULTIUSER=1 set in-run, and the test asserts its store reports `multiuser: true`.
 *
 * 1. Protects: the transport's /health answers ok without raw SQL; a key bound to an enabled member (the brain owner's
 *    or another member's) gets in over /mcp, each tool call in a principal session the store opened from the request's
 *    bearer token, released after it; an unbound key is refused before any tool runs or any resource (the capabilities
 *    resource included) is listed or read; an admitted key's capabilities report keeps the transport's surface ceiling;
 *    unknown keys and no key get 401.
 * 2. Fails on: a /health that needs raw SQL; an owner call refused for the missing access_control capability; a member
 *    key refused; an unbound key that reads a page or a resource; a capabilities report wider than the transport's
 *    surface; a session left open.
 * 3. Existing coverage: rust-serve-http.serial.test.ts covers the OAuth `serve --http` app; nothing covered this
 *    transport on a Rust brain.
 * 4. Seam: none below HTTP: the real transport over a real socket, the real bearer check, the real store session.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { hashToken } from '../src/core/utils.ts';
import { countSessions, sessionDelta, sessionMark, type SessionCounter } from './helpers/store-session-counter.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
let dir = '';
let engine: RustEngine;
let server: { port?: number; stop(force?: boolean): unknown } | undefined;
let sessions: SessionCounter;

async function token(name: string, secret: string, member: string | null, scopes: string[]): Promise<void> {
  const row = { name, token_hash: hashToken(secret), scopes, permissions: {}, member_id: member };
  await (engine as unknown as { insertAccessToken(r: unknown): Promise<unknown> }).insertAccessToken(row);
}

async function rpc(bearer: string | null, method: string, params: Record<string, unknown>) {
  const response = await fetch(`http://127.0.0.1:${server!.port}/mcp`, { method: 'POST',
    headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await response.text();
  let body: { result?: { isError?: boolean; content?: Array<{ text: string }>; tools?: unknown[]; resources?: Array<{ uri: string }>; contents?: Array<{ uri: string; text?: string }> };
    error?: { message?: string; data?: { code?: string } } } = {};
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body };
}

async function callTool(bearer: string | null, name: string, args: Record<string, unknown>) {
  const { status, body } = await rpc(bearer, 'tools/call', { name, arguments: args });
  const resultText = body.result?.content?.map(c => c.text).join('') ?? '';
  let code: string | undefined;
  try { const j = JSON.parse(resultText) as { code?: string; error?: string }; code = j.code ?? j.error; } catch { /* plain */ }
  return { status, isError: body.result?.isError === true, code, text: resultText };
}

describeAddon('the legacy HTTP MCP transport on a multi-user Rust brain', () => {
  beforeAll(async () => {
    delete process.env.GBRAIN_RUST_MULTIUSER;
    const addon = await loadRustArmAddon();
    dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-mcp-http-'));
    engine = openRustEngine({ addon, databasePath: join(dir, 'db') });
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    for (const id of ['owner-example', 'alice-example']) {
      await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
    }
    await engine.setConfig('access.owner_member', 'owner-example');
    await token('owner-key', 'secret-owner', 'owner-example', ['read', 'write']);
    await token('alice-key', 'secret-alice', 'alice-example', ['read', 'write']);
    await token('unbound-key', 'secret-unbound', null, ['read', 'write']);
    // A live key bound to a member whose only scope is sources_admin: no read scope (scope.ts keeps the axes apart).
    await token('sources-admin-key', 'secret-sources-admin', 'alice-example', ['sources_admin']);
    await engine.putPage('notes/hello', { type: 'note', title: 'Hello', compiled_truth: 'Hello from the owner.', timeline: '' } as never);
    await engine.disconnect();
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    // Count every session opened and released, on the read-lane handle and the write-lane handle apart.
    sessions = countSessions(engine.openStore('mcp-http-test'));
    server = await startHttpTransport({ port: 0, engine: engine as never }) as never;
  }, 120_000);

  afterAll(async () => {
    server?.stop(true);
    await engine?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the brain runs in multi-user mode', () => {
    expect(engine.openStore('mcp-http-test').multiuser).toBe(true);
  });

  test('/health answers ok without raw SQL', async () => {
    const response = await fetch(`http://127.0.0.1:${server!.port}/health`);
    const body = await response.json() as { status: string; db: string };
    expect({ http: response.status, status: body.status, db: body.db }).toEqual({ http: 200, status: 'ok', db: 'ok' });
  });

  test('the owner\'s own key gets in: its call runs in a session the store opened, released after the call', async () => {
    const before = sessionMark(sessions);
    const r = await callTool('secret-owner', 'whoami', {});
    expect({ status: r.status, isError: r.isError }).toEqual({ status: 200, isError: false });
    expect(r.text).toContain('"token_name":"owner-key"');
    // One session on the read lane, opened and released; none on the write lane; none left in the shared table.
    expect(await sessionDelta(sessions, before)).toEqual({ read: { opened: 1, released: 1 }, write: { opened: 0, released: 0 }, live: 0, inTable: false });
  });

  test('the owner\'s page reads serve in a principal session, member lineage included (lane L4 bd19577dde)', async () => {
    const r = await callTool('secret-owner', 'get_page', { slug: 'notes/hello' });
    expect({ status: r.status, isError: r.isError, code: r.code }).toEqual({ status: 200, isError: false, code: undefined });
    expect(r.text).toContain('Hello from the owner.');
  });

  test('the owner\'s own key writes over /mcp', async () => {
    const r = await callTool('secret-owner', 'put_page', { slug: 'notes/remote', content: '---\ntitle: Remote\n---\nWritten over HTTP.', request_id: randomUUID() });
    expect({ ok: !r.isError || r.code === 'write_pending', code: r.isError ? r.code : undefined })
      .toEqual({ ok: true, code: r.isError ? 'write_pending' : undefined });
  });

  test('another member\'s key gets in: its call runs in a session the store opened, released after the call', async () => {
    const before = sessionMark(sessions);
    const r = await callTool('secret-alice', 'get_page', { slug: 'notes/hello' });
    expect({ isError: r.isError, code: r.code }).toEqual({ isError: false, code: undefined });
    expect(r.text).toContain('Hello from the owner.');
    expect(await sessionDelta(sessions, before)).toEqual({ read: { opened: 1, released: 1 }, write: { opened: 0, released: 0 }, live: 0, inTable: false });
  });

  test('an unbound key is refused before any tool runs; a session never lingers', async () => {
    const before = sessionMark(sessions);
    const r = await callTool('secret-unbound', 'get_page', { slug: 'notes/hello' });
    expect({ isError: r.isError, code: r.code }).toEqual({ isError: true, code: 'permission_denied' });
    expect(r.text).not.toContain('Hello from the owner.');
    expect(await sessionDelta(sessions, before)).toEqual({ read: { opened: 0, released: 0 }, write: { opened: 0, released: 0 }, live: 0, inTable: false });
  });

  // MCP resources are reads too. On this transport a resource request takes the same member gate as a tool call, and
  // the capabilities resource is no exception; the capabilities report an admitted key reads keeps the transport's
  // surface ceiling.
  test('resources: a key the member gate refuses lists and reads nothing, capabilities included; an admitted key reads its capabilities inside the surface ceiling', async () => {
    const before = sessionMark(sessions);
    for (const [method, params] of [['resources/list', {}], ['resources/read', { uri: 'gbrain://capabilities' }], ['resources/read', { uri: 'gbrain://skills' }]] as const) {
      const { body } = await rpc('secret-unbound', method, params);
      expect({ method, result: body.result, code: body.error?.data?.code }).toEqual({ method, result: undefined, code: 'permission_denied' });
    }
    expect(await sessionDelta(sessions, before)).toEqual({ read: { opened: 0, released: 0 }, write: { opened: 0, released: 0 }, live: 0, inTable: false });
    const starter = await startHttpTransport({ port: 0, engine: engine as never, surface: 'starter' }) as unknown as { port: number; stop(force?: boolean): unknown };
    try {
      for (const bearer of ['secret-owner', 'secret-alice']) {
        const post = (method: string, params: Record<string, unknown>) => fetch(`http://127.0.0.1:${starter.port}/mcp`, { method: 'POST',
          headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then(r => r.json() as Promise<any>);
        expect((await post('resources/list', {})).result.resources.map((r: { uri: string }) => r.uri)).toContain('gbrain://capabilities');
        const caps = JSON.parse((await post('resources/read', { uri: 'gbrain://capabilities' })).result.contents[0].text);
        expect({ bearer, surface: caps.surface }).toEqual({ bearer, surface: 'starter' });
      }
    } finally {
      starter.stop(true);
    }
  });

  // The member gate confirms only that the key is live, bound and admitted to a session; what a resource needs is each
  // resource read's own check. A key with no read scope still discovers the resources and reads its capabilities, with the
  // answer PGLite gives the same key (PGLite has no member gate).
  test('resources: a live, bound key with only sources_admin lists and reads its capabilities as it does on PGLite', async () => {
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    const twin = await startHttpTransport({ port: 0, engine: pglite as never }) as unknown as { port: number; stop(force?: boolean): unknown };
    try {
      await pglite.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
      const secret = 'secret-sources-admin';
      await (pglite as unknown as { insertAccessToken(r: unknown): Promise<unknown> }).insertAccessToken({ name: 'sources-admin-key',
        token_hash: hashToken(secret), scopes: ['sources_admin'], permissions: {}, member_id: 'alice-example' });
      const ask = (port: number, method: string, params: Record<string, unknown>) => fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then(r => r.json() as Promise<any>);
      const answer = async (port: number) => {
        const list = await ask(port, 'resources/list', {});
        const read = await ask(port, 'resources/read', { uri: 'gbrain://capabilities' });
        const caps = read.result ? JSON.parse(read.result.contents[0].text) : undefined;
        return { list: list.result ?? list.error, scopes: caps?.scopes ?? read.error?.data?.code, issued: caps?.issued_scopes, surface: caps?.surface };
      };
      const before = sessionMark(sessions);
      const rust = await answer(server!.port!);
      // The list and the read each ran in one read-lane session, released after it.
      const delta = await sessionDelta(sessions, before);
      expect(rust).toEqual(await answer(twin.port));
      expect({ list: rust.list.resources?.map((r: { uri: string }) => r.uri), scopes: rust.scopes }).toEqual({ list: ['gbrain://capabilities'], scopes: ['sources_admin'] });
      expect(delta).toEqual({ read: { opened: 2, released: 2 }, write: { opened: 0, released: 0 }, live: 0, inTable: false });
    } finally {
      twin.stop(true);
      await disposePersistenceConsumer(pglite as never).catch(() => undefined);
      await pglite.disconnect();
    }
  });

  test('no token and an unknown token get 401', async () => {
    expect((await callTool(null, 'get_page', { slug: 'notes/hello' })).status).toBe(401);
    expect((await callTool('secret-nobody', 'get_page', { slug: 'notes/hello' })).status).toBe(401);
  });
});
