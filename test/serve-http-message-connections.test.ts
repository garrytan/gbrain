/** The calls GHome uses for WhatsApp (GST-7281), with a made-up collector process: agreed answers, owner only, no code in a log or a replay. */
import { afterEach, describe, expect, test } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { finishRun, startRun, turnOn } from '../src/core/messages/status.ts';

const BASE = '/admin/api/v1/message-connections';
const until = async (what: string, check: () => unknown, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await check()) return;
  throw new Error(`waited too long for: ${what}`);
};

async function setUp(env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-message-connections-'));
  const secrets = new Map<string, any>();
  const logs: string[] = [];
  const saved: string[] = [];
  const reports = new Map<string, number>();
  const collectors = new MessageCollectors({
    root, log: line => logs.push(line), reports: { get: async app => reports.get(app) ?? null, set: async (app, at) => { reports.set(app, at); } },
    vault: { get: async id => secrets.get(id) ?? null, put: async entry => { secrets.set(entry.id, entry); }, delete: async id => secrets.delete(id) },
    writer: async () => ({ timezone: 'UTC', writer: { write: async batch => { saved.push(batch.text); }, outcome: async () => 'none', page: async () => 'none' } }),
    command: { cmd: [process.execPath, join(import.meta.dir, 'helpers/fake-collector.ts')], env: { PATH: process.env.PATH!, GBRAIN_HOME: root, ...env } },
    times: { save: 3_600_000, restarts: [20, 20, 20, 20, 20, 60], unlink: 5000, stop: 2000 },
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
  return { root, reports, secrets, logs, saved, collectors, call, close: async () => { await collectors.stop(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); } };
}

describe('/admin/api/v1/message-connections', () => {
  let t: Awaited<ReturnType<typeof setUp>>;
  afterEach(() => t.close());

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
    for (const app of ['signal', 'telegram']) expect((await t.call(`/${app}/pairing`, { body: { method: 'qr' } })).status).toBe(404);
    expect(t.collectors.pairing('whatsapp')).toBeNull();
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

  test('a second server on the same folder starts nothing', async () => {
    t = await setUp();
    await t.call('/whatsapp/pairing', { body: { method: 'phone_code', phone: '15550000100' } });
    await until('the link', async () => (await t.call('/whatsapp/pairing')).body.status === 'connected');
    const second = new MessageCollectors({ root: t.root, log: () => {}, reports: { get: async () => null, set: async () => {} }, vault: { get: async () => null, put: async () => {}, delete: async () => false }, writer: async () => { throw new Error('not this one'); }, command: { cmd: ['false'], env: {} } });
    second.start();
    expect(second.connection('whatsapp').state).toBe('working');
    await expect(second.startPairing('whatsapp', { method: 'qr' })).rejects.toThrow('Another gbrain server');
    await expect(second.off('whatsapp')).rejects.toThrow('Another gbrain server');
    await second.stop();
    expect((await t.call('')).body.apps[0].state).toBe('working');
  });
});
