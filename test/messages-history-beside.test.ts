/**
 * A part of the phone's older history whose address takes the connection and never answers holds up nothing else. The
 * addresses are a made-up server on this machine; the client library is a small stand-in, so this runs everywhere.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageQueue, openQueue } from '../src/core/messages/queue.ts';
import { messageLines } from '../src/core/messages/page.ts';
import { messagesReport } from '../src/core/messages/report.ts';
import { messageConnection, turnOn } from '../src/core/messages/status.ts';
import { arrivalReader } from '../src/core/messages/whatsapp/arrivals.ts';
import { collectWhatsApp, type Baileys } from '../src/core/messages/whatsapp/collector.ts';
import { makeDirectory } from '../src/core/messages/whatsapp/directory.ts';
import { WhatsAppLogin } from '../src/core/messages/whatsapp/login.ts';

const OWNER = '15550009999@s.whatsapp.net';
const DANA = '15550001111@s.whatsapp.net';
const me = { id: OWNER, lid: '900000000009999@lid' };
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const end of cleanups.splice(0).reverse()) await end(); });

const until = async (what: string, check: () => unknown, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (check()) return;
  throw new Error(`waited too long for: ${what}`);
};
const said = (id: string, text: string) => ({ key: { remoteJid: DANA, fromMe: false, id }, messageTimestamp: 1_798_050_000, message: { conversation: text } });

/** Gives each part of the history at `/<name>`; the names in `silent` are never answered. */
function historyServer(...names: string[]) {
  const silent = new Set(names);
  const asked: string[] = [];
  const parts = new Map<string, unknown>();
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, fetch: async request => {
    const name = new URL(request.url).pathname.slice(1);
    asked.push(name);
    if (silent.has(name)) return new Promise<Response>(() => {});
    return Response.json(parts.get(name) ?? { messages: [said(`old-${name}`, `old ${name}`)] });
  } });
  cleanups.push(() => server.stop(true));
  return { silent, asked, parts, url: (name: string) => `http://127.0.0.1:${server.port}/${name}` };
}

interface Seen { connected: number; config?: Record<string, any> }
function library(seen: Seen = { connected: 0 }): Baileys {
  const json = { encode: (value: unknown) => ({ finish: () => Buffer.from(JSON.stringify(value)) }), decode: (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString()) };
  const same = <T>(value: T) => value;
  return {
    BufferJSON: { replacer: (_: string, value: unknown) => value, reviver: (_: string, value: unknown) => value }, initAuthCreds: () => ({}),
    proto: { Message: { ...json, AppStateSyncKeyData: { fromObject: same }, ProtocolMessage: { Type: { REVOKE: 0, MESSAGE_EDIT: 14 } } } },
    unwrapDeviceSentMessage: same, normalizeMessageContent: same, cleanMessage() {}, toNumber: Number, jidNormalizedUser: (id: string | null | undefined) => id ?? '',
    DEFAULT_CONNECTION_CONFIG: { makeSignalRepository: () => ({}) },
    downloadAndProcessHistorySyncNotification: async ({ url }: { url: string }, { signal }: { signal?: AbortSignal }) => ({ contacts: [], lidPnMappings: [], ...await (await fetch(url, { signal })).json() }),
    makeWASocket: (config: Record<string, unknown>) => {
      seen.config = config;
      const listeners: Array<[string, (value: unknown) => void]> = [];
      const on = (event: string, listener: (value: unknown) => void) => { listeners.push([event, listener]); };
      const tell = (event: string, value?: unknown) => { for (const [name, listener] of listeners) if (name === event) listener(value); };
      setTimeout(() => { seen.connected++; tell('open'); tell('connection.update', { connection: 'open' }); }, 1);
      return { ws: { on }, ev: { on }, signalRepository: { lidMapping: { getPNForLID: async () => null } }, logout: async () => {}, end: async () => tell('connection.update', { connection: 'close' }) };
    },
  } as unknown as Baileys;
}

