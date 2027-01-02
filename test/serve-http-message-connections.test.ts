/** The calls GHome uses for WhatsApp (GST-7281), with a made-up collector process: agreed answers, owner only, no code in a log or a replay. */
import { afterEach, describe, expect, test } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { getOrCreateAdminCsrfForSession } from '../src/commands/serve-http-admin-csrf.ts';
import { mountMessageConnections } from '../src/commands/serve-http-message-connections.ts';
import { MessageCollectors } from '../src/core/messages/collectors.ts';
import { noteStart } from '../src/core/messages/gap.ts';
import { messagesDir, openQueue as openQueueFile, type MessageQueue } from '../src/core/messages/queue.ts';
import { finishRun, startRun, turnOn } from '../src/core/messages/status.ts';
import { MemoryCollectorStore } from '../src/core/connectors/saving-memory.ts';
import type { SourcesMade } from '../src/core/messages/source.ts';
import { message as made, sourcesMade } from './helpers/message-brain.ts';

const BASE = '/admin/api/v1/message-connections';
const until = async (what: string, check: () => unknown, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await check()) return;
  throw new Error(`waited too long for: ${what}`);
};

const message = (key: string, text: string) => made({ key, chat: 'x@example', text });
const PHONE = '15550000100';
/** The queue of a phone that has been linked here before. */
function openQueue(connection: string, root: string): MessageQueue {
  const queue = openQueueFile(connection, root);
  if (!queue.get('account')) queue.set('account', connection === 'whatsapp' ? PHONE : '15550000200');
  return queue;
}
/** A brain in memory that can refuse, and what it has. */
function memoryBrain() {
  const store = new MemoryCollectorStore();
  const state = { store, error: null as string | null,
    text: async () => (await store.sources()).flatMap(source => store.pages(source)).map(page => page.markdown).join('\n') };
  // As an archived source does: it can't even be asked for.
  const { openSource, sources } = store;
  store.sources = async service => { if (state.error && service) throw new Error(state.error); return sources.call(store, service); };
  store.openSource = async spec => { if (state.error) throw new Error(state.error); return openSource.call(store, spec); };
  return state;
}
const vault = (secrets: Map<string, any>) => ({ get: async (id: string) => secrets.get(id) ?? null, delete: async (id: string) => secrets.delete(id),
  commitGrant: async ({ entry }: { entry: any }) => { if (secrets.has(entry.id)) throw new Error('there is one already'); secrets.set(entry.id, entry); return entry; } });
const settings = async () => ({ timezone: 'UTC', groups: 'joined' });

async function setUp(env: Record<string, string> = {}, times: Record<string, number> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-message-connections-'));
  const pages = memoryBrain();
  const brain = { id: async () => 'brain-a', host: true, sources: sourcesMade(pages.store) };
  const secrets = new Map<string, any>();
  const logs: string[] = [];
  const collectors = new MessageCollectors({
    root, brain, settings, log: line => logs.push(line), store: pages.store, vault: vault(secrets),
    command: { cmd: [process.execPath, join(import.meta.dir, 'helpers/fake-collector.ts')], env: { PATH: process.env.PATH!, GBRAIN_HOME: root, ...env } },
    times: { save: 3_600_000, restarts: [20, 20, 20, 20, 20, 60], unlink: 5000, stop: 2000, ...times },
  });
  const app = express();
  app.use(cookieParser());
  const sessions = new Map([['owner', Date.now() + 3_600_000], ['other', Date.now() + 3_600_000]]);
  mountMessageConnections(app, { issuerUrl: new URL('http://127.0.0.1'), requireAdmin: createRequireAdmin(sessions) as any, adminLimits: createAdminLimiters() }, collectors);
  const server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let n = 0;
  const call = async (path: string, over: { body?: unknown; session?: string | null; csrf?: string | null; key?: string | null } = {}) => {
    const session = over.session === undefined ? 'owner' : over.session;
    const post = over.body !== undefined;
    const csrf = over.csrf === undefined ? getOrCreateAdminCsrfForSession(app)(session ?? '') : over.csrf;
    const key = over.key === undefined ? `key-${++n}` : over.key;
    const response = await fetch(`${url}${BASE}${path}`, { method: post ? 'POST' : 'GET', headers: { ...(session ? { cookie: `gbrain_admin=${session}` } : {}),
      ...(post ? { 'content-type': 'application/json', ...(csrf ? { 'x-gbrain-csrf': csrf } : {}), ...(key ? { 'idempotency-key': key } : {}) } : {}) }, ...(post ? { body: JSON.stringify(over.body) } : {}) });
    return { status: response.status, headers: response.headers, body: await response.json() as any };
  };
  return { root, brain, pages, secrets, logs, collectors, call, close: async () => { await collectors.stop(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); } };
}

