/**
 * `gbrain serve --http` on a Rust brain in multi-user mode (docs/designs/rust-engine/multi-user-server.md, I-6 "Session
 * contract for the server"; the evals' sample 5 and their remote phase c7).
 *
 * Mode: the brain is created and seeded with the switch off (members, the owner member, tokens), then reopened with
 * GBRAIN_RUST_MULTIUSER=1 set in-run, and the test asserts its store reports `multiuser: true`.
 *
 * 1. Protects: `gbrain serve --http` starts (no raw SQL at startup); a key bound to an enabled member (the brain owner's
 *    or another member's) gets in over /mcp, each call in a principal session the store opened from the request's bearer
 *    token, released after it; another member reads the owner's public page and not the owner's private one, which
 *    answers as a page that does not exist; every other key (an unbound one, an unknown one, none) is refused before any
 *    tool runs.
 * 2. Fails on: a startup that needs raw SQL; an owner call refused for the missing access_control capability; a member
 *    key refused, or reading the owner's private page; an unbound key that reads; a session left open.
 * 3. Existing coverage: rust-principal-session.serial.test.ts covers the store session alone; nothing served it.
 * 4. Seam: none below HTTP: the real app (buildServeHttpApp), the real bearer check, the real store session.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { hashToken } from '../src/core/utils.ts';
import { countSessions, sessionDelta, sessionMark, type SessionCounter } from './helpers/store-session-counter.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

/**
 * Read a child's stderr until `pattern` matches, the stream ends, `alive()` turns false, or the time limit passes.
 * Polls every 500 ms so the time limit holds while the child is quiet. A read the timer beat stays pending and is
 * awaited again: a new read would let the next chunk go to the abandoned one and drop the banner.
 */
async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>, pattern: RegExp, limitMs: number, alive: () => boolean = () => true,
): Promise<string> {
  let out = '';
  const decoder = new TextDecoder();
  const deadline = Date.now() + limitMs;
  let pending: ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> | undefined;
  while (Date.now() < deadline && !pattern.test(out) && alive()) {
    pending ??= reader.read();
    const next = await Promise.race([pending, Bun.sleep(500).then(() => null)]);
    if (next === null) continue;
    pending = undefined;
    if (next.done) break;
    out += decoder.decode(next.value, { stream: true });
  }
  // A read still pending at the time limit rejects when the caller kills the child; ignore it.
  pending?.catch(() => {});
  return out;
}

describe('readUntil', () => {
  test('keeps a banner that arrives after a quiet second', async () => {
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await Bun.sleep(1500);
        controller.enqueue(new TextEncoder().encode('  GBrain MCP Server (HTTP)\n'));
        await Bun.sleep(1500);
        controller.close();
      },
    });
    const out = await readUntil(stream.getReader(), /GBrain MCP Server/, 10_000);
    expect(out).toContain('GBrain MCP Server');
  }, 20_000);
});

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
let dir = '';
let engine: RustEngine;
let http: Server;
let port = 0;
let sessions: SessionCounter;

async function token(name: string, secret: string, member: string | null, scopes: string[]): Promise<void> {
  const row = { name, token_hash: hashToken(secret), scopes, permissions: {}, member_id: member };
  await (engine as unknown as { insertAccessToken(r: unknown): Promise<unknown> }).insertAccessToken(row);
}

async function callMcp(bearer: string | null, name: string, args: Record<string, unknown>) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST',
    headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const text = await response.text();
  let body: { result?: { isError?: boolean; content: Array<{ text: string }> } } = {};
  try { body = JSON.parse(text.startsWith('event:') ? text.split('\ndata: ')[1]!.split('\n')[0]! : text); } catch { /* not JSON */ }
  const resultText = body.result?.content?.map(c => c.text).join('') ?? '';
  let code: string | undefined;
  try { const j = JSON.parse(resultText) as { code?: string; error?: string }; code = j.code ?? j.error; } catch { /* plain */ }
  return { status: response.status, isError: body.result?.isError === true, code, text: resultText };
}

