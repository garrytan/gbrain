/**
 * Who uses each key of `gbrain serve --http` on the rust-next engine, from where. A server as its own process, against a stand-in for the engine on its socket; the same two calls as in
 * serve-http-request-log-address.test.ts, which has the other engines.
 *
 * 1. Protects: every call says which address it came from; a caller can't choose it; only the owner's sign-in reads it; it goes when the owner says so, and is no part of the brain.
 * 2. Fails when: a key, no key or another header gets an address out; the file is open to others; old calls stay; or a log that can't be written stops a call.
 */
import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, test, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestLog } from '../src/cli/rust-next/request-log.ts';
import { runEngineMove } from '../src/commands/engine-move.ts';
import { markClosed } from '../src/core/brain-copy/closed.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { searchSettings } from '../src/core/rust-next/search-settings.ts';
import { withEnv } from './helpers/with-env.ts';

const ALICE = '203.0.113.7';
const CHARLIE = '2001:db8::c';
const OWNER = 'owner-credential-of-this-test-0123456789';
const DAYS = 'cycle.purge.mcp_request_log_retention_days';
const root = mkdtempSync(join(tmpdir(), 'rn-log-'));
const [brain, folder] = [join(root, 'b'), join(root, '.gbrain')];
const file = join(folder, 'serve', 'request-log.sqlite');
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, GBRAIN_ADMIN_BOOTSTRAP_TOKEN: _e, GBRAIN_HTTP_TRUST_PROXY: _f, ...rest } = process.env as Record<string, string>;
const env = (more: Record<string, string> = {}) => ({ ...rest, GBRAIN_HOME: root, ...more });
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
let listener: { stop(force?: boolean): void };
let stop = async () => {};

beforeAll(() => {
  mkdirSync(brain);
  mkdirSync(folder);
  listener = Bun.listen<{ text: string }>({ unix: join(brain, 'engine.sock'), socket: {
    open(socket) { socket.data = { text: '' }; },
    data(socket, part) {
      socket.data.text += part.toString();
      if (!socket.data.text.endsWith('\n')) return;
      const { op } = JSON.parse(socket.data.text);
      socket.data.text = '';
      const said = op === 'left' ? { left: { passages: 0, bytes: 0 } } : op === 'unembedded' ? { passages: [] } : { answer: { mode: 'keyword', asked: 'keyword', finished: true, degraded: [], results: [] }, took_us: { vector: 0, keyword: 1, total: 1 } };
      socket.write(`${JSON.stringify({ engine: { name: 'gbrain-engine', version: '0.1.0', commit: 'abc', protocol: 1 }, caller_known: true, ...said })}\n`);
    },
  } });
  writeFileSync(join(folder, 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: brain, rust_next_bin: '/nonexistent/gbrain-engine', http_tokens: [
    { sha256: sha256('token-alice'), member: 'alice', name: 'alice-laptop' }, { sha256: sha256('token-charlie'), member: null, name: 'charlie-laptop' }, { sha256: sha256('token-nameless'), member: null },
  ] }));
});
afterEach(async () => { await stop(); stop = async () => {}; rmSync(join(folder, 'serve'), { recursive: true, force: true }); });
afterAll(() => { listener.stop(true); rmSync(root, { recursive: true, force: true }); });

interface Serve { base: string; said: () => string; call: (token: string | null, name: string, headers?: Record<string, string>) => Promise<Response> }
async function serve(more: Record<string, string> = {}): Promise<Serve> {
  const port = 20_000 + Math.floor(Math.random() * 20_000), base = `http://127.0.0.1:${port}`;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', '--http', '--port', String(port)], { env: env(more), stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
  let said = '';
  const reading = (async () => { for await (const part of p.stderr) said += new TextDecoder().decode(part); })();
  stop = async () => { p.kill(); await p.exited; await reading; };
  for (let i = 0; !said.includes('/mcp') && i < 300; i++) await Bun.sleep(100);
  expect(said).toContain('/mcp');
  return { base, said: () => said, call: (token, name, headers = {}) => fetch(`${base}/mcp`, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name === 'tools/list' ? name : 'tools/call', params: name === 'tools/list' ? {} : { name, arguments: name === 'query' ? { query: 'kettle' } : {} } }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
  }) };
}
async function signIn({ base }: Serve) {
  const login = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: OWNER }) });
  expect(login.status).toBe(200);
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  return async (path: string) => (await fetch(base + path, { headers: { cookie } })).json() as Promise<any>;
}

