/** The calls GHome uses for WhatsApp (GST-7281), with a made-up collector process: agreed answers, owner only, no code in a log or a replay. */
import { afterEach, describe, expect, test } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { getOrCreateAdminCsrfForSession } from '../src/commands/serve-http-admin-csrf.ts';
import { mountMessageConnections } from '../src/commands/serve-http-message-connections.ts';
import { MessageCollectors } from '../src/core/messages/collectors.ts';
import { noteStart } from '../src/core/messages/gap.ts';
import { openQueue } from '../src/core/messages/queue.ts';
import { signalRunsHere } from '../src/core/messages/signal/program.ts';
import { finishRun, startRun, turnOn } from '../src/core/messages/status.ts';

const BASE = '/admin/api/v1/message-connections';
const until = async (what: string, check: () => unknown, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await check()) return;
  throw new Error(`waited too long for: ${what}`);
};

const message = (key: string, text: string) => ({ key, chat: 'x@example', chatName: 'Alice Example', group: false, sentAt: '2026-12-20T18:00:00Z', direction: 'in' as const, sender: 'x@example', senderName: 'Alice Example', text, attachments: [] });

async function setUp(env: Record<string, string> = {}, times: Record<string, number> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-message-connections-'));
  const brain = { id: async () => 'brain-a', host: true };
  const pages: { error: string | null } = { error: null };
  const secrets = new Map<string, any>();
  const logs: string[] = [];
  const saved: string[] = [];
  const reports = new Map<string, number>();
  const collectors = new MessageCollectors({
    root, brain, log: line => logs.push(line), reports: { get: async app => reports.get(app) ?? null, set: async (app, at) => { reports.set(app, at); } },
    vault: { get: async id => secrets.get(id) ?? null, put: async entry => { secrets.set(entry.id, entry); }, delete: async id => secrets.delete(id) },
    writer: async () => { if (pages.error) throw new Error(pages.error); return { timezone: 'UTC', writer: { write: async batch => { saved.push(batch.text); }, outcome: async () => 'none', page: async () => 'none' } }; },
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
  return { root, brain, pages, reports, secrets, logs, saved, collectors, call, close: async () => { await collectors.stop(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); } };
}

describe('/admin/api/v1/message-connections', () => {
  let t: Awaited<ReturnType<typeof setUp>>;
  afterEach(() => t.close());

  test('links with a phone code, shows the state, saves, and turns off', async () => {
    t = await setUp();
    const { apps, ...answer } = (await t.call('')).body;
    expect(answer).toEqual({ api_version: 'v1', now: expect.any(String) });
    expect(apps[0]).toMatchObject({ app: 'whatsapp', state: 'off', off_since: null, report_good_until: null, problem: null });
    expect(await t.call('/whatsapp/pairing')).toMatchObject({ status: 404, body: { code: 'NO_OPEN_LINK' } });

    const started = await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } });
    expect(started).toMatchObject({ status: 200, body: { app: 'whatsapp', method: 'phone_code', status: 'preparing', code: null, code_expires_at: null, problem: null } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    const [app] = (await t.call('')).body.apps;
    expect(app).toMatchObject({ state: 'working', account_label: '…0100', unsaved_messages: 0, problem: null });
    expect(Date.parse(app.report_good_until)).toBeGreaterThan(Date.now());
    expect((await t.call('/whatsapp/pairing', { body: { method: 'qr' } }))).toMatchObject({ status: 409, body: { code: 'LINK_REFUSED' } });

    const queue = openQueue('whatsapp', t.root);
    queue.receive([{ key: 'a', chat: 'x@example', chatName: 'Alice Example', group: false, sentAt: '2026-12-20T18:00:00Z', direction: 'in', sender: 'x@example', senderName: 'Alice Example', text: 'kept', attachments: [] }]);
    queue.close();
    const off = await t.call('/whatsapp/off', { body: {} });
    expect(off).toMatchObject({ status: 200, body: { unlinked: true, app: { state: 'off', unsaved_messages: 1, report_good_until: null, off_since: expect.any(String) } } });
    expect(t.secrets.size).toBe(0);
    await t.collectors.save();
    expect(t.saved.join()).toContain('kept');
    expect((await t.call('')).body.apps[0].unsaved_messages).toBe(0);
  });

  test('says from when to when messages may be missing after the disk was put back to an old copy, and nothing after an ordinary start', async () => {
    t = await setUp();
    const at = Date.now() - 6 * 3_600_000;
    const prepare = openQueue('whatsapp', t.root);
    prepare.db.exec("CREATE TABLE IF NOT EXISTS login (type TEXT, id TEXT, value BLOB); INSERT INTO login VALUES ('creds','',x'00')");
    turnOn(prepare, '…0100');
    finishRun(prepare, startRun(prepare), { ok: true, received: 0 }, 1000, at);
    t.secrets.set('whatsapp:collector-key', { secret: { token: 'x' } });
    // The brain heard of a report 3 hours after the last one this file knows.
    t.reports.set('whatsapp', at + 3 * 3_600_000);
    // Not connected yet: no end, and the brain's time stays for the next look.
    noteStart(prepare);
    await t.collectors.save();
    expect((await t.call('')).body.apps[0].possible_gap).toBeNull();
    expect(t.reports.get('whatsapp')).toBe(at + 3 * 3_600_000);
    const started = Date.now();
    t.collectors.start();
    await until('a report', () => Number(prepare.get('last_ok_at')) > at);
    await t.collectors.save();
    const { possible_gap: gap } = (await t.call('')).body.apps[0];
    expect(gap.from).toBe(new Date(at).toISOString());
    expect(Date.parse(gap.to)).toBeGreaterThanOrEqual(started);
    expect(t.reports.get('whatsapp')).toBe(Number(prepare.get('last_ok_at')));
    prepare.set('gap', null);
    noteStart(prepare);
    finishRun(prepare, startRun(prepare), { ok: true, received: 0 }, 1000);
    await t.collectors.save();
    expect((await t.call('')).body.apps[0].possible_gap).toBeNull();
    prepare.set('gap', JSON.stringify({ from: at, to: Date.now() - 31 * 86_400_000 }));
    expect((await t.call('')).body.apps[0].possible_gap).toBeNull();
    prepare.close();
  });

  test('pages are saved even when the time of the last report cannot be kept', async () => {
    t = await setUp();
    const queue = openQueue('whatsapp', t.root);
    finishRun(queue, startRun(queue), { ok: true, received: 1 }, 1000);
    queue.receive([{ key: 'a', chat: 'x@example', chatName: 'Alice Example', group: false, sentAt: '2026-12-20T18:00:00Z', direction: 'in', sender: 'x@example', senderName: 'Alice Example', text: 'kept', attachments: [] }]);
    queue.close();
    t.reports.set = () => { throw new Error('no answer'); };
    await t.collectors.save();
    expect(t.saved.join()).toContain('kept');
    expect(t.logs.join()).toContain('no answer');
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
    for (const app of ['imessage', 'telegram']) expect((await t.call(`/${app}/pairing`, { body: { method: 'qr' } })).status).toBe(404);
    expect(t.collectors.pairing('whatsapp')).toBeNull();
    if (signalRunsHere()) {
      expect((await t.call('/signal/pairing', { body: { method: 'phone_code', phone: '15550000100' } }))).toMatchObject({ status: 400, body: { detail: expect.stringContaining('Signal has no codes') } });
      expect((await t.call('')).body.apps.map((app: any) => [app.app, app.state])).toEqual([['whatsapp', 'off'], ['signal', 'off']]);
    }
  });

  test('a collector that keeps breaking is started again and again, and after five times the owner sees it', async () => {
    t = await setUp({ FAKE_DIES: '1' });
    const queue = openQueue('whatsapp', t.root);
    queue.db.exec("CREATE TABLE login (type TEXT, id TEXT, value BLOB); CREATE TABLE undo (step INTEGER); INSERT INTO login VALUES ('creds','',x'00')");
    queue.set('on', '1'); queue.set('on_since', String(Date.now()));
    queue.close();
    t.secrets.set('whatsapp:collector-key', { secret: { token: 'made-up' } });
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
    await until('the try', () => t.logs.some(line => line.includes('key of the saved login is missing')));
    expect(t.secrets.size).toBe(0);
    expect(queue.db.query('SELECT count(*) AS n FROM login').get()).toEqual({ n: 1 });
    queue.close();
  });

  /** A server whose brain goes by another name, on the folder `root`. */
  const other = (root: string, over: { id?: () => Promise<string>; host?: boolean } = {}) => {
    const taken: string[] = [];
    const lines: string[] = [];
    const brain = { id: over.id ?? (async () => 'brain-b'), host: over.host ?? true };
    const collectors = new MessageCollectors({ root, log: line => lines.push(line), brain, reports: { get: async () => null, set: async () => {} },
      vault: { get: async key => t.secrets.get(key) ?? null, put: async () => {}, delete: async () => false },
      writer: async () => ({ timezone: 'UTC', writer: { write: async batch => { taken.push(batch.text); }, outcome: async () => 'none', page: async () => 'none' } }),
      command: { cmd: ['false'], env: {} }, times: { takeOver: 30, first: 30 } });
    return { collectors, taken, lines, brain };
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
      expect(team.taken).toEqual([]);
      expect(queue.unsavedCount()).toBe(1);
      expect(queue.db.query('SELECT count(*) AS n FROM runs WHERE ok=0').get()).toEqual({ n: 0 });
      team.brain.id = async () => 'brain-a';
      await until('the page', () => team.taken.join().includes('for the first brain only'));
    } finally { await team.collectors.stop(); queue.close(); }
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
      expect(team.taken).toEqual([]);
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
    expect(t.saved.join()).not.toContain('not for the new name');
    expect(queue.unsavedCount()).toBe(1);
    // It holds nothing any more, so the brain the messages belong to can go on.
    const owner = other(t.root, { id: async () => 'brain-a' });
    await owner.collectors.save();
    expect(owner.taken.join()).toContain('not for the new name');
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
    expect(t.saved).toEqual([]);
    expect(untouched()).toEqual(THEIRS);
    // The other brain's server can go on: nothing here holds the folder.
    const owner = other(t.root);
    await owner.collectors.save();
    expect(owner.taken.join()).toContain('of the other brain');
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
    expect(t.saved).toEqual([]);
    expect(untouched()).toEqual(THEIRS);
  });

  test('a brain whose name cannot be read right now shows and saves nothing, also when it could be read before', async () => {
    t = await setUp();
    await link();
    const queue = openQueue('whatsapp', t.root);
    queue.receive([message('a', 'waits')]);
    t.brain.id = async () => { throw new Error('no answer'); };
    await t.collectors.save();
    expect(t.saved).toEqual([]);
    expect(queue.unsavedCount()).toBe(1);
    const shown = await t.call('');
    expect(shown.status).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(shown.body)).not.toContain('0100');
    t.brain.id = async () => 'brain-a';
    await t.collectors.save();
    expect(t.saved.join()).toContain('waits');
    queue.close();
  });

  test('nothing is shown while nobody can say whose brain it is', async () => {
    t = await setUp();
    await link();
    const team = other(t.root, { id: async () => { throw new Error('no answer'); } });
    await expect(team.collectors.connection('whatsapp')).rejects.toThrow('no answer');
    await team.collectors.save();
    expect(team.taken).toEqual([]);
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
    expect(mounted.taken).toEqual([]);
    expect(moved.get('brain')).toBeNull();
    expect(await mounted.collectors.connection('whatsapp')).toMatchObject({ unsaved_messages: 0, problem: { code: 'other_brain' } });
    await mounted.collectors.stop();
    await t.collectors.save();
    expect(t.saved.join()).toContain('moved here');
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
    await until('the page', () => t.saved.join().includes('could not be read before'));
    expect((await t.call('')).body.apps[0]).toMatchObject({ state: 'off', unsaved_messages: 0 });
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
    const second = new MessageCollectors({ root: t.root, log: () => {}, brain: t.brain, reports: { get: async () => null, set: async () => {} }, vault: { get: async () => null, put: async () => {}, delete: async () => false }, writer: async () => { throw new Error('not this one'); }, command: { cmd: ['false'], env: {} } });
    second.start();
    expect((await second.connection('whatsapp')).state).toBe('working');
    await expect(second.startPairing('whatsapp', { method: 'qr' })).rejects.toThrow('Another gbrain server');
    await expect(second.off('whatsapp')).rejects.toThrow('Another gbrain server');
    await second.stop();
    expect((await t.call('')).body.apps[0].state).toBe('working');
  });
});