/** A JSON-RPC request to /mcp: the result, or the error's code and message. */
async function rpc(bearer: string, method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await response.text();
  let body: { result?: Record<string, unknown>; error?: { message?: string; data?: { code?: string } } } = {};
  try { body = JSON.parse(text.startsWith('event:') ? text.split('\ndata: ')[1]!.split('\n')[0]! : text); } catch { /* not JSON */ }
  return { result: body.result, errorCode: body.error?.data?.code, message: body.error?.message ?? '' };
}

describeAddon('gbrain serve --http on a multi-user Rust brain', () => {
  beforeAll(async () => {
    delete process.env.GBRAIN_RUST_MULTIUSER;
    const addon = await loadRustArmAddon();
    dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-http-'));
    engine = openRustEngine({ addon, databasePath: join(dir, 'db') });
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    for (const id of ['owner-example', 'alice-example']) {
      await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
    }
    await engine.setConfig('access.owner_member', 'owner-example');
    await token('owner-key', 'secret-owner', 'owner-example', ['read', 'write']);
    await token('alice-key', 'secret-alice', 'alice-example', ['read', 'write']);
    await token('unbound-key', 'secret-unbound', null, ['read', 'write']);
    await engine.putPage('notes/hello', { type: 'note', title: 'Hello', compiled_truth: 'Hello from the owner.', timeline: '' } as never);
    await engine.putPage('notes/diary', { type: 'note', title: 'Diary', compiled_truth: 'First entry.', timeline: '', frontmatter: { visibility: 'private' } } as never);
    await engine.disconnect();
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    // Count every session opened and released, on the read-lane handle and the write-lane handle apart.
    sessions = countSessions(engine.openStore('serve-http-test'));
    const app = express();
    http = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    port = (http.address() as { port: number }).port;
    await buildServeHttpApp(app, engine as never, { port, tokenTtl: 3600, enableDcr: false, publicUrl: `http://127.0.0.1:${port}` } as never);
  }, 120_000);

  afterAll(async () => {
    http?.closeAllConnections();
    await new Promise<void>(r => (http ? http.close(() => r()) : r()));
    await engine?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the brain runs in multi-user mode', () => {
    expect(engine.openStore('serve-http-test').multiuser).toBe(true);
  });

  test('the owner\'s own key gets in: its call runs in a session the store opened, released after the call', async () => {
    const before = sessionMark(sessions);
    const r = await callMcp('secret-owner', 'whoami', {});
    expect({ status: r.status, isError: r.isError }).toEqual({ status: 200, isError: false });
    expect(r.text).toContain('"token_name":"owner-key"');
    // One session on the read lane, opened and released; none on the write lane; none left in the shared table.
    expect(await sessionDelta(sessions, before)).toEqual({ read: { opened: 1, released: 1 }, write: { opened: 0, released: 0 }, live: 0, inTable: false });
  });

  test('the owner\'s page reads serve in a principal session, member lineage included (lane L4 bd19577dde)', async () => {
    const r = await callMcp('secret-owner', 'get_page', { slug: 'notes/hello' });
    expect({ status: r.status, isError: r.isError, code: r.code }).toEqual({ status: 200, isError: false, code: undefined });
    expect(r.text).toContain('Hello from the owner.');
  });

  test('the owner\'s own key writes over /mcp', async () => {
    const r = await callMcp('secret-owner', 'put_page', { slug: 'notes/remote', content: '---\ntitle: Remote\n---\nWritten over HTTP.', request_id: randomUUID() });
    // Written, or accepted and pending (a brain without lane L5's fence fix).
    expect({ ok: !r.isError || r.code === 'write_pending', code: r.isError ? r.code : undefined })
      .toEqual({ ok: true, code: r.isError ? 'write_pending' : undefined });
  });

  test('the owner\'s put_page rewrite of a private page over /mcp, naming no visibility, leaves it private (L3-F1)', async () => {
    const revision = (await engine.getPage('notes/diary'))?.knowledge_revision;
    const r = await callMcp('secret-owner', 'put_page', { slug: 'notes/diary', content: '---\ntitle: Diary\n---\nSecond entry.', expected_revision: revision, request_id: randomUUID() });
    expect({ isError: r.isError, code: r.code }).toEqual({ isError: false, code: undefined });
    const page = await engine.getPage('notes/diary');
    expect({ body: page?.compiled_truth, visibility: page?.frontmatter.visibility ?? null }).toEqual({ body: 'Second entry.', visibility: 'private' });
  });

  test('another member\'s key gets in as that member: the public page reads, the owner\'s private page answers as a missing one', async () => {
    const before = sessionMark(sessions);
    const hello = await callMcp('secret-alice', 'get_page', { slug: 'notes/hello' });
    expect({ isError: hello.isError, code: hello.code }).toEqual({ isError: false, code: undefined });
    expect(hello.text).toContain('Hello from the owner.');
    const diary = await callMcp('secret-alice', 'get_page', { slug: 'notes/diary' });
    const missing = await callMcp('secret-alice', 'get_page', { slug: 'notes/no-such-page' });
    expect({ isError: diary.isError, code: diary.code }).toEqual({ isError: missing.isError, code: missing.code });
    expect(missing.isError).toBe(true);
    expect(diary.text).not.toContain('entry.');
    // One session per call on the read lane, each released.
    expect(await sessionDelta(sessions, before)).toEqual({ read: { opened: 3, released: 3 }, write: { opened: 0, released: 0 }, live: 0, inTable: false });
  });

  test('an unbound key is refused before any tool runs; a session never lingers', async () => {
    const before = sessionMark(sessions);
    const r = await callMcp('secret-unbound', 'get_page', { slug: 'notes/hello' });
    expect({ isError: r.isError, code: r.code }).toEqual({ isError: true, code: 'permission_denied' });
    expect(r.text).not.toContain('Hello from the owner.');
    // Refused at the store's gate: no session was opened, so none is left open.
    expect(await sessionDelta(sessions, before)).toEqual({ read: { opened: 0, released: 0 }, write: { opened: 0, released: 0 }, live: 0, inTable: false });
  });

  // MCP resources are reads too: resources/list and resources/read take the same member gate as a tool call.
  test('resources/list and resources/read: the owner and a member get in; an unbound key is refused before anything is listed or read', async () => {
    for (const bearer of ['secret-owner', 'secret-alice']) {
      expect(JSON.stringify((await rpc(bearer, 'resources/list')).result)).toContain('gbrain://capabilities');
      expect(JSON.stringify((await rpc(bearer, 'resources/read', { uri: 'gbrain://capabilities' })).result)).toContain('gbrain://capabilities');
    }
    const before = sessionMark(sessions);
    for (const [method, params] of [['resources/list', {}], ['resources/read', { uri: 'gbrain://capabilities' }], ['resources/read', { uri: 'gbrain://skills' }]] as const) {
      const r = await rpc('secret-unbound', method, params);
      expect({ method, result: r.result, errorCode: r.errorCode }).toEqual({ method, result: undefined, errorCode: 'permission_denied' });
    }
    expect(await sessionDelta(sessions, before)).toEqual({ read: { opened: 0, released: 0 }, write: { opened: 0, released: 0 }, live: 0, inTable: false });
  });

  test('no token and an unknown token get 401', async () => {
    expect((await callMcp(null, 'get_page', { slug: 'notes/hello' })).status).toBe(401);
    expect((await callMcp('secret-nobody', 'get_page', { slug: 'notes/hello' })).status).toBe(401);
  });

  test('the CLI serve --http starts on a multi-user Rust brain (no raw SQL at startup)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-rust-http-cli-'));
    try {
      const { mkdirSync, writeFileSync } = await import('node:fs');
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: join(home, 'brain') }));
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(DATABASE_URL|GBRAIN_DATABASE_URL|GBRAIN_BRAIN_ID|GBRAIN_SOURCE)$/.test(k)) env[k] = v;
      Object.assign(env, { HOME: home, GBRAIN_HOME: home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0',
        GBRAIN_RUST_MULTIUSER: '1', GBRAIN_RUST_ENGINE_ADDON: rustArmAddonPath() });
      const proc = Bun.spawn(['bun', 'run', join(import.meta.dir, '..', 'src', 'cli.ts'), 'serve', '--http', '--port', '0'], { env, stdout: 'pipe', stderr: 'pipe' });
      const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
      const stderr = await readUntil(reader, /GBrain MCP Server/, 60_000, () => proc.exitCode === null);
      proc.kill();
      await proc.exited;
      expect({ started: /GBrain MCP Server/.test(stderr), rawSql: /executeRaw/.test(stderr) }).toEqual({ started: true, rawSql: false });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 90_000);
});
