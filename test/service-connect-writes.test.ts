/**
 * GBrain Connect changes: a change reaches the service at most once, also when
 * its answer is lost, the helper crashes, or another agent tries again. Real
 * CLI, real agents over stdio, and a made-up tracker that counts what arrives.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { connect as dial, createServer, type AddressInfo, type Socket } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { agentPipe } from '../src/service-connect/main.ts';
import { startTracker, TRACKER_TOKEN, type Tracker } from './fixtures/service-connect/tracker.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');

describe('service connect writes', () => {
  let home: string;
  let tracker: Tracker;
  let other: Tracker;
  let open: Client[];
  const env = () => ({ PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home });
  const folder = () => join(home, '.gbrain', 'service-writes');
  const files = () => existsSync(folder()) ? readdirSync(folder()).filter(f => f.endsWith('.json')).map(f => join(folder(), f)) : [];
  const notes = () => files().map(f => JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>);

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
  /** An agent that speaks the protocol by hand, for what no careful client does. */
  function raw(more: Record<string, string> = {}) {
    const child = spawn(process.execPath, [CLI, 'services', 'serve', '--client', 'claude-code'], { env: { ...env(), ...more }, stdio: ['pipe', 'pipe', 'ignore'] });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    send({ id: 'hello', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } });
    send({ method: 'notifications/initialized' });
    return { child, exited, send, create: (id: number, title: string) => send({ id, method: 'tools/call', params: { name: 'tracker__create_issue', arguments: { title } } }) };
  }
  const arrived = async (n: number) => { while (tracker.calls.length < n) await Bun.sleep(10); };

  /** The rules and keys, written directly, so a test can also take them away faster than the CLI starts. */
  async function setUp(trackerUrl = tracker.url) {
    const vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
    for (const provider of ['tracker', 'other']) {
      await vault.put({ id: `${provider}:work`, provider, kind: 'bearer', client_ref: 'byo', secret: { token: TRACKER_TOKEN }, meta: { account: 'work', connected_at: '2026-12-22T00:00:00.000Z', service_login: { service_url: provider === 'tracker' ? trackerUrl : other.url } } });
    }
    const rule = { user: 'owner', brain: 'host', account: 'work' };
    writeFileSync(join(home, '.gbrain', 'services.json'), JSON.stringify({ version: 1,
      services: [{ name: 'tracker', url: trackerUrl }, { name: 'other', url: other.url }],
      grants: ['claude-code', 'codex'].flatMap(client => [
        { ...rule, client, service: 'tracker', tools: ['list_issues'], writes: ['create_issue', 'close_issue'] },
        { ...rule, client, service: 'other', tools: ['list_issues'] },
      ]) }), { mode: 0o600 });
  }

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'service-writes-'));
    mkdirSync(join(home, '.gbrain'), { mode: 0o700 });
    tracker = startTracker();
    other = startTracker();
    open = [];
    await setUp();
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
    tracker.setMode('slow_call');
    expect((await Promise.all([create(c, 'Second'), create(c, 'Third')])).filter(r => r === 'service_write_in_progress')).toHaveLength(1);
    expect(tracker.calls).toHaveLength(3);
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

    expect(readFileSync(files()[0]!, 'utf8')).not.toContain('Private');
    expect(statSync(files()[0]!).mode & 0o777).toBe(0o600);
    const { writes } = JSON.parse((await must('writes', '--json')).out);
    expect(writes).toEqual([{ id: expect.any(String), service: 'tracker', account: 'work', tool: 'create_issue', user: 'owner', brain: 'host', client: 'claude-code', at: expect.any(String) }]);
    const asked = await run('clear-write', writes[0].id);
    expect(asked.code).toBe(3);
    expect(await create(codex.c, 'Private title')).toBe('service_write_unconfirmed');
    await must('clear-write', writes[0].id, '--yes');
    expect(await create(codex.c, 'Private title')).toEqual({ id: 'DEMO-4', title: 'Private title' });
    expect(tracker.calls.filter(x => x.tool === 'create_issue')).toHaveLength(2);
  });

  test.each([
    ['ends', (socket: Socket) => socket.end()],
    ['is reset', (socket: Socket) => socket.resetAndDestroy()],
  ])('a change happens once when the connection %s after it was sent and before any answer', async (_what, cut) => {
    let cuts = 0;
    const line = createServer(agent => {
      const service = dial(Number(new URL(tracker.url).port), '127.0.0.1');
      let sent = '';
      let holding = false;
      agent.on('data', bytes => {
        sent = (sent + bytes.toString('latin1')).slice(-20_000);
        if (sent.includes('"tools/call"') && !holding) {
          holding = true;
          const before = tracker.calls.length;
          void (async () => { while (tracker.calls.length === before) await Bun.sleep(5); cuts++; cut(agent); service.destroy(); })();
        }
        service.write(bytes);
      });
      service.on('data', bytes => { if (!holding) agent.write(bytes); });
      agent.on('error', () => service.destroy());
      service.on('error', () => agent.destroy());
      agent.on('close', () => service.destroy());
      service.on('close', () => { if (!holding) agent.end(); });
    });
    await new Promise<void>(resolve => line.listen(0, '127.0.0.1', resolve));
    try {
      await setUp(`http://127.0.0.1:${(line.address() as AddressInfo).port}/mcp`);
      const claude = await connect('claude-code');
      expect(await create(claude.c, 'Once')).toBe('service_result_unknown');
      await Bun.sleep(1_000);
      expect(tracker.calls.filter(x => x.tool === 'create_issue')).toHaveLength(1);
      expect(cuts).toBe(1);
      const codex = await connect('codex');
      expect(await create(claude.c, 'Once')).toBe('service_write_unconfirmed');
      expect(await create(codex.c, 'Once, reworded')).toBe('service_write_unconfirmed');
      expect(tracker.calls.filter(x => x.tool === 'create_issue')).toHaveLength(1);
    } finally { line.close(); }
  });

  test('a helper that is killed while it waits leaves the change unconfirmed', async () => {
    tracker.setMode('hang_with_stream');
    const claude = await connect('claude-code');
    const lost = create(claude.c, 'Once').catch(() => 'gone');
    await arrived(1);
    const codex = await connect('codex');
    expect(await create(codex.c, 'Once')).toBe('service_write_in_progress');
    expect(await create(codex.c, 'Once, reworded')).toBe('service_write_in_progress');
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

  test('a note that can\'t be read or can\'t be saved stops the change and nothing else', async () => {
    const { c } = await connect();
    tracker.setMode('drop_after_call');
    expect(await create(c, 'Once')).toBe('service_result_unknown');
    tracker.setMode('ok');
    writeFileSync(files()[0]!, '{"id":"');
    expect(await create(c, 'Again')).toBe('service_write_in_progress');
    for (const minutes of [60, -1]) {
      const time = new Date(Date.now() + minutes * 60_000);
      utimesSync(files()[0]!, time, time);
      expect(await create(c, 'Again')).toBe('service_write_unconfirmed');
    }
    expect(await call(c, 'tracker__close_issue', { id: 'DEMO-1' })).toEqual({ id: 'DEMO-4' });
    const [{ id }] = JSON.parse((await must('writes', '--json')).out).writes;
    await must('clear-write', id, '--yes');
    expect(await create(c, 'Again')).toEqual({ id: 'DEMO-4', title: 'Again' });

    const sent = tracker.calls.length;
    while (files().length) await Bun.sleep(10);
    rmSync(folder(), { recursive: true });
    writeFileSync(folder(), '');
    expect(await create(c, 'x')).toBe('service_write_not_recorded');
    expect(tracker.calls).toHaveLength(sent);
    expect(await call(c, 'tracker__list_issues', {})).toBeArray();
  });

  test('a note keeps blocking when it can\'t be marked as lost, after a clock jump, and when its process number is used again', async () => {
    tracker.setMode('hang_with_stream');
    const { c } = await connect();
    const stop = new AbortController();
    const lost = create(c, 'Once', stop.signal).catch(() => 'gone');
    await arrived(1);
    chmodSync(folder(), 0o500);
    stop.abort();
    await lost;
    tracker.setMode('ok');
    try { expect(await create(c, 'Once, reworded')).toBe('service_write_in_progress'); } finally { chmodSync(folder(), 0o700); }
    const change = (over: object) => writeFileSync(files()[0]!, JSON.stringify({ ...notes()[0], ...over }));
    change({ pid: process.pid, at: new Date(Date.now() + 3_600_000).toISOString() });
    expect(await create(c, 'Once, reworded')).toBe('service_write_unconfirmed');
    expect(JSON.parse((await must('writes', '--json')).out).writes).toHaveLength(1);
    change({ pid: process.pid, at: new Date().toISOString() });
    expect(await create(c, 'Once, reworded')).toBe('service_write_in_progress');
    expect(tracker.calls).toHaveLength(1);
  });

  test.each([
    ['closes its side', {}, 'stdin'],
    ['closes its side, with MCP_STDIO=1', { MCP_STDIO: '1' }, 'stdin'],
    ['stops reading', {}, 'stdout'],
    ['stops reading, with MCP_STDIO=1', { MCP_STDIO: '1' }, 'stdout'],
  ] as const)('an answer to an agent that %s leaves the change unconfirmed', async (_what, more, side) => {
    tracker.setMode('late_answer');
    const agent = raw(more);
    agent.create(1, 'Once');
    await arrived(1);
    agent.child[side].destroy();
    await Bun.sleep(1_500);
    expect(notes()).toMatchObject([{ tool: 'create_issue' }]);
    agent.child.kill();
    await agent.exited;
    const next = await connect();
    expect(await create(next.c, 'Once')).toBe('service_write_unconfirmed');
    expect(tracker.calls).toHaveLength(1);
  });

  test('an answer that waits behind another one is delivered only when its own bytes are out', async () => {
    let out = '';
    const { stdout, flushed } = agentPipe((bytes, done) => { setTimeout(() => {
      const part = Buffer.from(bytes.subarray(0, 4)).toString();
      if (part === 'chan') return done(Object.assign(new Error('nobody reads'), { code: 'EPIPE' }), 0);
      out += part;
      done(null, part.length);
    }, 5); });
    stdout.write('read 1;');
    expect(await flushed()).toBe(true);
    stdout.write('read 2;');
    stdout.write('changed');
    expect(await flushed()).toBe(false);
    expect(await flushed()).toBe(false);
    expect(out).toBe('read 1;read 2;');
  });

  test.each([
    ['request 0 is cancelled', 0, false],
    ['a second request uses the same id', 5, true],
  ])('a cancelled change is unconfirmed when %s', async (_what, id, twice) => {
    tracker.setMode('late_answer');
    const agent = raw();
    agent.create(id, 'Once');
    await arrived(1);
    if (twice) agent.send({ id, method: 'ping' });
    agent.send({ method: 'notifications/cancelled', params: { requestId: id } });
    while (!notes()[0]?.lost) await Bun.sleep(10);
    await Bun.sleep(1_000);
    agent.create(id, 'Once, reworded');
    await Bun.sleep(1_000);
    expect(notes()).toMatchObject([{ lost: true }]);
    expect(tracker.calls).toHaveLength(1);
    agent.child.kill();
    await agent.exited;
  });

  test('an answer too deep to clean of the key counts as lost', async () => {
    tracker.setMode('deep_answer');
    const { c } = await connect();
    expect(await create(c, 'Once')).toBe('service_result_unknown');
    tracker.setMode('ok');
    expect(await create(c, 'Once')).toBe('service_write_unconfirmed');
    expect(tracker.calls).toHaveLength(1);
  });

  test('a service that turns the change away with an HTTP error frees the tool, and the agent is told to look first', async () => {
    tracker.setMode('busy_call');
    const { c } = await connect();
    expect(await create(c, 'Once')).toBe('service_refused');
    expect(said).toContain('HTTP status 429');
    tracker.setMode('ok');
    expect(await create(c, 'Once')).toEqual({ id: 'DEMO-4', title: 'Once' });
  });

  test.each([
    ['the rule is removed', 'services.json', 'service_not_granted'],
    ['the owner logs out', 'credentials.json', 'service_not_connected'],
  ])('nothing is sent when %s while the service is still answering', async (_what, file, code) => {
    for (const [name, input] of [['tracker__create_issue', { title: 'Once' }], ['tracker__list_issues', {}]] as const) {
      const { c } = await connect();
      tracker.setMode('slow_list');
      const before = tracker.requests.length;
      const answer = call(c, name, input);
      while (!tracker.requests.slice(before).includes('tools/list')) await Bun.sleep(5);
      rmSync(join(home, '.gbrain', file));
      expect(await answer).toBe(code);
      expect(tracker.calls).toHaveLength(0);
      expect(files()).toHaveLength(0);
      tracker.setMode('ok');
      await setUp();
    }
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
