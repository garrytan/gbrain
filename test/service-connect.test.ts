/**
 * GBrain Connect, first slice: one saved service, reached through two separate
 * clients, each limited to its own grant. Every client is a real MCP SDK client
 * talking to a real child process over stdio; the service is a made-up tracker
 * on loopback that counts the calls it receives. No brain is initialized: the
 * home folder holds only the credential vault and the grants file.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import type { ServiceGrant } from '../src/service-connect/grants.ts';
import { startTracker, TRACKER_TOKEN, type Tracker } from './fixtures/service-connect/tracker.ts';

const SERVE = [join(import.meta.dir, '..', 'src', 'cli.ts'), 'services', 'serve'];
const CREDENTIAL = 'tracker:work';

const grant = (over: Partial<ServiceGrant> = {}): ServiceGrant =>
  ({ user: 'alice-example', brain: 'brain-a', client: 'claude-code', service: 'tracker', account: 'work', tools: ['list_issues', 'get_issue'], ...over });

describe('service connect', () => {
  let home: string;
  let tracker: Tracker;
  let open: Client[];

  const vault = () => new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
  const writeGrants = (grants: ServiceGrant[], url = tracker.url) => writeFileSync(join(home, '.gbrain', 'services.json'),
    JSON.stringify({ version: 1, services: [{ name: 'tracker', url }], grants }), { mode: 0o600 });
  const saveToken = (token = TRACKER_TOKEN) => vault().put({ id: CREDENTIAL, provider: 'tracker', kind: 'bearer', client_ref: 'byo',
    secret: { token }, meta: { account: 'work', connected_at: '2026-12-22T00:00:00.000Z', service_login: { service_url: tracker.url } } });

  async function connect(client: string, over: { user?: string; brain?: string } = {}) {
    const transport = new StdioClientTransport({ command: process.execPath,
      args: [...SERVE, '--user', over.user ?? 'alice-example', '--brain', over.brain ?? 'brain-a', '--client', client],
      env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home }, stderr: 'pipe' });
    let stderr = '';
    transport.stderr?.on('data', d => { stderr += d; });
    const c = new Client({ name: client, version: '0.0.0' });
    await c.connect(transport);
    open.push(c);
    return { client: c, stderr: () => stderr };
  }
  const names = async (c: Client) => (await c.listTools()).tools.map(t => t.name).sort();
  const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
    const r = await c.callTool({ name, arguments: args });
    const text = (r.content as Array<{ text: string }>)[0].text;
    return { isError: r.isError === true, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'service-connect-'));
    mkdirSync(join(home, '.gbrain'), { mode: 0o700 });
    writeFileSync(join(home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: ['brain-a', 'brain-b'].map(id => (
      { id, path: join(home, id), engine: 'pglite', database_path: join(home, id, 'brain.pglite') })) }), { mode: 0o600 });
    tracker = startTracker();
    open = [];
    await saveToken();
  });
  afterEach(async () => {
    await Promise.allSettled(open.map(c => c.close()));
    await tracker.stop();
    rmSync(home, { recursive: true, force: true });
  });

  test('two clients read through one saved credential, and neither ever sees it', async () => {
    writeGrants([grant(), grant({ client: 'codex', tools: ['list_issues'] })]);
    const claude = await connect('claude-code');
    const codex = await connect('codex');
    const listed = JSON.stringify([await claude.client.listTools(), await codex.client.listTools()]);
    const a = await call(claude.client, 'tracker__list_issues', { state: 'open' });
    const b = await call(codex.client, 'tracker__list_issues', { state: 'open' });
    expect(a.body.map((i: { id: string }) => i.id)).toEqual(['DEMO-1', 'DEMO-2']);
    expect(b.text).toBe(a.text);
    expect(tracker.calls).toHaveLength(2);
    expect(new Set(tracker.authorizations)).toEqual(new Set([`Bearer ${TRACKER_TOKEN}`]));
    expect(listed + a.text + b.text + claude.stderr() + codex.stderr()).not.toContain(TRACKER_TOKEN);
  });

  test('switching client never widens the grant', async () => {
    writeGrants([grant(), grant({ client: 'codex', tools: ['list_issues'] })]);
    const claude = await connect('claude-code');
    const codex = await connect('codex');
    expect(await names(claude.client)).toEqual(['tracker__get_issue', 'tracker__list_issues']);
    expect(await names(codex.client)).toEqual(['tracker__list_issues']);
    const refused = await call(codex.client, 'tracker__get_issue', { id: 'DEMO-1' });
    expect(refused.isError).toBe(true);
    expect(refused.body.code).toBe('service_not_granted');
    expect(tracker.calls).toHaveLength(0);
  });

  test.each([
    ['client', 'openclaw', {}],
    ['user', 'claude-code', { user: 'bob-example' }],
    ['brain', 'claude-code', { brain: 'brain-b' }],
  ] as const)('a different %s gets nothing, and the service is never contacted', async (_what, client, over) => {
    writeGrants([grant()]);
    const other = await connect(client, over);
    expect(await names(other.client)).toEqual([]);
    expect((await call(other.client, 'tracker__list_issues')).body.code).toBe('service_not_granted');
    expect(tracker.authorizations).toHaveLength(0);
  });

  test('a grant for an account with no saved credential does not borrow another account', async () => {
    writeGrants([grant({ account: 'personal' })]);
    const { client } = await connect('claude-code');
    expect((await call(client, 'tracker__list_issues')).body.code).toBe('service_not_connected');
    expect(tracker.authorizations).toHaveLength(0);
  });

  test('a write tool is refused even when a grant names it', async () => {
    writeGrants([grant({ tools: ['list_issues', 'create_issue'] })]);
    const { client } = await connect('claude-code');
    expect(await names(client)).toEqual(['tracker__list_issues']);
    expect((await call(client, 'tracker__create_issue', { title: 'x' })).body.code).toBe('service_tool_not_read_only');
    expect(tracker.calls).toHaveLength(0);
  });

  test('a call whose answer is lost is sent once and reported as unknown', async () => {
    writeGrants([grant()]);
    const { client } = await connect('claude-code');
    await names(client);
    tracker.setMode('drop_after_call');
    const lost = await call(client, 'tracker__list_issues');
    expect(lost.isError).toBe(true);
    expect(lost.body.code).toBe('service_result_unknown');
    expect(tracker.calls).toHaveLength(1);
  });

  test('revoking the grant or the credential stops a client that is already running', async () => {
    writeGrants([grant()]);
    const { client } = await connect('claude-code');
    expect((await call(client, 'tracker__list_issues')).isError).toBe(false);
    await vault().delete(CREDENTIAL);
    expect((await call(client, 'tracker__list_issues')).body.code).toBe('service_not_connected');
    await saveToken();
    writeGrants([]);
    expect((await call(client, 'tracker__list_issues')).body.code).toBe('service_not_granted');
    expect(tracker.calls).toHaveLength(1);
  });

  test('the credential never follows a redirect to another address', async () => {
    const elsewhere = startTracker();
    try {
      writeGrants([grant()]);
      tracker.setMode('redirect');
      tracker.setRedirect(elsewhere.url);
      const { client } = await connect('claude-code');
      expect((await call(client, 'tracker__list_issues')).isError).toBe(true);
      expect(elsewhere.authorizations).toHaveLength(0);
    } finally { await elsewhere.stop(); }
  });

  test.each([['plain', TRACKER_TOKEN], ['with characters JSON escapes', 'made"up\\token-0002']])('a key %s is removed from everything a service answers', async (_what, token) => {
    await tracker.stop();
    tracker = startTracker({ token });
    await saveToken(token);
    writeGrants([grant()]);
    const { client, stderr } = await connect('claude-code');
    await names(client);
    let escaped = token;
    const forms = [token];
    for (let i = 0; i < 3; i++) forms.push(escaped = JSON.stringify(escaped).slice(1, -1));
    for (const mode of ['echo_authorization', 'echo_in_error'] as const) {
      tracker.setMode(mode);
      const r = await client.callTool({ name: 'tracker__list_issues', arguments: {} });
      expect(r.isError).toBe(true);
      const seen = JSON.stringify(r) + stderr();
      expect(seen).toContain('[REDACTED]');
      for (const form of forms) expect(seen).not.toContain(form);
    }
  });

  test.each([['in front', ` ${TRACKER_TOKEN}`], ['behind', `${TRACKER_TOKEN} `], ['as a tab', `${TRACKER_TOKEN}\t`]])('a key saved with a space %s is removed from what a service answers', async (_where, saved) => {
    writeGrants([grant()]);
    await saveToken(saved);
    const { client, stderr } = await connect('claude-code');
    for (const mode of ['echo_authorization', 'echo_in_error'] as const) {
      tracker.setMode(mode);
      const seen = JSON.stringify(await client.callTool({ name: 'tracker__list_issues', arguments: {} })) + stderr();
      expect(seen).toContain('[REDACTED]');
      expect(seen).not.toContain(TRACKER_TOKEN);
    }
  });

  test('a key is removed from an answer in every way a URL or JSON text can spell it', async () => {
    const token = 'made+up/tok=en!0003 (a*b)';
    await tracker.stop();
    tracker = startTracker({ token });
    await saveToken(token);
    writeGrants([grant()]);
    tracker.setMode('echo_in_url');
    const { client } = await connect('claude-code');
    const r = await client.callTool({ name: 'tracker__list_issues', arguments: {} });
    expect((r.content as Array<{ text: string }>).map(c => c.text)).toEqual([
      '<key=[REDACTED]>', '<[REDACTED]>', '<key%3D[REDACTED]>', '<{"url":"/?key=[REDACTED]"}>', '<[REDACTED]>', '<[REDACTED]>']);
  });

  test.each(['call', 'list'] as const)('a %s cancelled while the service is still greeting sends nothing more', async what => {
    writeGrants([grant()]);
    const { client } = await connect('claude-code');
    tracker.setMode('late_hello');
    const cancel = new AbortController();
    const waiting = (what === 'call' ? client.callTool({ name: 'tracker__list_issues', arguments: {} }, undefined, { signal: cancel.signal })
      : client.listTools(undefined, { signal: cancel.signal })).catch(() => 'cancelled');
    while (tracker.methods.length === 0) await Bun.sleep(10);
    cancel.abort();
    expect(await waiting).toBe('cancelled');
    await vault().delete(CREDENTIAL);
    writeGrants([]);
    expect((await call(client, 'tracker__list_issues')).body.code).toBe('service_not_granted');
    tracker.sayHello();
    await Bun.sleep(500);
    expect(tracker.methods).toEqual(['POST']);
  });

  test('the service hears from us only during a call, so a revoked key is never sent again', async () => {
    writeGrants([grant()]);
    const { client } = await connect('claude-code');
    await Promise.all([call(client, 'tracker__list_issues'), call(client, 'tracker__list_issues')]);
    expect(new Set(tracker.methods)).toEqual(new Set(['POST']));
    const opened = tracker.methods.length;
    await vault().delete(CREDENTIAL);
    await call(client, 'tracker__list_issues');
    await names(client);
    expect(tracker.methods).toHaveLength(opened);
  });

  test.each([['', false], [' while its session is still ending', true]])('a ping on the stream of a cancelled call is not answered with the key%s', async (_when, stalledSession) => {
    await tracker.stop();
    tracker = startTracker({ stalledSession });
    await saveToken();
    writeGrants([grant()]);
    const { client } = await connect('claude-code');
    await names(client);
    tracker.setMode('hang_with_stream');
    const cancel = new AbortController();
    const hanging = client.callTool({ name: 'tracker__list_issues', arguments: {} }, undefined, { signal: cancel.signal }).catch(() => 'cancelled');
    while (tracker.calls.length === 0) await Bun.sleep(10);
    cancel.abort();
    expect(await hanging).toBe('cancelled');
    await vault().delete(CREDENTIAL);
    writeGrants([]);
    expect((await call(client, 'tracker__list_issues')).body.code).toBe('service_not_granted');
    await Bun.sleep(300);
    const before = tracker.methods.length;
    tracker.ping();
    await Bun.sleep(300);
    expect(tracker.methods).toHaveLength(before);
  });

  test.each(['Work', ' work', 'work ', 'my work', 'a:b'])('the account name %p is refused instead of guessed', async account => {
    writeGrants([grant({ account })]);
    const { client } = await connect('claude-code');
    expect((await call(client, 'tracker__list_issues')).body.code).toBe('service_grants_invalid');
    expect(tracker.authorizations).toHaveLength(0);
  });

  test('two grants for one service make the file invalid for every client', async () => {
    writeGrants([grant(), grant({ client: 'codex' }), grant({ client: 'codex', account: 'personal' })]);
    const { client } = await connect('claude-code');
    expect(await names(client)).toEqual([]);
    expect((await call(client, 'tracker__list_issues')).body.code).toBe('service_grants_invalid');
  });

  function start(env: Record<string, string> = {}) {
    const child = Bun.spawn([process.execPath, ...SERVE, '--user', 'alice-example', '--brain', 'brain-a', '--client', 'claude-code'],
      { env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, ...env }, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    const send = (message: object) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); };
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'one-shot', version: '0.0.0' } } });
    send({ method: 'notifications/initialized' });
    return { child, send };
  }

  test('a tool list still arrives when the client closes its input before the service answers', async () => {
    writeGrants([grant()]);
    tracker.setMode('slow_list');
    const { child, send } = start();
    send({ id: 2, method: 'tools/list' });
    await child.stdin.end();
    const answers = (await new Response(child.stdout).text()).trim().split('\n').map(line => JSON.parse(line));
    expect(answers.find(a => a.id === 2)?.result.tools.map((t: { name: string }) => t.name)).toEqual(['tracker__list_issues', 'tracker__get_issue']);
    expect(await child.exited).toBe(0);
  });

  test.each(['hang', 'silent_after_hello'] as const)('a service that goes silent (%s) does not hold up another one, and the list says which it is', async mode => {
    const healthy = startTracker();
    try {
      await vault().put({ id: 'other:work', provider: 'other', kind: 'bearer', client_ref: 'byo', secret: { token: TRACKER_TOKEN }, meta: { account: 'work', connected_at: '2026-12-22T00:00:00.000Z', service_login: { service_url: healthy.url } } });
      writeFileSync(join(home, '.gbrain', 'services.json'), JSON.stringify({ version: 1, services: [{ name: 'tracker', url: tracker.url }, { name: 'other', url: healthy.url }],
        grants: [grant(), grant({ service: 'other', tools: ['list_issues'] })] }), { mode: 0o600 });
      tracker.setMode(mode);
      const { client } = await connect('claude-code');
      const started = Date.now();
      const listing = client.listTools();
      expect((await call(client, 'other__list_issues')).isError).toBe(false);
      const { tools } = await listing;
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(tools.map(t => t.name).sort()).toEqual(['other__list_issues', 'tracker__unavailable']);
      expect(tools.find(t => t.name === 'tracker__unavailable')!.description).toContain('tracker did not answer');
      expect((await call(client, 'tracker__unavailable')).body.code).toBe('service_unavailable');
      tracker.setMode('ok');
      expect(await names(client)).toEqual(['other__list_issues', 'tracker__get_issue', 'tracker__list_issues']);
    } finally { await healthy.stop(); }
  }, 90_000);

  test('with MCP_STDIO=1 it keeps running after its input ends, until it is told to stop', async () => {
    writeGrants([grant()]);
    const { child } = start({ MCP_STDIO: '1' });
    try {
      await child.stdout.getReader().read();
      await child.stdin.end();
      expect(await Promise.race([child.exited, Bun.sleep(1_000).then(() => 'running')])).toBe('running');
      child.kill('SIGTERM');
      expect(await child.exited).toBe(0);
    } finally { child.kill('SIGKILL'); }
  });

  test.each([
    ['without a client', ['--brain', 'brain-a'], 'needs --client'],
    ['without a brain when there are several', ['--client', 'codex'], 'more than one brain'],
    ['for a brain that is not registered', ['--client', 'codex', '--brain', 'brain-c'], 'no brain named brain-c'],
  ])('it refuses to start %s', async (_what, args, message) => {
    const child = Bun.spawn([process.execPath, ...SERVE, ...args], { env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'brain-a' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    expect(await new Response(child.stderr).text()).toContain(message);
    expect(await child.exited).not.toBe(0);
  });

  test('it runs with no brain and creates none', async () => {
    writeGrants([grant()]);
    const files = () => readdirSync(join(home, '.gbrain')).sort();
    const before = files();
    const { client } = await connect('claude-code');
    expect((await call(client, 'tracker__list_issues')).isError).toBe(false);
    expect(files()).toEqual(before);
    expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(false);
  });
});