const part = (queue: MessageQueue, url: string) => queue.arrive(JSON.stringify({ me, wire: { key: { remoteJid: OWNER, fromMe: true, id: url }, messageTimestamp: 1_798_050_000 } }),
  Buffer.from(JSON.stringify({ protocolMessage: { historySyncNotification: { url } } })));
const texts = (queue: MessageQueue) => queue.waiting(100).map(m => m.message.text).sort();

/** A number that was linked before, with these parts on disk, and its collector started again. */
function restarted(urls: string[], waits: Record<string, number>) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-history-'));
  const queue = openQueue('whatsapp', root);
  turnOn(queue, '…9999');
  queue.set('account', '15550009999');
  const seen: Seen = { connected: 0 };
  const baileys = library(seen);
  const key = new Uint8Array(32);
  const abort = (error: unknown): never => { throw error; };
  const login = new WhatsAppLogin(queue, key, baileys, abort);
  login.creds.me = me;
  login.saveCreds();
  for (const url of urls) part(queue, url);
  const collector = collectWhatsApp({ queue, key, baileys, abort, waits: { report: 20, ...waits } });
  let stopped: Promise<void> | null = null;
  const stop = () => (stopped ??= collector.stop());
  cleanups.push(async () => { await stop(); queue.close(); rmSync(root, { recursive: true, force: true }); });
  const arrives = ({ key: id, messageTimestamp, message }: ReturnType<typeof said>) => seen.config!.beforeReceipt({ key: id, messageTimestamp, message });
  return { root, queue, seen, stop, arrives };
}

