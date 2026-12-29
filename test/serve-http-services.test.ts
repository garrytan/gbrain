/**
 * The owner's page for GBrain Connect, end to end: the real HTTP server with a
 * real owner session, the real rules and vault files, a made-up service behind
 * a made-up sign-in server, and a real agent over stdio.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { keepLastUsed, noteUse, readLastUsed } from '../src/service-connect/last-used.ts';
import { startOAuthTracker, type OAuthTracker } from './fixtures/service-connect/oauth-tracker.ts';
import { envForFile } from './helpers/with-env.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const home = mkdtempSync(join(tmpdir(), 'services-page-'));
const dir = join(home, '.gbrain');
envForFile({ GBRAIN_HOME: home, GBRAIN_TEST_SERVICE_LOGINS: undefined });

const API = '/admin/api/v1/services';
const ACCOUNT = `${API}/tracker/accounts/work`;
const PAGE = 'https://home.example/oauth/connected/tracker';
type Answer = { status: number; body: Record<string, any> };

describe('/admin/api/v1/services', () => {
  let engine: PGLiteEngine;
  let server: Server;
  let base: string;
  let admin: string;
  let service: OAuthTracker;
  let owner: string;

  const session = async () => {
    const res = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: admin }) });
    return res.headers.get('set-cookie')!.split(';')[0]!;
  };
  async function call(method: string, path: string, body?: object, headers: Record<string, string> = { Cookie: owner, Origin: base }): Promise<Answer> {
    const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    // No answer of this page may carry a login, a key or a code.
    for (const secret of service.issued) expect(text).not.toContain(secret);
    return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : { text } };
  }
  const must = async (...args: Parameters<typeof call>) => { const r = await call(...args); expect(r).toMatchObject({ status: 200 }); return r.body; };
  const allowUnencrypted = async () => must('PUT', '/admin/api/v1/service-logins/unencrypted', { allowed: true, sentence: (await must('GET', API)).unencrypted_logins.sentence });
  const saved = () => new FileVaultBackend().get('tracker:work');

  /** The owner's browser: follows the sign-in page and hands back what arrives at the page's address. */
  async function approve(url: string) {
    const back = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location')!);
    expect(back.origin + back.pathname).toBe(PAGE);
    return Object.fromEntries(back.searchParams) as { state: string; code: string; iss?: string };
  }
  async function signIn() {
    const started = await must('POST', `${ACCOUNT}/login/start`, { redirect_uri: PAGE, scope: 'issues:read' });
    return must('POST', `${ACCOUNT}/login/finish`, await approve(started.authorization_url));
  }
  async function ready() {
    await allowUnencrypted();
    await must('POST', `${API}/tracker`, { url: service.url });
    await signIn();
  }
  async function asAgent(client: string, run: (c: Client) => Promise<void>) {
    const c = new Client({ name: client, version: '0.0.0' });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'services', 'serve', '--client', client], env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home }, stderr: 'ignore' }));
    try { await run(c); } finally { await c.close(); }
  }

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const app = express();
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}`;
    admin = (await buildServeHttpApp(app, engine, { port, bind: '127.0.0.1', publicUrl: base, tokenTtl: 3600, enableDcr: false, usageGbrainHome: home, suppressBootstrapToken: true })).bootstrapToken;
  }, 30_000);
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    service = startOAuthTracker();
    owner = await session();
  });
  afterEach(() => service.stop());

  const ROUTES: Array<[string, string, object?]> = [
    ['GET', API], ['PUT', '/admin/api/v1/service-logins/unencrypted', { allowed: true }], ['POST', `${API}/tracker`, { url: 'https://tracker.example/mcp' }], ['DELETE', `${API}/tracker`],
    ['POST', `${ACCOUNT}/login/start`, { redirect_uri: PAGE }], ['POST', `${ACCOUNT}/login/finish`, { state: 's', code: 'c' }], ['POST', `${ACCOUNT}/key`, { key: 'made-up-key' }], ['GET', `${ACCOUNT}/tools`],
    ['PUT', `${ACCOUNT}/agents/codex`, { tools: ['list_issues'] }], ['DELETE', `${ACCOUNT}/agents/codex`], ['POST', `${ACCOUNT}/logout`],
  ];

  test('nobody but the owner gets in: not without a session, not with an admin MCP token, and no change from another site', async () => {
    const registered = await must('POST', '/admin/api/register-client', { name: 'agent-fork', scopes: 'read write admin', grantTypes: ['client_credentials'] });
    const token = await (await fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: registered.clientId, client_secret: registered.clientSecret, scope: 'read write admin' }) })).json() as { access_token: string };
    expect(token.access_token).toBeTruthy();
    for (const [method, path, body] of ROUTES) {
      expect({ path, status: (await call(method, path, body, {})).status }).toEqual({ path, status: 401 });
      expect({ path, status: (await call(method, path, body, { Authorization: `Bearer ${token.access_token}`, Origin: base })).status }).toEqual({ path, status: 401 });
      if (method === 'GET') continue;
      for (const headers of [{ Cookie: owner }, { Cookie: owner, Origin: 'https://attacker.example' }] as Array<Record<string, string>>) {
        expect(await call(method, path, body, headers)).toMatchObject({ status: 403, body: { code: 'CSRF_REJECTED' } });
      }
    }
    expect(existsSync(join(dir, 'services.json'))).toBe(false);
    expect(existsSync(join(dir, 'credentials.json'))).toBe(false);
    expect(await must('GET', API)).toMatchObject({ services: [] });
  });

  test('from the first tap to an agent that reads, and back', async () => {
    await ready();
    expect((await saved())!.meta).toMatchObject({ account: 'work', service_login: { service_url: service.url } });
    expect((await must('GET', `${ACCOUNT}/tools`)).tools).toContainEqual({ name: 'list_issues', read_only: true });

    const { agent } = await must('PUT', `${ACCOUNT}/agents/codex`, { access: 'read' });
    expect(agent).toMatchObject({ client: 'codex', user: 'owner', brain: 'host', account: 'work' });
    expect(agent.tools).toContain('list_issues');
    const reading = (await must('GET', `${ACCOUNT}/tools`)).tools.filter((t: { read_only: boolean }) => t.read_only).map((t: { name: string }) => t.name);
    expect(agent.tools).toEqual(reading);

    const agents = async () => (await must('GET', API)).services[0].agents;
    expect(await agents()).toMatchObject([{ client: 'codex', last_used_at: null }]);
    await asAgent('codex', async c => {
      expect((await c.callTool({ name: 'tracker__list_issues', arguments: {} })).isError).toBeFalsy();
      // The agent doesn't wait until the time is saved.
      for (let i = 0; i < 100 && (await agents())[0].last_used_at === null; i++) await Bun.sleep(20);
      await must('DELETE', `${ACCOUNT}/agents/codex`);
      expect(JSON.stringify(await c.callTool({ name: 'tracker__list_issues', arguments: {} }))).toContain('service_not_granted');
    });
    await must('PUT', `${ACCOUNT}/agents/codex`, { tools: ['list_issues'] });
    expect(Date.now() - Date.parse((await agents())[0].last_used_at)).toBeLessThan(60_000);
    await asAgent('claude-code', async c => {
      expect((await c.listTools()).tools).toEqual([]);
      expect(JSON.stringify(await c.callTool({ name: 'tracker__list_issues', arguments: {} }))).toContain('service_not_granted');
    });

    expect(await must('POST', `${ACCOUNT}/logout`)).toMatchObject({ removed: true, ended_at_service: true });
    expect(await saved()).toBeNull();
    expect(await must('DELETE', `${API}/tracker`)).toMatchObject({ removed: true, saved_logins: [] });
    expect((await must('GET', API)).services).toEqual([]);
  }, 60_000);

  test('nothing is saved until the owner accepts saving without encryption, and he can take it back', async () => {
    await must('POST', `${API}/tracker`, { url: service.url });
    const refused = async () => {
      expect(await call('POST', `${ACCOUNT}/login/start`, { redirect_uri: PAGE })).toMatchObject({ status: 409, body: { code: 'service_login_not_enabled' } });
      expect(await call('POST', `${ACCOUNT}/key`, { key: 'made-up-key' })).toMatchObject({ status: 409, body: { code: 'service_login_not_enabled' } });
    };
    await refused();
    for (const body of [{ allowed: true }, { allowed: true, sentence: 'yes' }, { allowed: 'true' }]) expect((await call('PUT', '/admin/api/v1/service-logins/unencrypted', body)).status).toBe(400);
    expect((await must('GET', API)).unencrypted_logins).toMatchObject({ needed: true, allowed_at: null });
    await refused();

    await allowUnencrypted();
    expect((await must('GET', API)).unencrypted_logins).toMatchObject({ needed: false, allowed_at: expect.any(String) });
    const waiting = await must('POST', `${ACCOUNT}/login/start`, { redirect_uri: PAGE });
    const arrived = await approve(waiting.authorization_url);
    await must('PUT', '/admin/api/v1/service-logins/unencrypted', { allowed: false });
    expect(await call('POST', `${ACCOUNT}/login/finish`, arrived)).toMatchObject({ status: 409, body: { code: 'service_login_not_enabled' } });
    await refused();
    expect(await saved()).toBeNull();
    expect(service.issued).toEqual([]);
  });

  test('where saved logins are encrypted there is nothing to accept, and only the agent he allowed reads', async () => {
    const custody = async (args: string[], input = '') => {
      const child = Bun.spawn([process.execPath, CLI, 'custody', ...args, '--json'], { env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
      child.stdin.write(input);
      await child.stdin.end();
      return JSON.parse(await new Response(child.stdout).text()) as Record<string, unknown>;
    };
    const recovery = join(home, 'recovery.key');
    try {
      expect(await custody(['init', '--recovery-out', recovery])).toMatchObject({ ok: true });
      await must('POST', `${API}/tracker`, { url: service.url });
      expect((await must('GET', API)).unencrypted_logins).toMatchObject({ needed: true, allowed_at: null });
      expect(await call('POST', `${ACCOUNT}/login/start`, { redirect_uri: PAGE })).toMatchObject({ status: 409, body: { code: 'service_login_not_enabled' } });
      const key = readFileSync(recovery, 'utf8');
      rmSync(recovery);
      expect(await custody(['recovery', 'confirm', '--recovery-key-stdin'], key)).toMatchObject({ confirmed: true });
      expect((await must('GET', API)).unencrypted_logins).toMatchObject({ needed: false, allowed_at: null });

      service.setLifetime(1);
      await signIn();
      service.setLifetime(3600);
      const onDisk = () => readFileSync(join(dir, 'credentials.json'), 'utf8');
      const unreadable = () => { for (const secret of [...service.issued, 'made-up-client']) expect(onDisk()).not.toContain(secret); };
      unreadable();
      await must('PUT', `${ACCOUNT}/agents/codex`, { tools: ['list_issues'] });
      const before = onDisk();
      await asAgent('codex', async c => {
        expect((await c.callTool({ name: 'tracker__list_issues', arguments: {} })).isError).toBeFalsy();
        expect(onDisk()).not.toBe(before);
        unreadable();
        await must('POST', `${ACCOUNT}/logout`);
        expect(JSON.stringify(await c.callTool({ name: 'tracker__list_issues', arguments: {} }))).toContain('service_not_connected');
      });
      await asAgent('claude-code', async c => {
        expect((await c.listTools()).tools).toEqual([]);
        expect(JSON.stringify(await c.callTool({ name: 'tracker__list_issues', arguments: {} }))).toContain('service_not_granted');
      });
      expect(service.revoked).toHaveLength(1);
    } finally {
      for (const left of [recovery, join(home, '.config')]) rmSync(left, { recursive: true, force: true });
    }
  }, 60_000);

  describe('finishing a login', () => {
    let before: string;
    let arrived: { state: string; code: string; iss?: string };
    beforeEach(async () => {
      await ready();
      before = readFileSync(join(dir, 'credentials.json'), 'utf8');
      arrived = await approve((await must('POST', `${ACCOUNT}/login/start`, { redirect_uri: PAGE })).authorization_url);
    });
    const untouched = () => expect(readFileSync(join(dir, 'credentials.json'), 'utf8')).toBe(before);
    const finish = (body: object, headers?: Record<string, string>, path = ACCOUNT) => call('POST', `${path}/login/finish`, body, headers);

    test('works once', async () => {
      expect((await finish(arrived)).status).toBe(200);
      const after = readFileSync(join(dir, 'credentials.json'), 'utf8');
      expect(after).not.toBe(before);
      expect((await finish(arrived)).status).toBe(400);
      expect(readFileSync(join(dir, 'credentials.json'), 'utf8')).toBe(after);
    });

    test('only in the session and for the account that started it', async () => {
      expect((await finish(arrived, { Cookie: await session(), Origin: base })).status).toBe(400);
      expect((await finish(arrived, undefined, `${API}/tracker/accounts/home`)).status).toBe(400);
      expect((await finish({ ...arrived, state: 'made-up' })).status).toBe(400);
      untouched();
      expect((await finish(arrived)).status).toBe(200);
    });

    test('a wrong code, or an answer from another sign-in server, leaves the login before it as it was', async () => {
      expect(await finish({ ...arrived, code: 'made-up' })).toMatchObject({ status: 409, body: { code: 'service_login_failed' } });
      untouched();
      for (const iss of ['https://attacker.example', undefined, null]) {
        const again = await approve((await must('POST', `${ACCOUNT}/login/start`, { redirect_uri: PAGE })).authorization_url);
        expect(await finish({ ...again, iss })).toMatchObject({ status: 409, body: { code: 'service_login_failed' } });
      }
      untouched();
      expect((await must('GET', `${ACCOUNT}/tools`)).tools.length).toBeGreaterThan(0);
    });

    test('a service that got another address meanwhile gets no login', async () => {
      await must('DELETE', `${API}/tracker`);
      await must('POST', `${API}/tracker`, { url: 'https://tracker.example/mcp' });
      expect((await finish(arrived)).status).toBe(400);
      untouched();
    });
  });

  test('the page can tell "sign in again" from "not answering" and "never signed in"', async () => {
    await allowUnencrypted();
    await must('POST', `${API}/tracker`, { url: service.url });
    expect(await call('GET', `${ACCOUNT}/tools`)).toMatchObject({ status: 409, body: { code: 'service_not_connected' } });
    await signIn();
    service.endAccess();
    service.endLogins();
    expect(await call('GET', `${ACCOUNT}/tools`)).toMatchObject({ status: 409, body: { code: 'service_login_expired', retryable: false } });
    await signIn();
    await service.stop();
    expect(await call('GET', `${ACCOUNT}/tools`)).toMatchObject({ status: 503, body: { code: 'service_unavailable', retryable: true } });
  });

  test('a service that refuses the page as an app says so at once; one that only fails there does not', async () => {
    await allowUnencrypted();
    await must('POST', `${API}/tracker`, { url: service.url });
    const start = () => call('POST', `${ACCOUNT}/login/start`, { redirect_uri: PAGE });
    for (const body of ['{"error":"invalid_redirect_uri"}', '<html>no</html>']) {
      service.refuseApps(400, body);
      const { status, body: problem } = await start();
      expect({ status, code: problem.code }).toEqual({ status: 409, code: 'service_app_refused' });
      expect(problem.detail).toContain('https://home.example');
    }
    service.refuseApps(500, 'broken');
    expect((await start()).body.code).toBe('service_login_failed');
  });

  test('a key is saved, never sent back, and goes to the approved address only', async () => {
    await allowUnencrypted();
    await must('POST', `${API}/tracker`, { url: service.url });
    const key = 'made-up-key-that-must-not-return';
    expect(JSON.stringify(await must('POST', `${ACCOUNT}/key`, { key }))).not.toContain(key);
    expect((await saved())!.secret.token).toBe(key);
    expect(JSON.stringify(await must('GET', API))).not.toContain(key);
    expect((await must('GET', API)).services[0].accounts).toMatchObject([{ account: 'work', kind: 'key' }]);
    for (const bad of ['', 'with space', 'line\nbreak', 7]) expect((await call('POST', `${ACCOUNT}/key`, { key: bad })).status).toBe(400);
    expect(await call('POST', `${API}/tracker`, { url: 'https://other.example/mcp' })).toMatchObject({ status: 400 });
  });

  test('refuses names and addresses the command line refuses too', async () => {
    await allowUnencrypted();
    for (const [name, url] of [['google', 'https://mail.example/mcp'], ['tracker', 'http://tracker.example/mcp'], ['tracker', 'https://user:pw@tracker.example/mcp'], ['Tracker', 'https://tracker.example/mcp']]) {
      expect({ name, url, status: (await call('POST', `${API}/${name}`, { url })).status }).toEqual({ name, url, status: 400 });
    }
    await must('POST', `${API}/tracker`, { url: service.url });
    for (const redirect_uri of ['http://home.example/back', 'homeapp://back', '', undefined]) expect((await call('POST', `${ACCOUNT}/login/start`, { redirect_uri })).status).toBe(400);
    for (const body of [{}, { access: 'write' }, { tools: [] }, { tools: [7] }, { tools: 'list_issues' }, { access: 'read', tools: ['list_issues'] }]) expect((await call('PUT', `${ACCOUNT}/agents/codex`, body)).status).toBe(400);
    expect((await call('PUT', `${ACCOUNT}/agents/${encodeURIComponent('two words')}`, { tools: ['list_issues'] })).status).toBe(400);
    expect((await call('POST', `${API}/tracker/accounts/Work/logout`)).status).toBe(400);
    expect(await call('PUT', `${API}/other/accounts/work/agents/codex`, { tools: ['x'] })).toMatchObject({ status: 404 });
    expect((await must('GET', API)).services[0].agents).toEqual([]);
  });

  test('damaged rules let nothing through, and are not overwritten', async () => {
    writeFileSync(join(dir, 'services.json'), '{"version":1', { mode: 0o600 });
    expect(await call('GET', API)).toMatchObject({ status: 409, body: { code: 'service_grants_invalid' } });
    expect(await call('POST', `${API}/tracker`, { url: service.url })).toMatchObject({ status: 409, body: { code: 'service_grants_invalid' } });
    expect(readFileSync(join(dir, 'services.json'), 'utf8')).toBe('{"version":1');
  });
});

test('the times of use keep only what still has a rule, and survive a damaged file', async () => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'services-last-used.json');
  rmSync(path, { force: true });
  await noteUse('a', () => ['a'], path);
  expect(existsSync(path)).toBe(false);
  await Promise.all([keepLastUsed(path), keepLastUsed(path)]);
  await noteUse('a', () => ['a', 'b'], path);
  await Promise.all([noteUse('b', () => ['a', 'b'], path), noteUse('a', () => ['a', 'b'], path)]);
  expect([...readLastUsed(path).keys()].sort()).toEqual(['a', 'b']);
  await noteUse('c', () => ['b', 'c'], path);
  expect([...readLastUsed(path).keys()].sort()).toEqual(['b', 'c']);
  writeFileSync(path, 'broken', { mode: 0o600 });
  expect(readLastUsed(path).size).toBe(0);
  await noteUse('c', () => ['c'], path);
  expect([...readLastUsed(path).keys()]).toEqual(['c']);
});
