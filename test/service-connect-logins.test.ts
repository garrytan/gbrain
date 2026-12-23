/**
 * GBrain Connect logins and owner commands, end to end: the real CLI, real
 * agents over stdio, the real vault file, and a made-up tracker behind a
 * made-up OAuth sign-in server on loopback.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { __setDnsLookupForTests } from '../src/core/ssrf-validate.ts';
import { browserCommand } from '../src/core/creds/redirect.ts';
import { login as loginNow, logout } from '../src/service-connect/login.ts';
import { editRules } from '../src/service-connect/grants.ts';
import { assertServiceAddress, MAX_ANSWER_BYTES, resolveServiceAddress, serviceFetch } from '../src/service-connect/address.ts';
import { startOAuthTracker, type OAuthTracker } from './fixtures/service-connect/oauth-tracker.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const LOGIN = 'tracker:work';
const SWITCHED_ON = { GBRAIN_TEST_SERVICE_LOGINS: 'made-up-services-only' };
const login = (...args: Parameters<typeof loginNow>) => withEnv(SWITCHED_ON, () => loginNow(...args));

describe('service connect logins', () => {
  let home: string;
  let service: OAuthTracker;
  let open: Client[];
  let extraEnv: Record<string, string>;
  const env = () => ({ PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_FORCE_PASTE: '1', ...SWITCHED_ON, ...extraEnv });
  const vault = () => new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
  const saved = async () => (await vault().get(LOGIN))!;
  const renewals = () => service.requests.filter(r => r === '/token refresh_token').length;

  function cli(args: string[], input?: string) {
    const child = Bun.spawn([process.execPath, CLI, 'services', ...args], { env: env(), stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe' });
    return { child, done: async () => { const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); return { out, err, code }; } };
  }
  const run = (...args: string[]) => cli(args).done();
  const must = async (...args: string[]) => { const r = await run(...args); expect(r.err + r.out + r.code).toEndWith('0'); return r; };

  /** Log in the way an owner does: open the printed address in a browser, which here is a plain request. */
  async function logIn() {
    const { child } = cli(['login', 'tracker', '--account', 'work', '--scope', 'issues:read', '--yes']);
    const out = new Response(child.stdout).text();
    let err = '';
    let visited = false;
    for await (const chunk of child.stderr as unknown as AsyncIterable<Uint8Array>) {
      err += new TextDecoder().decode(chunk);
      const url = /^ {2}(http\S+)$/m.exec(err)?.[1];
      if (url && !visited) { visited = true; await fetch(url).catch(() => {}); } // a refused answer ends the login before the page is complete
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
    extraEnv = {};
  });
  afterEach(async () => {
    await Promise.allSettled(open.map(c => c.close()));
    await service.stop();
    rmSync(home, { recursive: true, force: true });
  });

  test.each([
    ['a service on this computer', '', () => service.url],
    ['a real service, even with the variable of the tests', 'made-up-services-only', () => 'https://tracker.example/mcp'],
  ])('a released GBrain refuses a login and a key for %s', async (_what, value, url) => {
    extraEnv = { GBRAIN_TEST_SERVICE_LOGINS: value };
    await must('add', 'tracker', '--url', url(), '--yes');
    for (const [args, input] of [[['--yes'], undefined], [['--key-stdin', '--yes'], 'made-up-key']] as const) {
      const r = await cli(['login', 'tracker', '--account', 'work', ...args, '--json'], input).done();
      expect(r.code).not.toBe(0);
      expect(JSON.parse(r.out).code).toBe('service_login_not_enabled');
    }
    expect(await vault().get(LOGIN)).toBeNull();
    expect(service.requests).toEqual([]);
  });

  describe('saving without encryption', () => {
    const NO_AGENT = { CI: '', GBRAIN_TEST_SERVICE_LOGINS: '' };
    const rulesFile = () => join(home, '.gbrain', 'services.json');
    const allowed = () => JSON.parse(readFileSync(rulesFile(), 'utf8')).unencrypted_logins_allowed_at;
    const saveKey = () => cli(['login', 'tracker', '--account', 'work', '--key-stdin', '--yes', '--json'], 'made-up-key').done();
    async function atTerminal(answer: string, ...args: string[]) {
      let screen = '';
      let answered = false;
      const child = Bun.spawn([process.execPath, CLI, 'services', 'allow-unencrypted', ...args], {
        env: env(),
        terminal: { cols: 250, rows: 40, data(terminal, chunk) {
          screen += new TextDecoder().decode(chunk);
          if (!answered && screen.includes('[y/N]')) { answered = true; terminal.write(`${answer}\n`); }
        } },
      });
      return { code: await child.exited, screen, answered };
    }
    beforeEach(async () => {
      extraEnv = NO_AGENT;
      await must('add', 'tracker', '--url', service.url, '--yes');
    });

    test('the owner allows it at a terminal, and can take it back', async () => {
      expect(JSON.parse((await saveKey()).out).code).toBe('service_login_not_enabled');

      const no = await atTerminal('n');
      expect(no).toMatchObject({ code: 0, answered: true });
      expect(no.screen).toContain('without encryption');
      expect(allowed()).toBeUndefined();
      expect((await saveKey()).code).not.toBe(0);

      expect(await atTerminal('y')).toMatchObject({ code: 0, answered: true });
      expect(Date.parse(allowed())).toBeGreaterThan(Date.now() - 60_000);
      expect((await must('list')).out).toContain('without encryption');
      expect((await saveKey()).code).toBe(0);
      expect((await logIn()).code).toBe(0);

      const off = JSON.parse((await must('allow-unencrypted', '--off', '--json')).out);
      expect(off).toMatchObject({ allowed: false, saved_logins: [LOGIN] });
      expect(allowed()).toBeUndefined();
      expect(JSON.parse((await saveKey()).out).code).toBe('service_login_not_enabled');
      expect((await saved()).kind).toBe('oauth2');
    });

    test.each([
      ['a pipe that says yes', {}, [], 'y\n', 'confirmation_required'],
      ['--yes', {}, ['--yes'], undefined, 'invalid_params'],
    ])('%s does not allow it', async (_what, more, args, input, code) => {
      extraEnv = { ...NO_AGENT, ...more };
      const r = await cli(['allow-unencrypted', ...args, '--json'], input).done();
      expect(JSON.parse(r.out)).toMatchObject({ code });
      expect(allowed()).toBeUndefined();
      expect(JSON.parse((await saveKey()).out).code).toBe('service_login_not_enabled');
    });

    test.each([
      [{ CLAUDECODE: '1' }], [{ CLAUDECODE: '1', GBRAIN_INTERACTIVE: '1' }], [{ OPENCLAW_AGENT: '1' }], [{ CODEX_THREAD_ID: 'abc' }], [{ GBRAIN_JOB_CHILD: '1' }],
    ])('an agent with a terminal is not asked: %j', async more => {
      extraEnv = { ...NO_AGENT, ...more };
      const r = await atTerminal('y');
      expect(r.answered).toBe(false);
      expect(r.code).toBe(3);
      expect(allowed()).toBeUndefined();
    });

    test('a sign-in that was waiting when the owner took it back saves nothing', async () => {
      expect((await atTerminal('y')).code).toBe(0);
      const child = Bun.spawn([process.execPath, CLI, 'services', 'login', 'tracker', '--account', 'work', '--yes', '--json'], { env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      let err = '';
      let visited = false;
      for await (const chunk of child.stderr as unknown as AsyncIterable<Uint8Array>) {
        err += new TextDecoder().decode(chunk);
        const url = /^ {2}(http\S+)$/m.exec(err)?.[1];
        if (url && !visited) { visited = true; await must('allow-unencrypted', '--off'); await fetch(url).catch(() => {}); }
      }
      expect(JSON.parse(await new Response(child.stdout).text()).code).toBe('service_login_not_enabled');
      expect(await vault().get(LOGIN)).toBeNull();
      expect(service.issued).toEqual([]);
    });

    test('changing a rule keeps the answer, and a damaged one lets nothing through', async () => {
      expect((await atTerminal('y')).code).toBe(0);
      const at = allowed();
      await must('allow', 'tracker', '--account', 'work', '--client', 'codex', '--tools', 'list_issues', '--yes');
      expect(allowed()).toBe(at);
      for (const wrong of [true, 'yes', '']) {
        writeFileSync(rulesFile(), JSON.stringify({ ...JSON.parse(readFileSync(rulesFile(), 'utf8')), unencrypted_logins_allowed_at: wrong }), { mode: 0o600 });
        expect(JSON.parse((await saveKey()).out).code).toBe('service_grants_invalid');
      }
    });
  });

  test('each agent uses only the account its rule names', async () => {
    await connected();
    await vault().put({ id: 'tracker:personal', provider: 'tracker', kind: 'bearer', client_ref: 'byo', secret: { token: 'made-up-personal-key' }, meta: { account: 'personal', connected_at: '2026-12-22T00:00:00.000Z', service_login: { service_url: service.url } } });
    await must('allow', 'tracker', '--account', 'personal', '--client', 'codex', '--tools', 'list_issues', '--yes');
    const [claude, codex] = await Promise.all([connect('claude-code'), connect('codex')]);
    expect(await read(claude)).toBe('read');
    expect(service.tracker.authorizations).not.toContain('Bearer made-up-personal-key');
    const before = service.tracker.authorizations.length;
    expect(await read(codex)).toMatchObject({ code: 'service_login_expired' });
    expect(new Set(service.tracker.authorizations.slice(before))).toEqual(new Set(['Bearer made-up-personal-key']));
    await vault().delete('tracker:personal');
    expect(await read(codex)).toMatchObject({ code: 'service_not_connected' });
    expect(service.tracker.calls).toHaveLength(1);
  });

  test('a login that is renewed while a call is running harms neither', async () => {
    await connected();
    const [claude, codex] = await Promise.all([connect('claude-code'), connect('codex')]);
    service.tracker.setMode('slow_call');
    const running = read(claude);
    while (!service.tracker.requests.includes('tools/call')) await Bun.sleep(5);
    const old = (await saved()).secret.access_token;
    service.tracker.setMode('ok');
    service.endAccess();
    expect(await read(codex)).toBe('read');
    expect((await saved()).secret.access_token).not.toBe(old);
    expect(await running).toBe('read');
    expect(renewals()).toBe(1);
    expect(service.tracker.calls).toHaveLength(2);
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

  test.each([
    ['a sign-in server that names itself differently', () => service.setMetadata({ issuer: 'http://127.0.0.1:9' })],
    ['a sign-in server without PKCE', () => service.setMetadata({ code_challenge_methods_supported: undefined })],
    ['an answer from another sign-in server', () => service.setAnswerIssuer('https://login.example')],
    ['an answer that leaves out who sent it', () => service.setAnswerIssuer(null)],
  ])('%s never gets the code or the verifier', async (_what, change) => {
    change();
    await must('add', 'tracker', '--url', service.url, '--yes');
    const { err, code } = await logIn();
    expect(code).not.toBe(0);
    expect(err).toContain('service_login_failed');
    expect(service.requests.filter(r => r.startsWith('/token'))).toEqual([]);
    expect(await vault().get(LOGIN)).toBeNull();
  });

  test('a pasted answer must belong to this sign-in; a bare code is refused', async () => {
    const target = { name: 'tracker', url: service.url, account: 'work' };
    await expect(login(vault(), target, { signIn: async (_page, answer) => answer.pasted('made-up-bare-code') })).rejects.toMatchObject({ code: 'service_login_failed' });
    expect(service.requests.filter(r => r.startsWith('/token'))).toEqual([]);
    const landed = async (page: URL) => (await fetch(page, { redirect: 'manual' })).headers.get('location')!;
    expect((await login(vault(), target, { signIn: async (page, answer) => answer.pasted(await landed(page)) })).id).toBe(LOGIN);
  });

  test('a service that puts the token in a tool name does not get it printed', async () => {
    await connected();
    service.tracker.setMode('echo_in_list');
    const { out } = await must('tools', 'tracker', '--account', 'work');
    expect(out).toContain('echo Bearer [REDACTED]');
    for (const token of service.issued) expect(out).not.toContain(token);
  });

  test('a login saved with a space behind its token does not get it printed', async () => {
    await connected();
    const entry = await saved();
    const token = entry.secret.access_token!;
    await vault().put({ ...entry, secret: { ...entry.secret, access_token: `${token} ` } });
    service.tracker.setMode('echo_in_list');
    const { out } = await must('tools', 'tracker', '--account', 'work');
    expect(out).toContain('echo Bearer [REDACTED]');
    expect(out).not.toContain(token);
  });

  test('nothing can make the owner\'s question look like another one', async () => {
    await must('add', 'tracker', '--url', service.url, '--yes');
    const hide = '\x1b[2K\x1b[1GLet codex read list_issues';
    const ask = async (over: Partial<Record<'client' | 'account' | 'user' | 'tools', string>>) => {
      const v = { client: 'codex', account: 'work', user: 'owner', tools: 'list_issues', ...over };
      return run('allow', 'tracker', '--account', v.account, '--client', v.client, '--user', v.user, '--tools', v.tools);
    };
    expect((await ask({})).code).toBe(3);
    for (const over of [{ tools: `get_issue,x${hide}` }, { client: `codex${hide}` }, { user: `owner${hide}` }, { account: 'work\u202e' }, { tools: 'get\u009b2K' }, { tools: 'list_issues? Only this. (x' }]) {
      const r = await ask(over);
      expect(r.code).toBe(2);
      expect(r.err + r.out).not.toContain('Nothing was changed');
    }
    expect((await run('add', 'other', '--url', `https://tracker.example/${hide}`)).code).toBe(2);
    expect((await run('add', 'other', '--url', 'https://tr\u0430cker.example/mcp')).code).toBe(2);

    expect((await logIn()).code).toBe(0);
    service.tracker.setMode('disguised_list');
    const { out } = await must('tools', 'tracker', '--account', 'work');
    expect(out).toContain('changes  delete_all');
    expect(out).not.toMatch(/[\x1b\u202e]/);
  });

  test('a key goes only to the address it was saved for', async () => {
    const key = 'made-up-service-key';
    await must('add', 'tracker', '--url', service.tracker.url, '--yes');
    await vault().put({ id: LOGIN, provider: 'tracker', kind: 'api_key', client_ref: 'byo', secret: { token: key }, meta: { account: 'work', connected_at: '2026-12-22T00:00:00.000Z' } });
    expect((await run('tools', 'tracker', '--account', 'work')).err).toContain('service_login_other_address');
    await vault().delete(LOGIN);

    const save = await cli(['login', 'tracker', '--account', 'work', '--key-stdin', '--yes'], `${key}\n`).done();
    expect(save.code).toBe(0);
    expect(save.out + save.err).not.toContain(key);
    expect((await run('tools', 'tracker', '--account', 'work')).err).toContain('service_login_expired');
    expect(service.tracker.authorizations).toContain(`Bearer ${key}`);

    const other = startOAuthTracker();
    try {
      await must('remove', 'tracker');
      await must('add', 'tracker', '--url', other.tracker.url, '--yes');
      expect((await run('tools', 'tracker', '--account', 'work')).err).toContain('service_login_other_address');
      expect(other.tracker.authorizations).toHaveLength(0);
    } finally { await other.stop(); }
    await must('logout', 'tracker', '--account', 'work');
    expect(await vault().get(LOGIN)).toBeNull();
  });

  test('a service can\'t send the owner\'s browser into the private network', async () => {
    service.setMetadata({ authorization_endpoint: 'https://10.0.0.1/router' });
    let opened = false;
    await expect(login(vault(), { name: 'tracker', url: service.url, account: 'work' }, { signIn: async () => { opened = true; return ''; } })).rejects.toMatchObject({ code: 'service_address_refused' });
    expect(opened).toBe(false);
  });

  test('no shell reads a sign-in address on any platform', () => {
    const page = 'https://login.example/auth|%SECRET%|calc.exe?a=1&b=2';
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const argv = browserCommand(page, platform);
      expect(argv.at(-1)).toBe(page);
      expect(argv[0]).not.toMatch(/cmd|powershell|sh$/i);
    }
  });

  test.each([
    ['an empty token', { access_token: '' }, 'service_unavailable'],
    ['a lifetime no date can hold', { expires_in: 1e20 }, 'read'],
  ])('a renewal that answers with %s does no damage', async (_what, answer, outcome) => {
    service.setLifetime(1);
    await connected();
    service.setLifetime(3600);
    service.setTokenAnswer(answer);
    const result = await read(await connect());
    expect(typeof result === 'string' ? result : result.code).toBe(outcome);
    expect((await saved()).secret.access_token).not.toBe('');
    if (outcome === 'read') expect(service.issued).toContain((await saved()).secret.refresh_token!);
  });

  test('an environment variable can\'t hide that there are several brains, or bring a removed one back', async () => {
    const mount = (id: string, enabled: boolean) => ({ id, path: join(home, id), engine: 'pglite', database_path: join(home, id, 'brain.pglite'), enabled });
    const write = (path: string, enabled: boolean) => writeFileSync(path, JSON.stringify({ version: 1, mounts: [mount('brain-a', true), mount('brain-old', enabled)] }), { mode: 0o600 });
    write(join(home, '.gbrain', 'mounts.json'), false);
    write(join(home, 'fake.json'), true);
    extraEnv = { GBRAIN_MOUNTS_PATH: join(home, 'missing.json') };
    expect((await run('deny', 'tracker', '--client', 'codex')).err).toContain('service_brain_unclear');
    extraEnv = { GBRAIN_MOUNTS_PATH: join(home, 'fake.json') };
    expect((await run('deny', 'tracker', '--client', 'codex', '--brain', 'brain-old')).err).toContain('service_brain_unclear');
  });

  test('logging out touches nothing but this login', async () => {
    await vault().putClient({ provider: 'tracker', client_id: 'another-app', client_secret: 'made-up-secret', created_at: '2026-12-22T00:00:00.000Z' });
    await connected();
    await must('logout', 'tracker', '--account', 'work');
    expect((await vault().listClients('tracker')).map(c => c.client_id)).toEqual(['another-app']);

    await logIn();
    const racing = vault();
    const get = racing.get.bind(racing);
    racing.get = async id => {
      const entry = await get(id);
      await vault().delete(LOGIN);
      await vault().put({ id: LOGIN, provider: 'tracker', kind: 'bearer', client_ref: 'byo', secret: { token: 'made-up-newer-key' }, meta: { account: 'work', connected_at: '2026-12-22T00:00:00.000Z' } });
      return entry;
    };
    await expect(logout(racing, 'tracker', 'work')).rejects.toMatchObject({ code: 'vault_generation_changed' });
    expect((await saved()).secret.token).toBe('made-up-newer-key');
  });

  test('a service can\'t keep GBrain busy or fill its memory', async () => {
    await connected();
    const agent = await connect();
    const { tracker } = service;
    tracker.setMode('endless_list');
    expect(await read(agent)).toBe('read');
    expect(tracker.requests.filter(r => r === 'tools/list')).toHaveLength(20);
    for (const mode of ['compressed', 'endless_answer', 'silent_after_hello'] as const) {
      tracker.setMode(mode);
      expect(await read(agent)).toMatchObject({ code: 'service_unavailable' });
    }
    expect(tracker.sentBytes()).toBeLessThan(4 * MAX_ANSWER_BYTES);
    tracker.setMode('ok');
    expect(await read(agent)).toBe('read');
  }, 60_000);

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

  test('a rule that was removed stays removed when a paused change goes on', async () => {
    const path = join(home, '.gbrain', 'services.json');
    await must('add', 'tracker', '--url', service.url, '--yes');
    await must('allow', 'tracker', '--account', 'work', '--client', 'codex', '--tools', 'list_issues', '--yes');
    let removed = '';
    const paused = editRules(rules => {
      rules.grants.push({ user: 'owner', brain: 'host', client: 'claude-code', service: 'tracker', account: 'work', tools: ['list_issues'] });
      const old = new Date(Date.now() - 120_000);
      utimesSync(`${path}.lock`, old, old);
      expect(Bun.spawnSync([process.execPath, CLI, 'services', 'deny', 'tracker', '--client', 'codex'], { env: env() }).exitCode).toBe(0);
      removed = readFileSync(path, 'utf8');
    }, path).then(() => 'saved', e => e.code);
    const outcome = await paused;
    expect(JSON.parse(readFileSync(path, 'utf8')).grants).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(removed);
    expect(outcome).toBe('vault_lock_busy');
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
  test.each(['https://127.0.0.1:8443/x', 'https://localhost/x', 'https://169.254.169.254/latest'])('the owner\'s browser is not sent to %s', async address => {
    await expect(resolveServiceAddress(address, PUBLIC)).rejects.toMatchObject({ code: 'INTERNAL_HOST' });
  });
  test('a public name that points at a private address is refused before anything is sent', async () => {
    __setDnsLookupForTests((async () => [{ address: '203.0.113.9', family: 4 }, { address: '192.168.1.5', family: 4 }]) as never);
    let sent = false;
    await expect(serviceFetch(PUBLIC, () => { sent = true; })(PUBLIC)).rejects.toMatchObject({ code: 'DNS_RESOLVED_INTERNAL' });
    expect(sent).toBe(false);
  });
});
