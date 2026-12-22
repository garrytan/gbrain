/**
 * GBrain Connect changes: a change reaches the service at most once, also when
 * its answer is lost, the helper crashes, or another agent tries again. Real
 * CLI, real agents over stdio, and a made-up tracker that counts what arrives.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { startTracker, TRACKER_TOKEN, type Tracker } from './fixtures/service-connect/tracker.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');

describe('service connect writes', () => {
  let home: string;
  let tracker: Tracker;
  let other: Tracker;
  let open: Client[];
  const env = () => ({ PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home });
  const record = () => join(home, '.gbrain', 'service-writes.json');
  const notes = () => JSON.parse(readFileSync(record(), 'utf8')).writes as Array<Record<string, unknown>>;

  async function run(...args: string[]) {
    const child = Bun.spawn([process.execPath, CLI, 'services', ...args], { env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code };
  }
  const must = async (...args: string[]) => { const r = await run(...args); expect(r.err + r.out + r.code).toEndWith('0'); return r; };
  async function connect(client = 'claude-code') {
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'services', 'serve', '--client', client], env: env(), stderr: 'ignore' });
    const c = new Client({ name: client, version: '0.0.0' });
    await c.connect(transport);
    open.push(c);
    return { c, pid: transport.pid! };
  }
  let said: string;
  async function call(c: Client, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const r = await c.callTool({ name, arguments: args }, undefined, { signal });
    said = (r.content as Array<{ text: string }>)[0].text;
    const body = JSON.parse(said);
    return r.isError ? body.code as string : body as Record<string, unknown>;
  }
  const create = (c: Client, title: string, signal?: AbortSignal) => call(c, 'tracker__create_issue', { title }, signal);
  const arrived = async (n: number) => { while (tracker.calls.length < n) await Bun.sleep(10); };

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'service-writes-'));
    mkdirSync(join(home, '.gbrain'), { mode: 0o700 });
    tracker = startTracker();
    other = startTracker();
    open = [];
    const vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
    for (const provider of ['tracker', 'other']) {
      await vault.put({ id: `${provider}:work`, provider, kind: 'bearer', client_ref: 'byo', secret: { token: TRACKER_TOKEN }, meta: { account: 'work', connected_at: '2026-12-22T00:00:00.000Z', service_login: { service_url: (provider === 'tracker' ? tracker : other).url } } });
    }
    const rule = { user: 'owner', brain: 'host', account: 'work' };
    writeFileSync(join(home, '.gbrain', 'services.json'), JSON.stringify({ version: 1,
      services: [{ name: 'tracker', url: tracker.url }, { name: 'other', url: other.url }],
      grants: ['claude-code', 'codex'].flatMap(client => [
        { ...rule, client, service: 'tracker', tools: ['list_issues'], writes: ['create_issue', 'close_issue'] },
        { ...rule, client, service: 'other', tools: ['list_issues'] },
      ]) }), { mode: 0o600 });
  });
  afterEach(async () => {
    await Promise.allSettled(open.map(c => c.close()));
    await Promise.all([tracker.stop(), other.stop()]);
    rmSync(home, { recursive: true, force: true });
  });

  test('a change the owner named goes through once, and leaves no note behind', async () => {
    const { c } = await connect();
    expect(await create(c, 'First')).toEqual({ id: 'DEMO-4', title: 'First' });
    expect(await create(c, 'First')).toEqual({ id: 'DEMO-4', title: 'First' });
    await Promise.all([create(c, 'Second'), create(c, 'Third')]);
    expect(tracker.calls.map(x => (x.args as { title: string }).title).sort()).toEqual(['First', 'First', 'Second', 'Third']);
    expect(await call(c, 'other__create_issue', { title: 'x' })).toBe('service_not_granted');
    expect(other.calls).toHaveLength(0);
    while (notes().length) await Bun.sleep(10);
  });

  test('the agent sees that the tool changes data, whatever the service says', async () => {
    const { c } = await connect();
    const tools = (await c.listTools()).tools;
    const hints = Object.fromEntries(tools.map(t => [t.name, t.annotations?.readOnlyHint]));
    expect(hints).toEqual({ tracker__list_issues: true, tracker__create_issue: false, tracker__close_issue: false, other__list_issues: true });
    expect(tools.find(t => t.name === 'tracker__close_issue')!.annotations!.idempotentHint).toBe(false);
  });

  test('after a lost answer nobody can repeat the change, also in other words, until the owner has checked', async () => {
    tracker.setMode('drop_after_call');
    const claude = await connect('claude-code');
    expect(await create(claude.c, 'Private title')).toBe('service_result_unknown');
    expect(said).toContain('Tell the owner what create_issue was going to change, and ask them to look for it in tracker as work.');
    tracker.setMode('ok');
    expect(await create(claude.c, 'Private title')).toBe('service_write_unconfirmed');
    expect(said).toMatch(/open tracker as work, look for what create_issue changed around 20/);
    const codex = await connect('codex');
    expect(await create(codex.c, 'Private title')).toBe('service_write_unconfirmed');
    expect(await create(codex.c, 'The same thing in other words')).toBe('service_write_unconfirmed');
    expect(tracker.calls).toHaveLength(1);
    expect(await call(codex.c, 'tracker__list_issues', {})).toBeArray();

    expect(readFileSync(record(), 'utf8')).not.toContain('Private');
    expect(statSync(record()).mode & 0o777).toBe(0o600);
    const { writes } = JSON.parse((await must('writes', '--json')).out);
    expect(writes).toEqual([{ id: expect.any(String), service: 'tracker', account: 'work', tool: 'create_issue', user: 'owner', brain: 'host', client: 'claude-code', at: expect.any(String) }]);
    const asked = await run('clear-write', writes[0].id);
    expect(asked.code).toBe(3);
    expect(await create(codex.c, 'Private title')).toBe('service_write_unconfirmed');
    await must('clear-write', writes[0].id, '--yes');
    expect(await create(codex.c, 'Private title')).toEqual({ id: 'DEMO-4', title: 'Private title' });
    expect(tracker.calls.filter(x => x.tool === 'create_issue')).toHaveLength(2);
  });

  test('a helper that is killed while it waits leaves the change unconfirmed', async () => {
    tracker.setMode('hang_with_stream');
    const claude = await connect('claude-code');
    const lost = create(claude.c, 'Once').catch(() => 'gone');
    await arrived(1);
    const codex = await connect('codex');
    expect(await create(codex.c, 'Once')).toBe('service_write_in_progress');
    process.kill(claude.pid, 'SIGKILL');
    expect(await lost).toBe('gone');
    tracker.setMode('ok');
    expect(await create(codex.c, 'Once, reworded')).toBe('service_write_unconfirmed');
    expect(tracker.calls).toHaveLength(1);
  });

  test('a change the agent gave up on is unconfirmed too', async () => {
    tracker.setMode('hang_with_stream');
    const { c } = await connect();
    const stop = new AbortController();
    const lost = create(c, 'Once', stop.signal).catch(() => 'gone');
    await arrived(1);
    stop.abort();
    expect(await lost).toBe('gone');
    while (!notes()[0]?.lost) await Bun.sleep(10);
    tracker.setMode('ok');
    expect(await create(c, 'Once')).toBe('service_write_unconfirmed');
    expect(tracker.calls).toHaveLength(1);
  });

  test('a refusal frees the tool, a failure halfway does not', async () => {
    const { c } = await connect();
    tracker.setMode('refuse_call');
    expect(await create(c, 'Too long')).toBe('service_refused');
    tracker.setMode('ok');
    expect(await create(c, 'Shorter')).toEqual({ id: 'DEMO-4', title: 'Shorter' });
    tracker.setMode('fail_after_call');
    expect(await create(c, 'Halfway')).toBe('service_result_unknown');
    tracker.setMode('ok');
    expect(await create(c, 'Halfway')).toBe('service_write_unconfirmed');
    expect(tracker.calls).toHaveLength(3);
  });

  test('an answer that breaks the tool\'s own schema is passed on, not called a refusal', async () => {
    const { c } = await connect();
    expect(await call(c, 'tracker__close_issue', { id: 'DEMO-1' })).toEqual({ id: 'DEMO-4' });
    expect(tracker.calls).toHaveLength(1);
  });

  test('a record that can\'t be read stops changes and nothing else', async () => {
    writeFileSync(record(), '{"version":1,"writes":[', { mode: 0o600 });
    const { c } = await connect();
    expect(await create(c, 'x')).toBe('service_write_record_invalid');
    expect(tracker.calls).toHaveLength(0);
    expect(await call(c, 'tracker__list_issues', {})).toBeArray();
    expect(readFileSync(record(), 'utf8')).toBe('{"version":1,"writes":[');
  });

  test('taking a change away works on a running agent, and a rule can\'t name a tool twice', async () => {
    const { c } = await connect();
    expect((await run('allow', 'tracker', '--account', 'work', '--client', 'claude-code', '--tools', 'list_issues', '--writes', 'list_issues', '--yes')).code).not.toBe(0);
    await must('allow', 'tracker', '--account', 'work', '--client', 'claude-code', '--tools', 'list_issues,create_issue', '--yes');
    expect(await create(c, 'x')).toBe('service_tool_not_read_only');
    expect(tracker.calls).toHaveLength(0);
    const asked = await run('allow', 'tracker', '--account', 'work', '--client', 'codex', '--writes', 'create_issue');
    expect(asked.code).toBe(3);
    expect(asked.err + asked.out).toContain('CHANGE DATA with create_issue');
  });

  test('a service that comes back works again in the same agent, and a lost change stays lost', async () => {
    const { c } = await connect();
    tracker.setMode('drop_after_call');
    expect(await create(c, 'Once')).toBe('service_result_unknown');
    tracker.setMode('hang');
    const names = async () => (await c.listTools()).tools.map(t => t.name).sort();
    expect(await names()).toEqual(['other__list_issues', 'tracker__unavailable']);
    expect(await call(c, 'tracker__unavailable', {})).toBe('service_unavailable');
    expect(await call(c, 'other__list_issues', {})).toBeArray();

    tracker.setMode('ok');
    const changed = new Promise<void>(resolve => c.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
    const back = await c.callTool({ name: 'tracker__unavailable', arguments: {} });
    expect((back.content as Array<{ text: string }>)[0].text).toContain('tracker answers again');
    await changed;
    expect(await names()).toEqual(['other__list_issues', 'tracker__close_issue', 'tracker__create_issue', 'tracker__list_issues']);
    expect(await call(c, 'tracker__list_issues', {})).toBeArray();
    expect(await create(c, 'Once')).toBe('service_write_unconfirmed');
    expect(tracker.calls.filter(x => x.tool === 'create_issue')).toHaveLength(1);
  }, 40_000);
});