describe('/admin/api/v1/message-connections', () => {
  let t: Awaited<ReturnType<typeof setUp>>;
  afterEach(() => t.close());

  test('a server where nobody has linked an app writes nothing into the brain and nothing on disk', async () => {
    t = await setUp({});
    let asked = 0;
    t.brain.id = async () => { asked++; return 'brain-a'; };
    await t.collectors.start();
    await t.collectors.save();
    expect((await t.call('')).body.apps).toMatchObject([{ id: 'whatsapp', state: 'off' }]);
    expect(asked).toBe(0);
    expect(readdirSync(t.root)).toEqual([]);
  });

  test('links with a phone code, shows the state, saves, and turns off', async () => {
    t = await setUp();
    expect((await t.call('')).body).toMatchObject({ api_version: 'v1', now: expect.any(String), apps: [{ app: 'whatsapp', state: 'off', off_since: null, report_good_until: null, problem: null }] });
    expect(await t.call('/whatsapp/pairing')).toMatchObject({ status: 404, body: { code: 'NO_OPEN_LINK' } });

    const started = await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } });
    expect(started).toMatchObject({ status: 200, body: { app: 'whatsapp', method: 'phone_code', status: 'preparing', code: null, code_expires_at: null, problem: null } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    const [app] = (await t.call('')).body.apps;
    expect(app).toMatchObject({ state: 'working', account_label: '…0100', unsaved_messages: 0, problem: null });
    expect(Date.parse(app.report_good_until)).toBeGreaterThan(Date.now());
    expect((await t.call('/whatsapp/pairing', { body: { method: 'qr' } }))).toMatchObject({ status: 409, body: { code: 'LINK_REFUSED' } });

    const queue = openQueue('whatsapp', t.root);
    queue.set('attempts', JSON.stringify({ n: 12, last: Date.now() }));
    finishRun(queue, startRun(queue), { ok: false, code: 'turned_away', message: 'WhatsApp ended the connection many times in a row.' }, 86_400_000);
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'needs_you', problem: { code: 'turned_away' } });
    expect((await t.call('/whatsapp/on', { body: {} })).status).toBe(200);
    expect(queue.get('attempts')).toBeNull();
    await until('the next try', async () => (await t.call('')).body.apps[0].state === 'working');
    queue.receive([message('a', 'kept')]);
    queue.close();
    const off = await t.call('/whatsapp/off', { body: {} });
    expect(off).toMatchObject({ status: 200, body: { unlinked: true, app: { state: 'off', unsaved_messages: 1, report_good_until: null, off_since: expect.any(String) } } });
    expect(t.secrets.size).toBe(0);
    await t.collectors.save();
    expect(await t.pages.text()).toContain('kept');
    expect((await t.call('')).body.apps[0].unsaved_messages).toBe(0);
  });

  test('says from when to when messages may be missing after the disk was put back to an old copy, and nothing after an ordinary start', async () => {
    t = await setUp();
    const at = Date.now() - 6 * 3_600_000;
    const prepare = openQueue('whatsapp', t.root);
    prepare.db.exec("CREATE TABLE IF NOT EXISTS login (type TEXT, id TEXT, value BLOB); INSERT INTO login VALUES ('creds','',x'00')");
    turnOn(prepare, '…0100');
    finishRun(prepare, startRun(prepare), { ok: true, received: 0 }, 1000, at);
    t.secrets.set('chat-app-login:whatsapp.default', { secret: { token: 'x' } });
    await t.collectors.save();
    // The brain heard of a report 3 hours after the last one this file knows.
    const source = (await t.pages.store.sources())[0]!;
    const report = async (set?: number) => { let found: any; await t.pages.store.withAccount(source, async run => { found = run.position(); if (set) await run.keep({ ...found, report: set }); }); return found.report; };
    await report(at + 3 * 3_600_000);
    // Not connected yet: no end, and the brain's time stays for the next look.
    noteStart(prepare);
    await t.collectors.save();
    expect((await t.call('')).body.apps[0].possible_gap).toBeNull();
    expect(await report()).toBe(at + 3 * 3_600_000);
    const started = Date.now();
    t.collectors.start();
    await until('a report', () => Number(prepare.get('last_ok_at')) > at);
    await t.collectors.save();
    const { possible_gap: gap } = (await t.call('')).body.apps[0];
    expect(gap.from).toBe(new Date(at).toISOString());
    expect(Date.parse(gap.to)).toBeGreaterThanOrEqual(started);
    expect(await report()).toBe(Number(prepare.get('last_ok_at')));
    prepare.set('gap', null);
    noteStart(prepare);
    finishRun(prepare, startRun(prepare), { ok: true, received: 0 }, 1000);
    await t.collectors.save();
    expect((await t.call('')).body.apps[0].possible_gap).toBeNull();
    prepare.set('gap', JSON.stringify({ from: at, to: at + 1, noticed: Date.now() - 31 * 86_400_000 }));
    expect((await t.call('')).body.apps[0].possible_gap).toBeNull();
    prepare.close();
  });

  test('a QR code is only in the answer to its own GET, whole, and never in a log or a replayed answer', async () => {
    t = await setUp();
    const body = { method: 'qr' };
    const first = await t.call('/whatsapp/pairing', { body, key: 'same' });
    await until('the code', async () => (await t.call('/whatsapp/pairing')).body.status === 'waiting');
    const shown = await t.call('/whatsapp/pairing');
    expect(shown.body.code).toBe('2@made-up,AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/=,AbCd,EfGh,1');
    expect(shown.headers.get('cache-control')).toContain('no-store');
    expect(await t.call('/whatsapp/pairing', { body, key: 'same' })).toMatchObject({ status: 200, body: { id: first.body.id, code: null } });
    expect(t.logs.join()).not.toContain('made-up,');
    expect((await t.call('/whatsapp/pairing/cancel', { body: { id: 'another' } })).status).toBe(200);
    expect((await t.call('/whatsapp/pairing')).body.id).toBe(first.body.id);
    await t.call('/whatsapp/pairing/cancel', { body: { id: first.body.id } });
    expect((await t.call('/whatsapp/pairing')).status).toBe(404);
  });

  test('refuses strangers, a missing CSRF token or key, and wrong input', async () => {
    t = await setUp();
    expect((await t.call('', { session: null })).status).toBe(401);
    expect((await t.call('/whatsapp/pairing', { session: null })).status).toBe(401);
    for (const path of ['on', 'off', 'pairing', 'pairing/cancel']) {
      expect((await t.call(`/whatsapp/${path}`, { body: { method: 'qr', id: 'x' }, session: null })).status).toBe(401);
      expect(await t.call(`/whatsapp/${path}`, { body: { method: 'qr', id: 'x' }, csrf: null })).toMatchObject({ status: 403, body: { code: 'CSRF_REJECTED' } });
      expect(await t.call(`/whatsapp/${path}`, { body: { method: 'qr', id: 'x' }, key: null })).toMatchObject({ status: 400, body: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });
    }
    for (const body of [{}, { method: 'sms' }, { method: 'phone_code' }, { method: 'phone_code', phone: '+1 555 000 0100' }]) expect((await t.call('/whatsapp/pairing', { body })).status).toBe(400);
    expect((await t.call('/whatsapp/on', { body: {} })).status).toBe(400);
    for (const app of ['signal', 'telegram']) expect((await t.call(`/${app}/pairing`, { body: { method: 'qr' } })).status).toBe(404);
    expect(t.collectors.pairing('whatsapp')).toBeNull();
  });

  test('a second number has a link, a key, a queue and a source of its own, and its first try leaves no row behind', async () => {
    t = await setUp({});
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: PHONE } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    expect((await t.call('/whatsapp:Two/pairing', { body: { method: 'qr' } })).status).toBe(404);
    // The first number's login is kept under that word.
    expect((await t.call('/whatsapp:default/pairing', { body: { method: 'qr' } })).status).toBe(404);
    const open = (await t.call('/whatsapp:work/pairing', { body: { method: 'qr' } })).body;
    expect(open).toMatchObject({ app: 'whatsapp', connection: 'whatsapp:work' });
    expect((await t.call('')).body.apps.map((app: any) => [app.id, app.state])).toEqual([['whatsapp', 'working'], ['whatsapp:work', 'off']]);
    await t.call('/whatsapp:work/pairing/cancel', { body: { id: open.id } });
    expect((await t.call('')).body.apps.map((app: any) => app.id)).toEqual(['whatsapp']);

    await t.call('/whatsapp:work/pairing', { body: { method: 'phone_code', phone: PHONE } });
    await until('the refusal', async () => (await t.call('/whatsapp:work/pairing')).body.status === 'failed');
    expect((await t.call('/whatsapp:work/pairing')).body.problem.code).toBe('linked_here');
    await t.call('/whatsapp:work/pairing', { body: { method: 'phone_code', phone: '15550000200' } });
    await until('the second link', async () => (await t.call('/whatsapp:work/pairing')).body.status === 'connected');
    expect([...t.secrets.keys()].sort()).toEqual(['chat-app-login:whatsapp.default', 'chat-app-login:whatsapp.work']);
    for (const [connection, text] of [['whatsapp', 'to the first'], ['whatsapp:work', 'to the second']] as const) { const queue = openQueueFile(connection, t.root); queue.receive([message(text, text)]); queue.close(); }
    await t.collectors.save();
    const sources = await t.pages.store.sources();
    expect(sources.map(source => [source.id, source.ownerOnly, source.account.label, t.pages.store.pages(source).length])).toEqual([['whatsapp', true, '…0100', 1], ['whatsapp-work', true, '…0200', 1]]);
    expect(t.pages.store.pages(sources[1]!)[0]!.markdown).toContain('to the second');

    expect((await t.call('/whatsapp:work/off', { body: {} })).body).toMatchObject({ unlinked: true, app: { id: 'whatsapp:work', state: 'off' } });
    expect((await t.call('')).body.apps.map((app: any) => [app.id, app.state])).toEqual([['whatsapp', 'working'], ['whatsapp:work', 'off']]);
    expect([...t.secrets.keys()]).toEqual(['chat-app-login:whatsapp.default']);
  });

  test('a machine that lost its files says that the phone has to be linked again, until it is or the owner turns it off', async () => {
    t = await setUp({}, { elsewhere: 50 });
    const link = async () => { await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: PHONE } }); await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected'); };
    await link();
    await t.collectors.save();
    await t.collectors.stop();
    rmSync(messagesDir('whatsapp', t.root), { recursive: true });
    const again = await setUp({}, { elsewhere: 50 });
    Object.assign(again.collectors, { options: { ...(again.collectors as any).options, store: t.pages.store } });
    await t.close(); t = { ...again, pages: t.pages };
    await Bun.sleep(60);
    await t.collectors.save();
    expect((await t.call('')).body.apps).toEqual([expect.objectContaining({ id: 'whatsapp', state: 'needs_you', account_label: '…0100', problem: expect.objectContaining({ code: 'not_linked_here' }) })]);
    await link();
    await t.collectors.save();
    expect((await t.call('')).body.apps).toMatchObject([{ id: 'whatsapp', state: 'working', problem: null }]);
    expect((await t.pages.store.sources()).length).toBe(1);

    await t.collectors.off('whatsapp'); await t.collectors.save();
    rmSync(messagesDir('whatsapp', t.root), { recursive: true });
    await t.collectors.save(); await Bun.sleep(60); await t.collectors.save();
    expect((await t.call('')).body.apps).toMatchObject([{ id: 'whatsapp', state: 'off', problem: null }]);
  });

  test('a link that WhatsApp ended is named in the log, once', async () => {
    t = await setUp({ FAKE_ENDS: '1' });
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: PHONE } });
    await until('the line', () => t.logs.some(line => line.includes('collects nothing any more')));
    await Bun.sleep(100);
    expect(t.logs.filter(line => line.includes('WhatsApp ended the link to this server.')).length).toBe(1);
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'needs_you', problem: { code: 'logged_out' } });
  });

  test('a file the collector is writing to neither stops the server nor is anything lost by it', async () => {
    t = await setUp();
    const queue = openQueue('whatsapp', t.root);
    queue.receive([message('a', 'kept')]);
    queue.db.exec('BEGIN IMMEDIATE');
    const began = performance.now();
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 5);
    const saving = t.collectors.save();
    await Bun.sleep(1500);
    clearInterval(beat);
    queue.db.exec('COMMIT');
    await saving;
    expect(performance.now() - began).toBeGreaterThan(1400);
    expect(longest).toBeLessThan(600);
    for (let i = 0; i < 2; i++) await t.collectors.save();
    expect(await t.pages.text()).toContain('kept');
    queue.close();
  });

  test('a collector that keeps breaking is started again and again, and after five times the owner sees it', async () => {
    t = await setUp({ FAKE_DIES: '1' });
    const queue = openQueue('whatsapp', t.root);
    queue.db.exec("CREATE TABLE login (type TEXT, id TEXT, value BLOB); CREATE TABLE undo (step INTEGER); INSERT INTO login VALUES ('creds','',x'00')");
    queue.set('on', '1'); queue.set('on_since', String(Date.now()));
    queue.close();
    t.secrets.set('chat-app-login:whatsapp.default', { secret: { token: 'made-up' } });
    t.collectors.start();
    await until('the problem', async () => (await t.call('')).body.apps[0].problem);
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'failing', problem: { code: 'restart_failed', message: expect.stringContaining('the made-up program broke') } });
    const tries = t.logs.length;
    await until('more tries', () => t.logs.length > tries + 1);
  });

  test('a new link that hangs after the old one was ended is given up, and never called connected', async () => {
    t = await setUp({}, { save: 30, silent: 300 });
    const queue = openQueue('whatsapp', t.root);
    turnOn(queue, '…0100');
    finishRun(queue, startRun(queue), { ok: false, code: 'logged_out', message: 'WhatsApp ended the link to this server.' }, 10 * 365 * 86_400_000);
    t.collectors.start();
    await t.call('/whatsapp/pairing', { body: { method: 'qr' } });
    await until('the end', async () => (await t.call('/whatsapp/pairing')).body.status === 'failed');
    expect((await t.call('/whatsapp/pairing')).body.problem).toEqual({ code: 'not_started', message: 'It had stopped reporting.' });
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'needs_you', problem: { code: 'logged_out' } });
    queue.close();
  });

  test('a new link that hangs after its login was saved is no link: the login goes, and nothing is collected with it', async () => {
    t = await setUp({ FAKE_HANGS: '1' }, { save: 30, silent: 300 });
    const queue = openQueue('whatsapp', t.root);
    turnOn(queue, '…0100');
    finishRun(queue, startRun(queue), { ok: false, code: 'logged_out', message: 'WhatsApp ended the link to this server.' }, 10 * 365 * 86_400_000);
    t.collectors.start();
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } });
    await until('the login', () => queue.db.query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master WHERE name='login'").get()!.n === 1 && queue.db.query<{ n: number }, []>('SELECT count(*) AS n FROM login').get()!.n === 1);
    await until('the end', async () => (await t.call('/whatsapp/pairing')).body.status !== 'finishing');
    expect((await t.call('/whatsapp/pairing')).body).toMatchObject({ status: 'failed', problem: { code: 'not_started' } });
    await until('the end of the login', () => queue.db.query<{ n: number }, []>('SELECT count(*) AS n FROM login').get()!.n === 0);
    expect(queue.db.query('SELECT count(*) AS n FROM runs WHERE ok=1').get()).toEqual({ n: 0 });
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'needs_you', problem: { code: 'logged_out' } });
    // Nothing stands in the way of the next try.
    expect((await t.call('/whatsapp/pairing', { body: { method: 'qr' } })).status).toBe(200);
    queue.close();
  });

  test('without its key a saved login is left as it is and no new key is made', async () => {
    t = await setUp();
    const queue = openQueue('whatsapp', t.root);
    queue.db.exec("CREATE TABLE login (type TEXT, id TEXT, value BLOB); CREATE TABLE undo (step INTEGER); INSERT INTO login VALUES ('creds','',x'00')");
    queue.set('on', '1'); queue.set('on_since', String(Date.now()));
    t.collectors.start();
    await until('the try', () => t.logs.some(line => line.includes('key of the saved login is gone')));
    expect(t.secrets.size).toBe(0);
    expect(queue.db.query('SELECT count(*) AS n FROM login').get()).toEqual({ n: 1 });
    queue.close();
  });

  test('when the key of a saved login is gone for good the owner is asked to link again, and can', async () => {
    t = await setUp();
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: PHONE } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    expect([...t.secrets.values()][0].meta.saved_as).toBe('gbrain');
    t.secrets.clear();
    await (t.collectors as any).running.get('whatsapp').kill();
    await until('the row', async () => (await t.call('')).body.apps[0].state === 'needs_you');
    expect((await t.call('')).body.apps[0].problem).toMatchObject({ code: 'login_outdated', message: expect.stringContaining('Link the phone again') });
    expect((await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: PHONE } })).status).toBeLessThan(300);
    await until('the new link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    await until('the row', async () => (await t.call('')).body.apps[0].state === 'working');
    expect(t.secrets.size).toBe(1);
  });

  /** A server whose brain goes by another name, on the folder `root`. */
  const other = (root: string, over: { id?: () => Promise<string>; host?: boolean; sources?: SourcesMade } = {}) => {
    const pages = memoryBrain();
    const lines: string[] = [];
    const brain = { id: over.id ?? (async () => 'brain-b'), host: over.host ?? true, sources: over.sources ?? sourcesMade(pages.store) };
    const collectors = new MessageCollectors({ root, log: line => lines.push(line), brain, settings, store: pages.store, vault: vault(t.secrets), command: { cmd: ['false'], env: {} }, times: { takeOver: 30, first: 30 } });
    return { collectors, taken: pages.text, lines, brain };
  };
  const link = async () => {
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
  };

  test('a server with another brain gets no message, sees nothing of the owner’s and can change nothing, until the owner names it', async () => {
    t = await setUp();
    const team = other(t.root);
    team.collectors.start();
    expect((await team.collectors.connection('whatsapp')).state).toBe('off');
    await link();
    const queue = openQueue('whatsapp', t.root);
    queue.receive([message('a', 'for the first brain only')]);
    try {
      // Also right after the link, and while the first server is gone.
      for (const _ of [1, 2]) {
        await team.collectors.save();
        expect(await team.collectors.connection('whatsapp')).toMatchObject({ state: 'needs_you', account_label: null, last_message_at: null, last_ok_at: null, unsaved_messages: 0,
          problem: { code: 'other_brain' } });
        expect(JSON.stringify(await team.collectors.list())).not.toContain('brain-a');
        expect(team.lines.filter(line => line.includes('gbrain config set messages.brain brain-a'))).toHaveLength(1);
        await expect(team.collectors.startPairing('whatsapp', { method: 'qr' })).rejects.toThrow('another gbrain brain');
        await expect(team.collectors.off('whatsapp')).rejects.toThrow('another gbrain brain');
        await t.collectors.stop();
      }
      expect(await team.taken()).toBe('');
      expect(queue.unsavedCount()).toBe(1);
      expect(queue.db.query('SELECT count(*) AS n FROM runs WHERE ok=0').get()).toEqual({ n: 0 });
      team.brain.id = async () => 'brain-a';
      await until('the server to take over', () => queue.get('moved') !== null);
      queue.receive([message('b', 'from then on')]);
      await team.collectors.save();
      expect(await team.taken()).toContain('from then on');
      expect(await team.taken()).not.toContain('for the first brain only');
      expect(await team.collectors.connection('whatsapp')).toMatchObject({ unsaved_messages: 0, kept_back: { messages: 1 } });
    } finally { await team.collectors.stop(); queue.close(); }
  });

  test('a server that waits for the first brain’s gets nothing of what that one still receives', async () => {
    t = await setUp();
    await link();
    const queue = openQueue('whatsapp', t.root);
    await t.collectors.save();
    const team = other(t.root, { id: async () => 'brain-a' });
    try {
      await team.collectors.save();
      await Bun.sleep(5);
      queue.receive([message('a', 'while it waited')]);
      await t.collectors.save();
      expect(await t.pages.text()).toContain('while it waited');
      await t.collectors.stop();
      await team.collectors.save();
      queue.receive([message('b', 'from then on')]);
      await team.collectors.save();
      expect(await team.taken()).toContain('from then on');
      expect(await team.taken()).not.toContain('while it waited');
    } finally { await team.collectors.stop(); queue.close(); }
  });

  test('a server that gives the messages back while it looks whose they are saves none of them and notes nothing', async () => {
    t = await setUp();
    await link();
    const queue = openQueue('whatsapp', t.root);
    await t.collectors.save();
    await t.collectors.stop();
    queue.receive([message('a', 'for the first brain only')]);
    const whose = () => ['claim', 'source', 'taken', 'moved'].map(key => queue.get(key));
    const before = whose();
    const made = sourcesMade(memoryBrain().store);
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const team = other(t.root, { id: async () => 'brain-a', sources: { add: made.add, has: async id => { asked.resolve(); await answer.promise; return made.has(id); } } });
    try {
      const saving = team.collectors.save();
      await asked.promise;
      team.brain.id = async () => 'brain-b';
      expect(await team.collectors.connection('whatsapp')).toMatchObject({ problem: { code: 'other_brain' } });
      await team.collectors.retry('whatsapp').catch(() => {});
      answer.resolve();
      await saving;
      expect(whose()).toEqual(before);
      expect(await team.taken()).toBe('');
      expect(queue.unsavedCount()).toBe(1);
    } finally { answer.resolve(); await team.collectors.stop(); queue.close(); }
  });

  test('a copy of the message file alone still belongs to its brain', async () => {
    t = await setUp();
    await link();
    const queue = openQueue('whatsapp', t.root);
    queue.receive([message('a', 'in the backup')]);
    const root = join(t.root, 'restored');
    mkdirSync(join(root, 'whatsapp'), { recursive: true });
    queue.db.query('VACUUM INTO ?').run(join(root, 'whatsapp/queue.sqlite'));
    queue.close();
    const team = other(root);
    try {
      await team.collectors.save();
      expect(await team.taken()).toBe('');
      expect(await team.collectors.connection('whatsapp')).toMatchObject({ unsaved_messages: 0, problem: { code: 'other_brain' } });
    } finally { await team.collectors.stop(); }
  });

  test('a brain that gets another name while it runs stops collecting and saving at once', async () => {
    t = await setUp({}, { save: 50 });
    await link();
    t.collectors.start();
    const queue = openQueue('whatsapp', t.root);
    t.brain.id = async () => 'brain-c';
    await t.collectors.save();
    queue.receive([message('a', 'not for the new name')]);
    await t.collectors.save();
    await Bun.sleep(300);
    expect(await t.pages.text()).not.toContain('not for the new name');
    expect(queue.unsavedCount()).toBe(1);
    // It holds nothing any more, so the brain the messages belong to can go on.
    const owner = other(t.root, { id: async () => 'brain-a', sources: t.brain.sources });
    await owner.collectors.save();
    expect(await owner.taken()).toContain('not for the new name');
    await owner.collectors.stop();
    queue.close();
  });

  /** Puts another brain's folder in the place of the one in use, as a restore does. */
  const swapFolder = () => {
    const theirs = openQueue('whatsapp', join(t.root, 'theirs'));
    theirs.set('brain', 'brain-b');
    theirs.receive([message('b', 'of the other brain')]);
    theirs.close();
    renameSync(join(t.root, 'whatsapp'), join(t.root, 'before'));
    renameSync(join(t.root, 'theirs/whatsapp'), join(t.root, 'whatsapp'));
  };
  const untouched = () => {
    const queue = openQueue('whatsapp', t.root);
    try { return { on: queue.get('on'), brain: queue.get('brain'), unsaved: queue.unsavedCount(), runs: queue.db.query('SELECT count(*) AS n FROM runs').get() }; } finally { queue.close(); }
  };
  const THEIRS = { on: null, brain: 'brain-b', unsaved: 1, runs: { n: 0 } };

  test('a folder put back while the server runs is looked at again before anything is linked, collected or saved', async () => {
    t = await setUp();
    await link();
    swapFolder();
    const { now, apps: [shown] } = (await t.call('')).body;
    expect(shown).toMatchObject({ state: 'needs_you', account_label: null, unsaved_messages: 0, problem: { code: 'other_brain' } });
    // Read just now, so it is no report that has run out.
    expect(Date.parse(shown.report_good_until)).toBeGreaterThan(Date.parse(now));
    await t.collectors.save();
    expect(await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } })).toMatchObject({ status: 409 });
    expect(await t.pages.text()).toBe('');
    expect(untouched()).toEqual(THEIRS);
    // The other brain's server can go on: nothing here holds the folder.
    const owner = other(t.root);
    await owner.collectors.save();
    expect(await owner.taken()).toContain('of the other brain');
    await owner.collectors.stop();
  });

  test('a folder put back in the moment a collector starts is left alone by it', async () => {
    t = await setUp();
    openQueue('whatsapp', t.root).close();
    const get = t.secrets.get.bind(t.secrets);
    t.secrets.get = key => { t.secrets.get = get; swapFolder(); return get(key); };
    await t.collectors.startPairing('whatsapp', { method: 'phone_code', phone: '15550000100' });
    await until('the end of the link', () => t.collectors.pairing('whatsapp')?.status === 'failed');
    expect(t.collectors.pairing('whatsapp')?.problem?.message).toContain('another brain');
    await t.collectors.save();
    expect(await t.pages.text()).toBe('');
    expect(untouched()).toEqual(THEIRS);
  });

  test('a brain whose name cannot be read right now shows and saves nothing, also when it could be read before', async () => {
    t = await setUp();
    await link();
    const queue = openQueue('whatsapp', t.root);
    queue.receive([message('a', 'waits')]);
    t.brain.id = async () => { throw new Error('no answer'); };
    await t.collectors.save();
    expect(await t.pages.text()).toBe('');
    expect(queue.unsavedCount()).toBe(1);
    const shown = await t.call('');
    expect(shown.status).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(shown.body)).not.toContain('0100');
    t.brain.id = async () => 'brain-a';
    await t.collectors.save();
    expect(await t.pages.text()).toContain('waits');
    queue.close();
  });

  test('nothing is shown while nobody can say whose brain it is', async () => {
    t = await setUp();
    await link();
    const team = other(t.root, { id: async () => { throw new Error('no answer'); } });
    await expect(team.collectors.connection('whatsapp')).rejects.toThrow('no answer');
    await team.collectors.save();
    expect(await team.taken()).toBe('');
    await team.collectors.stop();
  });

  test('a mounted brain takes no messages that belong to none yet, also not by a refused link, but the owner may link there first', async () => {
    t = await setUp();
    const moved = openQueue('whatsapp', t.root);
    moved.db.exec("CREATE TABLE login (type TEXT, id TEXT, value BLOB); INSERT INTO login VALUES ('creds','',x'00')");
    moved.set('on', '1');
    moved.receive([message('a', 'moved here')]);
    const mounted = other(t.root, { host: false });
    await expect(mounted.collectors.startPairing('whatsapp', { method: 'qr' })).rejects.toThrow('main brain');
    await mounted.collectors.save();
    expect(await mounted.taken()).toBe('');
    expect(moved.get('brain')).toBeNull();
    expect(await mounted.collectors.connection('whatsapp')).toMatchObject({ unsaved_messages: 0, problem: { code: 'other_brain' } });
    await mounted.collectors.stop();
    await t.collectors.save();
    expect(await t.pages.text()).toContain('moved here');
    moved.close();

    const fresh = other(join(t.root, 'fresh'), { host: false });
    await fresh.collectors.startPairing('whatsapp', { method: 'qr' });
    const queue = openQueue('whatsapp', join(t.root, 'fresh'));
    expect(queue.get('brain')).toBe('brain-b');
    queue.close();
    await fresh.collectors.stop();
  });

  test('what the app left unread is still read after its link has ended', async () => {
    t = await setUp({}, { save: 50, reread: 50 });
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    t.collectors.start();
    const queue = openQueue('whatsapp', t.root);
    queue.arrive(JSON.stringify(message('late', 'could not be read before')), new Uint8Array(1));
    queue.db.query("UPDATE arrivals SET error='no network'").run();
    await t.call('/whatsapp/off', { body: {} });
    expect(queue.arrivalCount()).toBe(1);
    await until('the page', async () => (await t.pages.text()).includes('could not be read before'));
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'off', unsaved_messages: 0 });
    queue.close();
  });

  test('what is left of the older history gets its time, although nothing reports meanwhile', async () => {
    t = await setUp({ FAKE_READS_MS: '1000' }, { save: 50, silent: 200, reread: 10_000 });
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    const queue = openQueue('whatsapp', t.root);
    await t.call('/whatsapp/off', { body: {} });
    queue.arrive(JSON.stringify(message('old', 'from before the link')), new Uint8Array(1));
    t.collectors.start();
    await until('the page', async () => (await t.pages.text()).includes('from before the link'));
    queue.close();
  });

  test('when no page can be written at all the owner sees why, until it works again', async () => {
    t = await setUp();
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    const queue = openQueue('whatsapp', t.root);
    queue.receive([message('a', 'waits')]);
    queue.close();
    t.pages.error = 'The source "whatsapp" is archived.';
    await t.collectors.save();
    const { problem } = (await t.call('')).body.apps[0];
    expect(problem).toMatchObject({ code: 'save_failed', message: 'The source "whatsapp" is archived.' });
    await t.collectors.save();
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'failing', problem: { since: problem.since } });
    await t.call('/whatsapp/off', { body: {} });
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'off', unsaved_messages: 1, problem: { code: 'save_failed' } });
    t.pages.error = null;
    await t.collectors.save();
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'off', problem: null, unsaved_messages: 0 });
  });

  test('a second server on the same folder starts nothing', async () => {
    t = await setUp();
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    const second = new MessageCollectors({ root: t.root, log: () => {}, brain: t.brain, settings, vault: vault(new Map()), store: memoryBrain().store, command: { cmd: ['false'], env: {} } });
    second.start();
    expect((await second.connection('whatsapp')).state).toBe('working');
    await expect(second.startPairing('whatsapp', { method: 'qr' })).rejects.toThrow('Another gbrain server');
    await expect(second.off('whatsapp')).rejects.toThrow('Another gbrain server');
    await second.stop();
    expect((await t.call('')).body.apps[0].state).toBe('working');
  });
});
