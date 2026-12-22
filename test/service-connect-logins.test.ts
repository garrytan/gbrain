/**
 * GBrain Connect logins and owner commands, end to end: the real CLI, real
 * agents over stdio, the real vault file, and a made-up tracker behind a
 * made-up OAuth sign-in server on loopback.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { __setDnsLookupForTests } from '../src/core/ssrf-validate.ts';
import { assertServiceAddress, serviceFetch } from '../src/service-connect/address.ts';
import { startOAuthTracker, type OAuthTracker } from './fixtures/service-connect/oauth-tracker.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const LOGIN = 'tracker:work';

describe('service connect logins', () => {
  let home: string;
  let service: OAuthTracker;
  let open: Client[];
  const env = () => ({ PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_FORCE_PASTE: '1' });
  const vault = () => new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
  const saved = async () => (await vault().get(LOGIN))!;
  const renewals = () => service.requests.filter(r => r === '/token refresh_token').length;

  function cli(...args: string[]) {
    const child = Bun.spawn([process.execPath, CLI, 'services', ...args], { env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    return { child, done: async () => { const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); return { out, err, code }; } };
  }
  const run = (...args: string[]) => cli(...args).done();
  const must = async (...args: string[]) => { const r = await run(...args); expect(r.err + r.out + r.code).toEndWith('0'); return r; };

  /** Log in the way an owner does: open the printed address in a browser, which here is a plain request. */
  async function logIn() {
    const { child } = cli('login', 'tracker', '--account', 'work', '--scope', 'issues:read', '--yes');
    const out = new Response(child.stdout).text();
    let err = '';
    let visited = false;
    for await (const chunk of child.stderr as unknown as AsyncIterable<Uint8Array>) {
      err += new TextDecoder().decode(chunk);
      const url = /^ {2}(http\S+)$/m.exec(err)?.[1];
      if (url && !visited) { visited = true; await fetch(url); }
    }
    return { out: await out, err, code: await child.exited };
  }
  async function connect(client = 'claude-code') {
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'services', 'serve', '--client', client], env: env(), stderr: 'ignore' });
    const c = new Client({ name: client, version: '0.0.0' });
    await c.connect(transport);
    open.push(c);
    return c;
  }
  const read = async (c: Client) => {
    const r = await c.callTool({ name: 'tracker__list_issues', arguments: {} });
    const body = JSON.parse((r.content as Array<{ text: string }>)[0].text);
    return r.isError ? { code: body.code, next: body.fix?.next, command: body.fix?.command } : 'read';
  };
  async function connected() {
    await must('add', 'tracker', '--url', service.url, '--yes');
    expect((await logIn()).code).toBe(0);
    for (const client of ['claude-code', 'codex']) await must('allow', 'tracker', '--account', 'work', '--client', client, '--tools', 'list_issues', '--yes');
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'service-logins-'));
    mkdirSync(join(home, '.gbrain'), { mode: 0o700 });
    service = startOAuthTracker();
    open = [];
  });
  afterEach(async () => {
    await Promise.allSettled(open.map(c => c.close()));
    await service.stop();
    rmSync(home, { recursive: true, force: true });
  });

  test('one login serves two agents, and no token is ever printed', async () => {
    await must('add', 'tracker', '--url', service.url, '--yes');
    const login = await logIn();
    expect(login.code).toBe(0);
    await must('allow', 'tracker', '--account', 'work', '--client', 'claude-code', '--tools', 'list_issues', '--yes');
    await must('allow', 'tracker', '--account', 'work', '--client', 'codex', '--tools', 'list_issues', '--yes');
    expect(await read(await connect('claude-code'))).toBe('read');
    expect(await read(await connect('codex'))).toBe('read');
    const tools = await must('tools', 'tracker', '--account', 'work', '--json');
    expect(JSON.parse(tools.out).tools).toContainEqual({ name: 'create_issue', read_only: false });
    const list = await must('list', '--json');
    expect(JSON.parse(list.out).services[0].accounts).toEqual([{ account: 'work', kind: 'oauth2', expiry: expect.any(String), scopes: ['issues:read'], renews: true }]);
    for (const token of service.issued) expect(login.out + login.err + tools.out + list.out).not.toContain(token);
    expect(renewals()).toBe(0);
  });

  test('two agents that need a new token at the same moment renew once', async () => {
    service.setLifetime(1);
    await connected();
    service.setLifetime(3600);
    const agents = await Promise.all([connect('claude-code'), connect('codex')]);
    const before = (await saved()).secret.refresh_token;
    expect(await Promise.all(agents.map(read))).toEqual(['read', 'read']);
    expect(renewals()).toBe(1);
    expect((await saved()).secret.refresh_token).not.toBe(before);
    expect(service.tracker.calls).toHaveLength(2);
  });

  test('a login removed while it is being renewed does not come back', async () => {
    service.setLifetime(1);
    await connected();
    const agent = await connect();
    const release = service.holdTokens();
    const reading = read(agent);
    while (renewals() === 0) await Bun.sleep(10);
    await must('logout', 'tracker', '--account', 'work');
    release();
    expect(await reading).toMatchObject({ code: 'service_not_connected' });
    expect(await vault().get(LOGIN)).toBeNull();
    expect(service.tracker.calls).toHaveLength(0);
  });

  test('a token the service ended early is renewed once, before the call is sent', async () => {
    service.setLifetime(null);
    await connected();
    const agent = await connect();
    service.endAccess();
    expect(await read(agent)).toBe('read');
    expect(renewals()).toBe(1);
    expect(service.tracker.calls).toHaveLength(1);
  });

  test('a login the service ended for good asks for the owner, and other calls keep failing without a loop', async () => {
    await connected();
    const agent = await connect();
    service.endAccess();
    service.endLogins();
    const refused = { code: 'service_login_expired', next: 'tell_user_to_run', command: 'gbrain services login tracker --account work' };
    expect(await read(agent)).toEqual(refused);
    expect(await read(agent)).toEqual(refused);
    expect(renewals()).toBe(2);
    expect(service.tracker.calls).toHaveLength(0);
  });

  test('logging out ends the login at the service and stops a running agent', async () => {
    await connected();
    const agent = await connect();
    expect(await read(agent)).toBe('read');
    const refresh = (await saved()).secret.refresh_token!;
    expect(JSON.parse((await must('logout', 'tracker', '--account', 'work', '--json')).out)).toMatchObject({ removed: true, ended_at_service: true });
    expect(service.revoked).toEqual([refresh]);
    expect(await read(agent)).toMatchObject({ code: 'service_not_connected' });
    expect(readFileSync(join(home, '.gbrain', 'credentials.json'), 'utf8')).not.toContain('made-up');
  });

  test('a login never goes to an address it was not made for', async () => {
    await connected();
    const agent = await connect();
    const other = startOAuthTracker();
    try {
      const path = join(home, '.gbrain', 'services.json');
      writeFileSync(path, readFileSync(path, 'utf8').replace(service.url, other.url), { mode: 0o600 });
      expect(await read(agent)).toMatchObject({ code: 'service_login_other_address' });
      expect(other.tracker.authorizations).toHaveLength(0);
      expect(other.requests).toHaveLength(0);
    } finally { await other.stop(); }
  });

  test('a login does not replace a key that something else saved', async () => {
    await must('add', 'tracker', '--url', service.url, '--yes');
    await vault().put({ id: LOGIN, provider: 'tracker', kind: 'bearer', client_ref: 'byo', secret: { token: 'made-up-key' }, meta: { account: 'work', connected_at: '2026-12-22T00:00:00.000Z' } });
    const { err, code } = await logIn();
    expect(code).not.toBe(0);
    expect(err).toContain('already holds a key');
    expect((await saved()).secret.token).toBe('made-up-key');
    expect(service.requests).toHaveLength(0);
  });

  test.each([
    ['add', ['add', 'tracker', '--url', 'https://tracker.example/mcp']],
    ['allow', ['allow', 'tracker', '--account', 'work', '--client', 'codex', '--tools', 'list_issues']],
    ['login', ['login', 'tracker', '--account', 'work']],
  ])('%s asks the owner first and changes nothing', async (sub, args) => {
    if (sub !== 'add') await must('add', 'tracker', '--url', service.url, '--yes');
    const path = join(home, '.gbrain', 'services.json');
    const before = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const { out, code } = await run(...args, '--json');
    expect(code).toBe(3);
    expect(JSON.parse(out)).toMatchObject({ code: 'confirmation_required', fix: { next: 'ask_user' } });
    expect(existsSync(path) ? readFileSync(path, 'utf8') : null).toBe(before);
    expect(service.requests).toHaveLength(0);
  });

  test('deny and remove take access away from a running agent', async () => {
    await connected();
    const [claude, codex] = await Promise.all([connect('claude-code'), connect('codex')]);
    await must('deny', 'tracker', '--client', 'codex');
    expect(await read(codex)).toMatchObject({ code: 'service_not_granted' });
    expect(await read(claude)).toBe('read');
    const removed = JSON.parse((await must('remove', 'tracker', '--json')).out);
    expect(removed).toMatchObject({ removed_rules: 1, saved_logins: [LOGIN] });
    expect(await read(claude)).toMatchObject({ code: 'service_not_granted' });
  });

  test('a broken rules file is never overwritten', async () => {
    const path = join(home, '.gbrain', 'services.json');
    writeFileSync(path, '{"version":1,', { mode: 0o600 });
    const { err, code } = await run('add', 'tracker', '--url', service.url, '--yes');
    expect(code).not.toBe(0);
    expect(err).toContain('service_grants_invalid');
    expect(readFileSync(path, 'utf8')).toBe('{"version":1,');
  });
});

describe('addresses GBrain Connect may contact', () => {
  const PUBLIC = 'https://tracker.example/mcp';
  afterEach(() => __setDnsLookupForTests(undefined));

  test.each(['http://127.0.0.1:9/token', 'http://tracker.example/token', 'file:///etc/passwd', 'https://user:pw@tracker.example/token'])('a public service may not name %s', address => {
    expect(() => assertServiceAddress(address, PUBLIC)).toThrow();
  });
  test.each(['https://10.0.0.1/token', 'https://169.254.169.254/token', 'https://localhost/token'])('%s is refused', async address => {
    await expect(serviceFetch(PUBLIC)(address)).rejects.toMatchObject({ code: 'INTERNAL_HOST' });
  });
  test('a public name that points at a private address is refused before anything is sent', async () => {
    __setDnsLookupForTests((async () => [{ address: '203.0.113.9', family: 4 }, { address: '192.168.1.5', family: 4 }]) as never);
    let sent = false;
    await expect(serviceFetch(PUBLIC, () => { sent = true; })(PUBLIC)).rejects.toMatchObject({ code: 'DNS_RESOLVED_INTERNAL' });
    expect(sent).toBe(false);
  });
});
