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
import { startTracker, TRACKER_TOKEN, type Tracker } from './fixtures/service-connect/tracker.ts';

const MAIN = join(import.meta.dir, '..', 'src', 'service-connect', 'main.ts');
const CREDENTIAL = 'tracker:work';

type Grant = { user: string; brain: string; client: string; service: string; account: string; tools: string[] };
const grant = (over: Partial<Grant> = {}): Grant =>
  ({ user: 'alice-example', brain: 'brain-a', client: 'claude-code', service: 'tracker', account: 'work', tools: ['list_issues', 'get_issue'], ...over });

describe('service connect', () => {
  let home: string;
  let tracker: Tracker;
  let open: Client[];

  const vault = () => new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
  const writeGrants = (grants: Grant[], url = tracker.url) => writeFileSync(join(home, '.gbrain', 'services.json'),
    JSON.stringify({ version: 1, services: [{ name: 'tracker', url }], grants }), { mode: 0o600 });
  const saveToken = (token = TRACKER_TOKEN) => vault().put({ id: CREDENTIAL, provider: 'tracker', kind: 'bearer', client_ref: 'byo',
    secret: { token }, meta: { account: 'work', connected_at: '2026-12-22T00:00:00.000Z' } });

  async function connect(client: string, over: { user?: string; brain?: string } = {}) {
    const transport = new StdioClientTransport({ command: process.execPath,
      args: [MAIN, '--user', over.user ?? 'alice-example', '--brain', over.brain ?? 'brain-a', '--client', client],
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

  test('a service that echoes the credential back is redacted', async () => {
    writeGrants([grant()]);
    const { client } = await connect('claude-code');
    await names(client);
    tracker.setMode('echo_authorization');
    const r = await client.callTool({ name: 'tracker__list_issues', arguments: {} });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain('as an object key');
    expect(JSON.stringify(r)).not.toContain(TRACKER_TOKEN);
  });

  test('it runs with no brain and creates none', async () => {
    writeGrants([grant()]);
    const { client } = await connect('claude-code');
    expect((await call(client, 'tracker__list_issues')).isError).toBe(false);
    expect(readdirSync(join(home, '.gbrain')).filter(f => !f.endsWith('.lock')).sort()).toEqual(['credentials.json', 'services.json']);
    expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(false);
  });
});