describe('the request log of gbrain serve --http on the rust-next engine', () => {
  test('two keys from two addresses, for the owner only, and no address anywhere else', async () => {
    const server = await serve({ GBRAIN_ADMIN_BOOTSTRAP_TOKEN: OWNER });
    const answers: string[] = [];
    const call = async (...asked: Parameters<Serve['call']>) => { const answer = await server.call(...asked); answers.push(await answer.text()); return answer.status; };
    for (let i = 1; i <= 7; i++) expect(await call('token-alice', 'query', { 'x-forwarded-for': `9.9.9.9, ${ALICE}`, 'x-real-ip': '9.9.9.9', forwarded: 'for=9.9.9.9', 'user-agent': `agent/${i}` })).toBe(200);
    await call('token-alice', 'no_such_tool', { 'x-forwarded-for': ALICE, 'user-agent': 'agent/7' });
    await call('token-alice', 'tools/list', { 'x-forwarded-for': '100.101.102.103' });
    await call('token-charlie', 'query', { 'x-forwarded-for': CHARLIE, 'user-agent': 'charlie-app' });
    await call('token-nameless', 'query', { 'x-forwarded-for': '9.9.9.9, not-an-address' });
    await call('token-nameless', 'query');
    expect(await call('token-made-up', 'query', { 'x-forwarded-for': ALICE })).toBe(401);

    for (const path of ['/admin/api/requests', '/admin/api/requests/addresses?agent=alice-laptop']) {
      for (const headers of [{}, { authorization: 'Bearer token-alice' }, { authorization: `Bearer ${OWNER}` }, { cookie: 'gbrain_admin=made-up' }] as Record<string, string>[]) {
        const refused = await fetch(server.base + path, { headers });
        expect([path, refused.status]).toEqual([path, 401]);
        answers.push(await refused.text());
      }
    }
    expect((await fetch(`${server.base}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'token-alice' }) })).status).toBe(401);
    answers.push(server.said());
    for (const address of [ALICE, CHARLIE, '100.101.102.103']) expect(answers.join('\n')).not.toContain(address);

    const owner = await signIn(server);
    const summary = await owner('/admin/api/requests/addresses?agent=alice-laptop');
    expect(summary).toMatchObject({ agent: 'alice-laptop', retention_days: 90, pruned_before: null, total_addresses: 2, addresses: [
      { client_address: '100.101.102.103', client_address_kind: 'tailscale', calls: 1, failed_calls: 0 },
      { client_address: ALICE, client_address_kind: 'public', calls: 8, failed_calls: 1, client_apps: ['agent/7', 'agent/6', 'agent/5', 'agent/4', 'agent/3'] },
    ] });
    expect(Date.parse(summary.addresses[1].last_seen)).toBeGreaterThanOrEqual(Date.parse(summary.addresses[1].first_seen));
    expect((await owner('/admin/api/requests/addresses?agent=charlie-laptop')).addresses).toMatchObject([{ client_address: CHARLIE, calls: 1, client_apps: ['charlie-app'] }]);
    expect((await owner(`/admin/api/requests/addresses?agent=no-name-${sha256('token-nameless').slice(0, 8)}`)).addresses.map((a: any) => [a.client_address, a.client_address_kind])).toEqual([['127.0.0.1', 'this_computer'], [null, 'not_recorded']]);
    expect(await owner('/admin/api/requests/addresses?agent=nobody')).toMatchObject({ addresses: [], total_addresses: 0 });

    expect(await owner('/admin/api/requests')).toMatchObject({ total: 12, page: 1, pages: 1, retention_days: 90, pruned_before: null });
    expect((await owner('/admin/api/requests?agent=alice-laptop&status=error')).rows).toMatchObject([{ token_name: 'alice-laptop', agent_name: 'alice-laptop', operation: 'no_such_tool', status: 'error', error_message: expect.stringContaining('no_such_tool'), client_address: ALICE, client_address_kind: 'public', client_app: 'agent/7' }]);
    expect(await owner(`/admin/api/requests?agent=alice-laptop&address=${ALICE}&operation=query`)).toMatchObject({ total: 7 });
    expect(await owner('/admin/api/requests?address=not_recorded')).toMatchObject({ total: 1, rows: [{ client_address: null, client_address_kind: 'not_recorded' }] });

    for (const name of readdirSync(join(folder, 'serve'))) expect([name, statSync(join(folder, 'serve', name)).mode & 0o077]).toEqual([name, 0]);
    expect(statSync(join(folder, 'serve')).mode & 0o077).toBe(0);
    expect(readdirSync(brain)).toEqual(['engine.sock']);
  }, 60_000);

  test('a proxy that wasn\'t named isn\'t believed, and without the owner\'s credential nobody signs in', async () => {
    const server = await serve({ GBRAIN_HTTP_TRUST_PROXY: '0' });
    expect((await server.call('token-alice', 'query', { 'x-forwarded-for': ALICE })).status).toBe(200);
    for (const token of [undefined, '', OWNER]) expect((await fetch(`${server.base}/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) })).status).toBe(401);
    expect((await new RequestLog(file).page({}, 50, 0)).rows).toMatchObject([{ client_address: '127.0.0.1', client_address_kind: 'this_computer' }]);
    await stop();
    const weak = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', '--http', '--port', '39999'], { env: env({ GBRAIN_ADMIN_BOOTSTRAP_TOKEN: 'short' }), stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    expect([await new Response(weak.stderr).text(), await weak.exited === 0]).toEqual([expect.stringContaining('32 characters'), false]);
  }, 60_000);

  test('a log that can\'t be written stops no call, and the owner is told that it isn\'t there', async () => {
    mkdirSync(file, { recursive: true });
    const server = await serve({ GBRAIN_ADMIN_BOOTSTRAP_TOKEN: OWNER });
    for (let i = 0; i < 3; i++) expect((await server.call('token-alice', 'query')).status).toBe(200);
    expect(server.said().match(/can't be written down/g)).toHaveLength(1);
    expect(await (await signIn(server))('/admin/api/requests')).toEqual({ error: 'service_unavailable' });
  }, 60_000);

  test('a log that another program holds makes no call wait, and one that is no database is closed again', () => {
    const log = new RequestLog(file), other = new Database(file);
    other.run('BEGIN IMMEDIATE');
    const began = Date.now();
    expect(() => log.add({ key: 'alice-laptop', token: 'a', operation: 'query', ms: 1 }, { address: ALICE, kind: 'public', app: null })).toThrow('locked');
    expect(Date.now() - began).toBeLessThan(700);
    other.close();
    const broken = `${file}-broken`;
    writeFileSync(broken, 'not a database'.repeat(100), { mode: 0o600 });
    const close = spyOn(Database.prototype, 'close');
    try { expect(() => new RequestLog(broken)).toThrow('not a database'); expect(close).toHaveBeenCalledTimes(1); } finally { close.mockRestore(); }
  });

  test('calls go after 90 days, or when the owner says', async () => {
    const config = (value?: unknown) => ({ engine: 'rust-next', cycle: { purge: { mcp_request_log_retention_days: value } } }) as never;
    let wanted: unknown;
    const log = new RequestLog(file, () => config(wanted));
    const day = (n: number) => new Date(Date.now() - n * 86_400_000);
    for (const days of [200, 100, 40, 1]) log.add({ key: 'alice-laptop', token: 'a', operation: 'query', ms: 1 }, { address: ALICE, kind: 'public', app: null }, day(days));
    const left = async () => (await log.page({}, 50, 0)).total;
    wanted = 'off';
    await log.prune();
    expect([await left(), await log.kept()]).toEqual([4, { retention_days: null, pruned_before: null }]);
    for (const other of [null, { engine: 'pglite' }]) await new RequestLog(file, () => other as never).prune();
    expect(await left()).toBe(4);
    wanted = undefined;
    await log.prune();
    expect([await left(), (await log.kept()).retention_days]).toEqual([2, 90]);
    expect(Date.now() - Date.parse((await log.kept()).pruned_before!)).toBeGreaterThan(99 * 86_400_000);
    wanted = 30;
    await log.prune();
    expect([await left(), (await log.addresses('alice-laptop')).addresses[0]!.calls]).toEqual([1, 1]);

    const set = async (...args: string[]) => { const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'config', ...args], { env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }); return { out: (await new Response(p.stdout).text()).trim(), err: await new Response(p.stderr).text(), ok: await p.exited === 0 }; };
    const was = readFileSync(join(folder, 'config.json'), 'utf8');
    expect((await set('get', DAYS)).out).toBe('90');
    expect(await set('set', DAYS, '5')).toMatchObject({ ok: false, err: expect.stringContaining('30 to 3650') });
    for (const [given, kept] of [['45', 45], ['0', null]] as const) {
      expect((await set('set', DAYS, given)).ok).toBe(true);
      expect((await new RequestLog(file, () => JSON.parse(readFileSync(join(folder, 'config.json'), 'utf8'))).kept()).retention_days).toBe(kept);
    }
    writeFileSync(join(folder, 'config.json'), was);
    expect(existsSync(join(brain, 'request-log.sqlite'))).toBe(false);
  }, 60_000);
});

