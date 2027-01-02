/**
 * Showing a saved key: POST /admin/api/v1/connections/:id/show, and the log of what was done with saved keys.
 * Only the owner's web sign-in gets the key, every look is written down first, and the key stays out of errors and logs.
 * Made-up keys; no provider is called.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { mountAdminConnections } from '../src/commands/serve-http-connections.ts';
import { mayShowKeys } from '../src/commands/serve-http-key-view.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { AUDIT_LOG_OPERATIONS } from '../src/core/mcp-usage.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loginKey } from '../src/core/messages/collectors.ts';
import { cleanMachines, machine, piped } from './helpers/custody-home.ts';

const KEY = 'fake shown key $1 "quoted" 0000';
const REPLACED = 'fake-shown-key-replacement-1111';
const SESSION = 'a'.repeat(64);
const COOKIE = `gbrain_admin=${SESSION}`;

let engine: PGLiteEngine;
let home: string;
let server: Server;
let base: string;
let logs: string[];
let env: Record<string, string | undefined>;

async function open(issuer?: string): Promise<void> {
  const app = express();
  app.use(cookieParser());
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mountAdminConnections(app, {
    engine, issuerUrl: new URL(issuer ?? base), requireAdmin: createRequireAdmin(new Map([[SESSION, Date.now() + 3_600_000]])), adminLimits: createAdminLimiters(), usageGbrainHome: home,
  } as unknown as Parameters<typeof mountAdminConnections>[1], { gbrainHome: home, env, log: line => { logs.push(line); }, probeSecret: async () => ({ ok: true }) });
}
const close = () => new Promise<void>(resolve => server.close(() => resolve()));

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'key-view-'));
  logs = [];
  env = {};
  await engine.executeRaw('DELETE FROM mcp_request_log');
  await open();
});
afterEach(async () => { await close(); rmSync(home, { recursive: true, force: true }); cleanMachines(); });

const csrf = async (): Promise<string> => ((await (await fetch(`${base}/admin/api/v1/connections`, { headers: { cookie: COOKIE } })).json()) as { csrf_token: string }).csrf_token;
const post = async (path: string, body: unknown = {}, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, any>; text: string; headers: Headers }> => {
  const res = await fetch(`${base}/admin/api/v1/connections/${path}`, { method: 'POST', headers: { cookie: COOKIE, origin: base, 'content-type': 'application/json', 'x-gbrain-csrf': await csrf(), ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text, headers: res.headers };
};
const save = (id: string, secret: string, generation: number | null = null) => post(`${id}/secret`, { secret, save_mode: 'save_unverified', expected_generation: generation });
const rows = () => engine.executeRaw<{ token_name: string; operation: string; params: Record<string, unknown> }>('SELECT token_name, operation, params FROM mcp_request_log ORDER BY id');

describe('showing a saved key', () => {
  test('gives the owner the exact key, not cached, and writes down who looked at which key', async () => {
    expect((await save('router:default', KEY)).status).toBe(200);
    const shown = await post('router:default/show');
    expect(shown.status).toBe(200);
    expect(shown.body).toEqual({ api_version: 'v1', credential_id: 'router:default', grant_generation: 1, secret: KEY });
    expect(shown.headers.get('cache-control')).toContain('no-store');
    const log = await rows();
    expect(log.map(row => [row.token_name, row.operation, row.params.action, row.params.saved_key])).toEqual([
      ['web-admin', 'saved_key', 'save', 'router:default'], ['web-admin', 'saved_key', 'show', 'router:default'],
    ]);
    expect(JSON.stringify(log)).not.toContain('fake shown key');
    expect(JSON.stringify(log)).not.toContain(SESSION);
    expect(logs.join('\n')).not.toContain('fake shown key');
    expect(AUDIT_LOG_OPERATIONS.has('saved_key')).toBe(true);
  });

  test('the sign-in of a chat app is not listed, shown, tested, changed or removed here', async () => {
    const vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
    const key = await loginKey(vault, 'whatsapp', true);
    const before = await vault.list();
    expect(before).toHaveLength(1);
    const { id } = before[0]!;
    const list = await (await fetch(`${base}/admin/api/v1/connections`, { headers: { cookie: COOKIE } })).text();
    expect(JSON.parse(list).connections).toEqual([]);
    for (const [action, body] of Object.entries({ show: {}, test: {}, secret: { secret: KEY, save_mode: 'save_unverified', expected_generation: 1 }, details: { expected_generation: 1, title: 'x' }, use: { enabled: false, expected_generation: 1 }, revoke: { expected_generation: 1 } })) {
      const res = await post(`${id}/${action}`, body);
      expect([action, res.status, res.text.includes(key)]).toEqual([action, 404, false]);
    }
    expect(await loginKey(vault, 'whatsapp')).toBe(key);
    expect(await vault.list()).toEqual(before);
    // A key of the owner's own with the name of the service is another one.
    expect((await save('whatsapp:default', KEY)).status).toBe(200);
    expect((await post('whatsapp:default/show')).body.secret).toBe(KEY);
    expect(await loginKey(vault, 'whatsapp')).toBe(key);
  });

  test('replacing, switching and looking at a key keep the website, username, title and kind saved with it', async () => {
    const details = { url: 'https://openai.example.com/login?a=1&b=ü', username: 'alice+1@example.com', title: 'Tïtle "one"', saved_as: 'login' };
    const vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
    for (const id of ['login-openai:default', 'voyage:default']) {
      await vault.put({ id, provider: id.split(':')[0]!, kind: 'api_key', client_ref: 'byo', secret: { token: KEY }, meta: { connected_at: '2026-01-01T00:00:00.000Z', grant_generation: 1, ...details } } as never);
      expect((await save(id, REPLACED, (await vault.get(id))!.meta.grant_generation)).status).toBe(200);
      expect((await post(`${id}/show`)).body.secret).toBe(REPLACED);
      expect((await vault.get(id))!.meta).toMatchObject(details);
    }
    expect((await post('voyage:default/use', { enabled: false, expected_generation: (await vault.get('voyage:default'))!.meta.grant_generation })).status).toBe(200);
    expect((await vault.get('voyage:default'))!.meta).toMatchObject(details);
  });

  test('the details are saved, listed and changed without the key, and the key stays as it was', async () => {
    const list = async () => ((await (await fetch(`${base}/admin/api/v1/connections`, { headers: { cookie: COOKIE } })).json()) as { connections: Record<string, any>[] }).connections;
    const details = { url: 'https://shop.example.com/login?token=abcdefghijklmnopqrstuvwxyz0123456789', username: 'alice+1@example.com', title: 'The shop', saved_as: 'login' };
    expect((await post('login-shop:default/secret', { secret: KEY, save_mode: 'save_unverified', expected_generation: null, label: 'For orders', ...details })).body.connection).toMatchObject(details);
    expect((await list())[0]).toMatchObject({ credential_id: 'login-shop:default', label: 'For orders', grant_generation: 1, ...details });

    const edited = await post('login-shop:default/details', { expected_generation: 1, title: '  Shop  ', username: null, label: '' });
    expect([edited.status, edited.body.connection.title, edited.body.connection.username, edited.body.connection.label, edited.body.connection.url, edited.body.connection.grant_generation]).toEqual([200, 'Shop', null, null, details.url, 2]);
    expect(edited.text).not.toContain('fake shown key');
    expect((await list())[0]).toMatchObject({ title: 'Shop', username: null, label: null, url: details.url, saved_as: 'login' });
    expect((await post('login-shop:default/show')).body.secret).toBe(KEY);
    expect((await rows()).map(row => row.params.action)).toEqual(['save', 'edit', 'show']);

    expect((await post('login-shop:default/details', { expected_generation: 1, title: 'Too late' })).status).toBe(409);
    for (const bad of [{ title: 'No generation' }, { expected_generation: null, title: 'x' }, { expected_generation: 2, title: 'two\nlines' }, { expected_generation: 2, url: 'x'.repeat(2049) }, { expected_generation: 2, username: 7 }, { expected_generation: 2, label: 'x'.repeat(129) }]) expect([bad, (await post('login-shop:default/details', bad)).status]).toEqual([bad, 400]);
    expect((await post('nothing:default/details', { expected_generation: 1, title: 'x' })).status).toBe(404);
    expect((await list())[0]!.title).toBe('Shop');
    expect((await rows()).filter(row => row.params.action === 'edit')).toHaveLength(1);
  });

  test('changing the details of a provider key leaves its switch alone, and of a Google sign-in is refused', async () => {
    const vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
    await save('voyage:default', KEY);
    await post('voyage:default/use', { enabled: false, expected_generation: 1 });
    expect((await post('voyage:default/details', { expected_generation: 2, title: 'Old account' })).status).toBe(200);
    const kept = (await vault.get('voyage:default'))!;
    expect([kept.meta.use_allowed_at, typeof kept.meta.use_declined_at, kept.secret.token, kept.meta.title]).toEqual([undefined, 'string', KEY, 'Old account']);
    await vault.put({ id: 'google:default', provider: 'google', kind: 'oauth2', client_ref: 'byo', secret: { access_token: 'fake-google-access' }, meta: { connected_at: '2026-01-01T00:00:00.000Z', grant_generation: 1 } });
    expect((await post('google:default/details', { expected_generation: 1, title: 'x' })).status).toBe(404);
    expect((await vault.get('google:default'))!.meta.title).toBeUndefined();
  });

  test('gives nothing without the web sign-in, also to an MCP login, and without the page token', async () => {
    await save('router:default', KEY);
    const token = await csrf();
    for (const headers of [{}, { authorization: 'Bearer gbrain_admin_token_example' }, { cookie: `gbrain_admin=${'b'.repeat(64)}` }] as Record<string, string>[]) {
      const res = await fetch(`${base}/admin/api/v1/connections/router:default/show`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-gbrain-csrf': token, ...headers }, body: '{}' });
      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain('fake shown key');
    }
    expect((await post('router:default/show', {}, { 'x-gbrain-csrf': 'wrong' })).status).toBe(403);
    expect((await post('router:default/show', {}, { origin: 'https://elsewhere.example' })).status).toBe(403);
    expect((await rows()).filter(row => row.params.action === 'show')).toEqual([]);
  });

  test('keeps the key hidden when the look cannot be written down', async () => {
    await save('router:default', KEY);
    const broken = spyOn(engine, 'executeRaw').mockImplementation((async () => { throw new Error('postgres://user:db-password@host is away'); }) as never);
    try {
      const res = await post('router:default/show');
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('KEY_VIEW_NOT_LOGGED');
      expect(res.text + logs.join('\n')).not.toMatch(/fake shown key|db-password/);
    } finally { broken.mockRestore(); }
  });

  test('the list says whether the keys are encrypted', async () => {
    const own = machine();
    await close();
    home = own.home;
    await open();
    const encrypted = async () => ((await (await fetch(`${base}/admin/api/v1/connections`, { headers: { cookie: COOKIE } })).json()) as { keys_encrypted: boolean }).keys_encrypted;
    expect(await encrypted()).toBe(false);
    await save('router:default', KEY);
    expect(await encrypted()).toBe(false);
    const { key, keyFile } = await own.init();
    expect(await encrypted()).toBe(false);
    rmSync(keyFile);
    expect((await own.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key))).json).toMatchObject({ confirmed: true });
    expect(await encrypted()).toBe(true);
    expect((await post('router:default/show')).body.secret).toBe(KEY);
  });

  test('refuses at a public address and through Tailscale Funnel, unless the owner allows it', async () => {
    await save('router:default', KEY);
    const funnel = await post('router:default/show', {}, { 'tailscale-funnel-request': '?1' });
    expect([funnel.status, funnel.body.code]).toEqual([403, 'KEY_VIEW_PRIVATE_ONLY']);
    await close();
    await open('https://brain.example.com');
    const refused = await post('router:default/show', {}, { origin: 'https://brain.example.com' });
    expect([refused.status, refused.body.code]).toEqual([403, 'KEY_VIEW_PRIVATE_ONLY']);
    expect(refused.text).not.toContain('fake shown key');
    expect(((await (await fetch(`${base}/admin/api/v1/connections`, { headers: { cookie: COOKIE } })).json()) as { can_show_keys: boolean }).can_show_keys).toBe(false);
    env.GBRAIN_ADMIN_SHOW_KEYS_PUBLICLY = '1';
    expect((await post('router:default/show', {}, { origin: 'https://brain.example.com' })).body.secret).toBe(KEY);
  });

  test('does not show Google or chat sign-ins, or a name that is not saved', async () => {
    await new FileVaultBackend(join(home, '.gbrain', 'credentials.json')).put({
      id: 'google:default', provider: 'google', kind: 'oauth2', client_ref: 'byo', secret: { access_token: 'fake-google-access', refresh_token: 'fake-google-refresh' }, meta: { connected_at: '2026-01-01T00:00:00.000Z' },
    });
    for (const id of ['google:default', 'connector:slack', 'nothing:default']) {
      const res = await post(`${encodeURIComponent(id)}/show`);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('fake-google');
    }
    expect(await rows()).toEqual([]);
  });
});

test('does not show a key that was replaced while the look was written down', async () => {
  await save('router:default', KEY);
  const real = engine.executeRaw;
  const slow = spyOn(engine, 'executeRaw').mockImplementation((async (sql: string, ...rest: unknown[]) => {
    const row = await (real as (...args: unknown[]) => unknown).call(engine, sql, ...rest);
    if (/INSERT INTO mcp_request_log/.test(sql)) await new FileVaultBackend(join(home, '.gbrain', 'credentials.json')).delete('router:default');
    return row;
  }) as never);
  try {
    const res = await post('router:default/show');
    expect(res.status).toBe(409);
    expect(res.text).not.toContain('fake shown key');
  } finally { slow.mockRestore(); }
});

describe('the log of saved keys', () => {
  test('records replacing, switching and removing, and nothing for a refused save', async () => {
    await save('openai:default', KEY);
    expect((await save('openai:default', REPLACED)).status).toBe(409);
    expect((await post('openai:default/show')).body.secret).toBe(KEY);
    expect((await save('openai:default', REPLACED, 1)).status).toBe(200);
    expect((await post('openai:default/use', { enabled: false, expected_generation: 2 })).status).toBe(200);
    expect((await post('openai:default/use', { enabled: true, expected_generation: 3 })).status).toBe(200);
    expect((await post('openai:default/show')).body.secret).toBe(REPLACED);
    expect((await post('openai:default/revoke', { expected_generation: 4 })).status).toBe(200);
    const log = await rows();
    expect(log.map(row => row.params.action)).toEqual(['save', 'show', 'replace', 'switch_off', 'switch_on', 'show', 'remove']);
    expect(JSON.stringify(log) + logs.join('\n')).not.toMatch(/fake.shown.key/);
  });

  test('a save that worked is not undone or reported as failed when its row cannot be written', async () => {
    const real = engine.executeRaw;
    const broken = spyOn(engine, 'executeRaw').mockImplementation((async (sql: string, ...rest: unknown[]) => {
      if (/INSERT INTO mcp_request_log/.test(sql)) throw new Error('postgres://user:db-password@host is away');
      return (real as (...args: unknown[]) => unknown).call(engine, sql, ...rest);
    }) as never);
    try { expect((await save('router:default', KEY)).status).toBe(200); } finally { broken.mockRestore(); }
    expect(logs.join('\n')).toContain('save of router:default is done, but its log row could not be written');
    expect(logs.join('\n')).not.toMatch(/db-password|fake shown key/);
    expect((await post('router:default/show')).body.secret).toBe(KEY);
  });
});

test('which addresses count as private', () => {
  const may = (url: string, headers: Record<string, string> = {}, from = '::ffff:127.0.0.1') => mayShowKeys({ headers: { host: new URL(url).host, ...headers }, socket: { remoteAddress: from } }, new URL(url), {});
  for (const url of ['http://localhost:3131', 'http://127.0.0.1:3131', 'http://[::1]:3131', 'http://192.168.1.20', 'http://10.0.0.4', 'http://172.20.0.2', 'http://100.101.2.3', 'http://[fd7a:115c:a1e0::1]', 'https://brain.tail1234.ts.net', 'http://brain.local']) expect([url, may(url)]).toEqual([url, true]);
  for (const url of ['https://brain.example.com', 'https://8.8.8.8', 'http://172.32.0.1', 'http://100.128.0.1', 'https://localhost.example.com', 'https://10.example.com', 'https://ts.net.example.com', 'http://[2606:4700::1111]']) expect([url, may(url)]).toEqual([url, false]);
  expect(may('https://brain.tail1234.ts.net', { 'tailscale-funnel-request': '?1' })).toBe(false);
  expect(may('http://127.0.0.1:3131', { host: 'example-tunnel.example.com' })).toBe(false);
  for (const host of ['', 'evil.example@localhost', '127.0.0.1\\@evil.example', '.ts.net', 'localhost, evil.example', '127.0.0.1.example.com', '1.2.3']) expect([host, may('http://127.0.0.1:3131', { host })]).toEqual([host, false]);
  for (const from of ['127.0.0.1', '::1', '192.168.1.7', '::ffff:10.0.0.3', '100.101.2.3', 'fe80::1', 'fd7a:115c:a1e0::9']) expect([from, may('http://127.0.0.1:3131', {}, from)]).toEqual([from, true]);
  for (const from of ['8.8.8.8', '::ffff:8.8.8.8', '::ffff:808:808', '2606:4700::1111', '']) expect([from, may('http://127.0.0.1:3131', {}, from)]).toEqual([from, false]);
  for (const headers of <Record<string, string>[]>[{ 'x-forwarded-for': '127.0.0.1, 8.8.8.8' }, { 'x-forwarded-host': 'brain.example.com' }, { 'x-real-ip': '8.8.8.8' }, { 'cf-connecting-ip': '8.8.8.8' }, { forwarded: 'for=127.0.0.1' }]) expect([headers, may('http://127.0.0.1:3131', headers)]).toEqual([headers, false]);
  expect(may('https://brain.tail1234.ts.net', { 'x-forwarded-for': '100.101.2.3', 'x-forwarded-host': 'brain.tail1234.ts.net' })).toBe(true);
});