describe('a part of the history whose address never answers', () => {
  for (const names of [['a'], ['a', 'b', 'c']]) test(`${names.length} of them after a restart: it connects at once, new messages come in, and the history follows once it can be fetched`, async () => {
    const server = historyServer(...names);
    const { root, queue, seen, arrives } = restarted(names.map(server.url), { history: 300, mostHistory: 600 });
    await until('the connection', () => seen.connected === 1, 250);
    expect(messageConnection(queue).last_ok_at).not.toBeNull();

    arrives(said('new', 'The giraffe arrives on Monday'));
    await until('the new message', () => texts(queue).length === 1, 3000);
    await until('every part to be given up once', () => queue.db.query('SELECT 1 FROM arrivals WHERE error IS NULL').get() === null);
    expect(queue.arrivalCount()).toBe(names.length);
    const row = messageConnection(queue);
    expect(row).toMatchObject({ state: 'failing', problem: { code: 'save_failed' } });
    expect(row.problem!.message).toMatch(/^Part of the chats from before the link could not be fetched \(.+\)\. It is kept and tried again\.$/);
    expect(messagesReport(root).problems.join()).toContain('WhatsApp: Part of the chats from before the link could not be fetched');

    server.silent.clear();
    await until('the history', () => queue.arrivalCount() === 0);
    expect(texts(queue)).toEqual(['The giraffe arrives on Monday', ...names.map(name => `old ${name}`)].sort());
    expect(messageConnection(queue)).toMatchObject({ state: 'working', problem: null });
  }, 30_000);

  test('stopping ends the download at once and leaves the part as it was', async () => {
    const server = historyServer('a');
    const { queue, stop } = restarted([server.url('a')], { history: 60_000 });
    await until('the download', () => server.asked.length === 1);
    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(queue.db.query('SELECT error FROM arrivals').all()).toEqual([{ error: null }]);
  }, 30_000);

  test('holds up neither another part nor, more than once, what came after it; each round gives it longer', async () => {
    const server = historyServer('a', 'b');
    const queue = new MessageQueue('whatsapp', ':memory:');
    for (const name of ['a', 'b', 'c']) part(queue, server.url(name));
    queue.arrive(JSON.stringify({ me, wire: said('new', '') }), Buffer.from(JSON.stringify({ conversation: 'new' })));
    const reader = arrivalReader(queue, makeDirectory(queue), library(), new AbortController().signal, { history: 200, mostHistory: 800 });
    const took = async (work: () => Promise<unknown>) => { const from = performance.now(); await work(); return performance.now() - from; };

    // It waits for the first of them only.
    expect(await took(async () => expect(await reader.read()).toEqual({ added: 1, late: true }))).toBeLessThan(390);
    expect(server.asked).toEqual(['a']);
    expect(await took(async () => expect(await reader.history()).toEqual({ added: 1, late: true }))).toBeGreaterThan(790);
    expect(texts(queue)).toEqual(['new', 'old c']);
    expect(await took(() => reader.history())).toBeGreaterThan(1590);
    server.silent.clear();
    expect(await reader.history()).toEqual({ added: 2, late: false });
    expect(queue.arrivalCount()).toBe(0);
    // The next one gets its turn again.
    part(queue, server.url('d'));
    expect(await reader.read()).toEqual({ added: 1, late: false });
  }, 30_000);

  test('a message that comes on its own and in the history at the same time is there once', async () => {
    const server = historyServer('a');
    const queue = new MessageQueue('whatsapp', ':memory:');
    const [lunch, hidden] = ['120363000000000001@g.us', '900000000001111@lid'];
    const pizza = (participant: string) => ({ key: { remoteJid: lunch, fromMe: false, id: 'P', participant }, messageTimestamp: 1_798_050_000, message: { conversation: 'Pizza?' } });
    server.parts.set('a', { messages: [pizza(hidden)], lidPnMappings: [{ lid: hidden, pn: DANA }] });
    // The name of the group is asked for once, and its answer takes a while.
    let asked = false;
    const reader = arrivalReader(queue, makeDirectory(queue), library(), new AbortController().signal, { history: 100, mostHistory: 800 }, async () => {
      if (asked) return;
      asked = true;
      await Bun.sleep(500);
    });
    part(queue, server.url('a'));
    await reader.read();
    server.silent.clear();
    const { message, ...wire } = pizza(hidden);
    queue.arrive(JSON.stringify({ me, wire }), Buffer.from(JSON.stringify(message)));
    await Promise.all([reader.read(), reader.history()]);
    queue.releaseHeld();
    expect(queue.arrivalCount()).toBe(0);
    expect(texts(queue)).toEqual(['Pizza?']);
  }, 30_000);

  test('an edit and a deletion that come in before the history still name the message they are about', async () => {
    const server = historyServer('a');
    const queue = new MessageQueue('whatsapp', ':memory:');
    server.parts.set('a', { messages: [{ ...said('D', 'Dinner is at seven'), messageTimestamp: 1_797_789_600 }, { ...said('W', 'I bring the wine'), messageTimestamp: 1_797_789_900 }] });
    const reader = arrivalReader(queue, makeDirectory(queue), library(), new AbortController().signal, { history: 100, mostHistory: 800 });
    part(queue, server.url('a'));
    for (const [id, protocolMessage] of [['E', { type: 14, key: { id: 'D' }, editedMessage: { conversation: 'Dinner is at eight' } }], ['R', { type: 0, key: { id: 'W' } }], ['X', { type: 0, key: { id: 'never here' } }]] as const) {
      const { message: _, ...wire } = said(id, '');
      queue.arrive(JSON.stringify({ me, wire }), Buffer.from(JSON.stringify({ protocolMessage })));
    }
    expect(await reader.read()).toEqual({ added: 3, late: true });
    server.silent.clear();
    expect(await reader.history()).toEqual({ added: 2, late: false });
    const lines = queue.waiting(100).filter(({ message }) => message.change).map(({ message }) => messageLines(message, 'UTC', undefined, key => queue.sentAt(key)));
    expect(lines).toEqual([
      expect.stringContaining('_(changed the message of 2026-12-20 6:00 PM to)_ Dinner is at eight'),
      expect.stringContaining('_(deleted the message of 2026-12-20 6:05 PM in the app'),
      expect.stringContaining('_(deleted an earlier message in the app'),
    ]);
  }, 30_000);
});