describe('which key it was', () => {
  const config = join(folder, 'config.json');
  const withKeys = (change: (keys: { sha256: string; member: null; name: string }[]) => unknown[]) => { const was = JSON.parse(readFileSync(config, 'utf8')); writeFileSync(config, JSON.stringify({ ...was, http_tokens: change(was.http_tokens) })); };
  const id = (token: string) => sha256(token).slice(0, 16);

  test('a key that came back under the same name has a list of its own, and the one that was taken away is seen when it is tried', async () => {
    const was = readFileSync(config, 'utf8');
    try {
      withKeys(keys => [...keys, { sha256: sha256('token-first'), member: null, name: 'again' }]);
      const server = await serve({ GBRAIN_ADMIN_BOOTSTRAP_TOKEN: OWNER });
      expect((await server.call('token-first', 'query', { 'x-forwarded-for': ALICE })).status).toBe(200);
      withKeys(keys => keys.map(key => key.name === 'again' ? { ...key, sha256: sha256('token-second') } : key));
      expect((await server.call('token-second', 'query', { 'x-forwarded-for': CHARLIE })).status).toBe(200);
      for (const token of ['token-first', 'token-first', 'token-made-up']) expect((await server.call(token, 'query', { 'x-forwarded-for': ALICE })).status).toBe(401);
      const owner = await signIn(server);
      const addresses = async (more = '') => { const answer = await owner(`/admin/api/requests/addresses?agent=again${more}`); return [answer.token_ids, answer.addresses.map((a: any) => [a.client_address, a.calls, a.failed_calls])]; };
      expect(await addresses()).toEqual([[id('token-first'), id('token-second')], [[ALICE, 2, 1], [CHARLIE, 1, 0]]]);
      expect(await addresses(`&token_id=${id('token-second')}`)).toEqual([[id('token-second')], [[CHARLIE, 1, 0]]]);
      expect(await owner(`/admin/api/requests?agent=again&token_id=${id('token-first')}&status=auth_failed`)).toMatchObject({ total: 1, rows: [{ operation: 'refused', error_message: 'This key was revoked.', client_address: ALICE, token_id: id('token-first') }] });
      expect((await owner('/admin/api/requests')).total).toBe(3);
    } finally { writeFileSync(config, was); }
  }, 60_000);

  test('while config.json can\'t be read nobody gets in, and the log calls no key revoked', async () => {
    const was = readFileSync(config, 'utf8');
    const server = await serve({ GBRAIN_ADMIN_BOOTSTRAP_TOKEN: OWNER });
    try {
      expect((await server.call('token-alice', 'query')).status).toBe(200);
      writeFileSync(config, `${was},`);
      expect((await server.call('token-alice', 'query')).status).toBe(401);
    } finally { writeFileSync(config, was); }
    expect((await server.call('token-alice', 'query')).status).toBe(200);
    expect((await (await signIn(server))('/admin/api/requests')).rows.map((row: any) => row.operation)).toEqual(['query', 'query']);
  }, 60_000);

  test('a wrong retention stops no question and deletes no call, and a wrong search setting is still an error', async () => {
    const config = (days: unknown, more: object = {}) => ({ engine: 'rust-next', cycle: { purge: { mcp_request_log_retention_days: days } }, ...more }) as never;
    for (const days of [7, 'forever', '']) {
      const log = new RequestLog(`${file}-${days}`, () => config(days));
      log.add({ key: 'alice-laptop', token: '1', operation: 'query', ms: 1 }, { address: ALICE, kind: 'public', app: null }, new Date(Date.now() - 300 * 86_400_000));
      await log.prune();
      expect([days, (await log.page({}, 50, 0)).total]).toEqual([days, 1]);
      expect(searchSettings(config(days)).knobs).toEqual(searchSettings(config(90)).knobs);
    }
    expect(() => searchSettings(config(90, { search: { mode: 'no-such-mode' } }))).toThrow('search.mode');
  });

  test('calls in the same millisecond keep their order', async () => {
    const log = new RequestLog(file), at = new Date();
    for (const n of [1, 2, 3]) log.add({ key: 'again', token: `${n}`, operation: 'query', ms: 1 }, { address: `203.0.113.${n}`, kind: 'public', app: null }, at);
    for (const n of [1, 2, 3]) log.add({ key: 'again', token: '3', operation: 'query', ms: 1 }, { address: '203.0.113.3', kind: 'public', app: `agent/${n}` }, at);
    const { addresses, token_ids } = await log.addresses('again');
    expect([addresses.map(a => a.client_address), addresses[0].client_apps, token_ids]).toEqual([['203.0.113.3', '203.0.113.2', '203.0.113.1'], ['agent/3', 'agent/2', 'agent/1'], ['3', '2', '1']]);
  });

  test('the start of a session is a call too', async () => {
    const server = await serve({ GBRAIN_ADMIN_BOOTSTRAP_TOKEN: OWNER });
    const hello = await fetch(`${server.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer token-alice', 'x-forwarded-for': ALICE },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'example', version: '1' } } }) });
    expect(hello.status).toBe(200);
    expect((await (await signIn(server))('/admin/api/requests')).rows).toMatchObject([{ operation: 'initialize', status: 'success', client_address: ALICE, token_id: id('token-alice') }]);
  }, 60_000);
});

describe('gbrain engine back', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
  afterAll(() => engine.disconnect());

  test('a brain that goes back keeps how long its own log is kept, unless that was changed on the Rust engine', async () => {
    const was = readFileSync(join(folder, 'config.json'), 'utf8');
    const open = async () => Object.assign(Object.create(engine), { disconnect: async () => {} }) as BrainEngine;
    try {
      for (const [there, here, after] of [['off', undefined, 'off'], ['365', undefined, '365'], ['365', 45, '45']] as const) {
        await engine.setConfig(DAYS, there);
        await engine.setConfig('search.mode', 'balanced');
        writeFileSync(join(folder, 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: join(root, 'gone'), moved_from: { engine: 'pglite', database_path: join(root, 'old') }, ...(here && { cycle: { purge: { mcp_request_log_retention_days: here } } }) }));
        await markClosed(engine, { state: 'moved', to: join(root, 'gone'), since: new Date().toISOString() }, null);
        const said: string[] = [];
        expect(await withEnv({ GBRAIN_HOME: root }, () => runEngineMove('back', ['--discard'], { open, out: l => said.push(l), err: l => said.push(l) })), said.join('\n')).toBe(0);
        expect([await engine.getConfig(DAYS), await engine.getConfig('search.mode') ?? null]).toEqual([after, null]);
      }
    } finally { writeFileSync(join(folder, 'config.json'), was); }
  }, 60_000);
});
