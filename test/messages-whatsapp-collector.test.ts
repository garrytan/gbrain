/**
 * WhatsApp's collector as it runs on a server, with the real client library, against a made-up WhatsApp on this machine.
 * The library is an outside package that gbrain downloads when WhatsApp is linked and never ships, so this runs only
 * where it has been fetched: GBRAIN_TEST_WHATSAPP_PACKAGES=<folder of ensurePackages>. See docs/TESTING.md.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { MemoryCollectorStore } from '../src/core/connectors/saving-memory.ts';
import { MessageCollectors, type Pairing } from '../src/core/messages/collectors.ts';
import { holdLock, openQueue } from '../src/core/messages/queue.ts';
import type { ChatMessage } from '../src/core/messages/types.ts';
import { WhatsAppLogin } from '../src/core/messages/whatsapp/login.ts';
import { moveLogin } from '../src/core/messages/whatsapp/move.ts';
import { WHATSAPP_PACKAGES } from '../src/core/messages/whatsapp/package-list.ts';
import { MadeUpWhatsApp, Phone, type Node } from './helpers/made-up-whatsapp.ts';

const packages = process.env.GBRAIN_TEST_WHATSAPP_PACKAGES;
const run = packages ? describe : describe.skip;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const end of cleanups.splice(0).reverse()) await end(); });

const until = async <T>(what: string, check: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) { const value = await check(); if (value) return value; }
  throw new Error(`waited too long for: ${what}`);
};

async function setUp(over: { dieAt?: string; waits?: Record<string, number>; newestVersion?: number[] } = {}) {
  const folder = readdirSync(packages!).find(name => name.startsWith(WHATSAPP_PACKAGES.name))!;
  const b = await import(join(packages!, folder, WHATSAPP_PACKAGES.entry));
  const root = mkdtempSync(join(tmpdir(), 'made-up-whatsapp-'));
  mkdirSync(root, { recursive: true });
  symlinkSync(packages!, join(root, 'packages'));
  const owner = new Phone(b, '15550009999@s.whatsapp.net', '900000000009999@lid', 'Owner');
  const dana = new Phone(b, '15550001111@s.whatsapp.net', '900000000001111@lid', 'Dana');
  const eve = new Phone(b, '15550002222@s.whatsapp.net', '900000000002222@lid', 'Eve');
  const server = new MadeUpWhatsApp(b, owner).start();
  server.people = [owner, dana, eve];
  const secrets = new Map<string, any>();
  const vault = { get: async (id: string) => secrets.get(id) ?? null, commitGrant: async ({ entry }: any) => { secrets.set(entry.id, entry); return entry; }, delete: async (id: string) => secrets.delete(id) };
  const log: string[] = [];
  const make = () => new MessageCollectors({
    root, vault, store: new MemoryCollectorStore(), settings: async () => ({ timezone: 'UTC', groups: 'joined' }), brain: { id: async () => 'made-up', host: true, sources: { has: async () => false, add: async () => {} } }, log: line => log.push(line),
    command: { cmd: [process.execPath, join(import.meta.dir, 'helpers/collector-child.ts')], env: { PATH: process.env.PATH!, HOME: root,
      MADE_UP: JSON.stringify({ connection: { ...server.connection, noiseCertificateRoot: server.connection.noiseCertificateRoot }, waits: { report: 200, first: 50, most: 200, unlink: 3000, ...over.waits }, dieAt: over.dieAt, newestVersion: over.newestVersion, dieFlag: join(root, 'died') }) } },
    times: { save: 3_600_000, first: 3_600_000, restarts: [50, 50, 50, 50, 50, 100], steady: 1000, unlink: 8000, stop: 3000 },
  });
  let collectors = make();
  cleanups.push(async () => { await collectors.stop(); await server.stop(); rmSync(root, { recursive: true, force: true }); });
  const pairing = () => collectors.pairing('whatsapp')!;
  const waiting = () => until('a code', () => (pairing().status === 'failed' ? Promise.reject(new Error(JSON.stringify([pairing(), log]))) : pairing().code));
  const linked = async () => {
    await collectors.startPairing('whatsapp', { method: 'qr' });
    server.scan(await waiting());
    await until('the link', () => { if (pairing().status === 'failed') throw new Error(JSON.stringify([pairing(), log])); return pairing().status === 'connected'; });
  };
  const messages = (): ChatMessage[] => {
    const queue = openQueue('whatsapp', root);
    try { queue.releaseHeld(); return queue.waiting(1000).map(m => m.message); } finally { queue.close(); }
  };
  return { b, root, owner, dana, eve, server, secrets, log, pairing, waiting, linked, messages, get collectors() { return collectors; }, restart: async () => { await collectors.stop(); collectors = make(); collectors.start(); } };
}

/** What a person on the other side could notice, checked apart from the gate's own list. */
function noticed(frames: readonly Node[]): Node[] {
  return frames.filter(({ tag, attrs, content }) => {
    if (tag === 'message') return attrs.category !== 'peer';
    if (tag === 'presence') return attrs.type !== 'unavailable';
    if (tag === 'receipt') return ['read', 'read-self', 'played', 'played-self'].includes(attrs.type ?? '');
    if (tag === 'chatstate' || tag === 'call') return true;
    if (tag !== 'iq' || attrs.type !== 'set') return false;
    if (['status', 'w:profile:picture', 'privacy', 'w:g2', 'blocklist', 'w:biz', 'disappearing_mode'].includes(attrs.xmlns!)) return true;
    return attrs.xmlns === 'w:sync:app:state' && JSON.stringify(content).includes('"patch"');
  });
}

/** Every device of the owner that a stanza names, other than this one. */
const otherDevices = (frames: readonly Node[], own: string): string[] =>
  [...JSON.stringify(frames).matchAll(/"([^"@]+:\d+@[a-z.]+)"/g)].map(m => m[1]!).filter(id => id.split(':')[0] === own.split(':')[0] && id !== own);

describe('the client the collector downloads', () => {
  test('the list names each package once, from npm, with a SHA-512', () => {
    const { packages, patches, bundle } = WHATSAPP_PACKAGES;
    expect(new Set(packages.map(([path]) => path)).size).toBe(packages.length);
    for (const [path, url, sum] of packages) {
      expect(path).toMatch(/^node_modules\//);
      expect(url).toMatch(/^https:\/\/registry\.npmjs\.org\/.+\.tgz$/);
      expect(sum).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    }
    expect(bundle).toBe('node_modules/baileys/lib/index.js');
    expect(patches.map(p => p.file.replace('node_modules/baileys/lib/Socket/', ''))).toEqual(['socket.js', 'messages-recv.js', 'messages-recv.js']);
  });
});

run('WhatsApp collector', () => {
  test('links by QR code, reads chats of every kind, and sends nothing a person could notice', async () => {
    const t = await setUp();
    await t.linked();
    expect((await t.collectors.connection('whatsapp'))).toMatchObject({ state: 'working', account_label: '…9999', problem: null });
    expect(t.server.device.os).toBe('GBrain');

    const lunch = '120363000000000001@g.us';
    t.server.groups.set(lunch, { subject: 'Lunch', people: [t.dana, t.eve, t.owner] });
    await t.server.direct(t.dana, { conversation: 'See you at 3\u2028and bring the key' });
    await t.server.own(t.dana.pn, { extendedTextMessage: { text: 'On my way' } });
    await t.server.group(t.dana, lunch, { conversation: 'Pizza?' });
    await t.server.group(t.eve, lunch, { conversation: 'Yes!' });
    // The same person, now under the hidden ID.
    await t.server.direct(t.dana, { conversation: 'Same chat' }, { from: t.dana.lid, sender_pn: t.dana.pn, addressing_mode: 'lid' });
    const got = await until('five messages', () => { const all = t.messages(); return all.length === 5 ? all : null; });
    const chat = t.dana.pn;
    // Chats are read side by side; within one the order stays.
    got.sort((a, b) => Number(a.group) - Number(b.group));
    expect(got.map(({ chat, direction, sender, senderName, text, group, chatName }) => ({ chat, direction, sender, senderName, text, group, chatName }))).toEqual([
      { chat, direction: 'in', sender: chat, senderName: 'Dana', text: 'See you at 3\u2028and bring the key', group: false, chatName: 'Dana ·1111' },
      { chat, direction: 'out', sender: null, senderName: null, text: 'On my way', group: false, chatName: 'Dana ·1111' },
      { chat, direction: 'in', sender: chat, senderName: 'Dana', text: 'Same chat', group: false, chatName: 'Dana ·1111' },
      { chat: lunch, direction: 'in', sender: chat, senderName: 'Dana', text: 'Pizza?', group: true, chatName: 'Lunch' },
      { chat: lunch, direction: 'in', sender: t.eve.pn, senderName: 'Eve', text: 'Yes!', group: true, chatName: 'Lunch' },
    ]);
    await until('every message to be confirmed', () => t.server.held.size === 0);
    expect(noticed(t.server.frames)).toEqual([]);
    // Nothing readable of the login lies on the disk.
    const file = readFileSync(join(t.root, 'whatsapp', 'queue.sqlite'));
    expect(file.includes('noiseKey')).toBe(false);
    expect(file.includes(t.secrets.get('chat-app-login:whatsapp.default').secret.token)).toBe(false);
  }, 60_000);

  test('links with a code typed on the phone', async () => {
    const t = await setUp();
    await t.collectors.startPairing('whatsapp', { method: 'phone_code', phone: '15550009999' });
    const code = await t.waiting();
    expect(code).toMatch(/^[0-9A-Z]{8}$/);
    expect(t.pairing().code_expires_at).toBeNull();
    await t.server.type(code);
    await until('the link', () => t.pairing().status === 'connected');
    await t.server.direct(t.dana, { conversation: 'Hello' });
    expect((await until('the message', () => t.messages()[0])).text).toBe('Hello');
    expect(noticed(t.server.frames)).toEqual([]);
  }, 60_000);

  test('a code nobody types in time is expired, not a broken connection', async () => {
    const t = await setUp();
    await t.collectors.startPairing('whatsapp', { method: 'phone_code', phone: '15550009999' });
    await t.waiting();
    t.server.drop();
    await until('the end of the link', () => t.pairing().status === 'expired');
    expect(t.pairing().problem).toBeNull();
  }, 60_000);

  for (const dieAt of ['decrypted', 'written', 'full disk', 'committed', 'read']) {
    test(`loses nothing and adds nothing twice when it dies: ${dieAt}`, async () => {
      const t = await setUp({ dieAt });
      await t.linked();
      // Before a confirmation goes out, the message is on the disk.
      const early: string[] = [];
      t.server.onFrame = node => {
        if (node.tag !== 'ack' && node.tag !== 'receipt') return;
        if (!t.server.held.has(node.attrs.id!) || node.attrs.type === 'retry') return;
        const queue = openQueue('whatsapp', t.root);
        const n = queue.db.query<{ n: number }, [string, string]>('SELECT (SELECT count(*) FROM arrivals WHERE raw LIKE ?) + (SELECT count(*) FROM messages WHERE key LIKE ?) AS n').get(`%${node.attrs.id}%`, `%${node.attrs.id}%`)!.n;
        queue.close();
        if (n < 1) early.push(`${node.attrs.id} was confirmed before it was on disk`);
      };
      await t.server.direct(t.dana, { conversation: 'before' });
      await until('the first message', () => t.messages().length === 1);
      await t.server.direct(t.dana, { conversation: 'DIE HERE' });
      await t.server.direct(t.dana, { conversation: 'after' });
      await until('all three', () => t.messages().length === 3 && t.server.held.size === 0).catch(error => { throw new Error(`${error} ${JSON.stringify([t.messages().map(m => m.text), [...t.server.held.keys()], t.log, t.server.frames.slice(-12)])}`); });
      expect(t.messages().map(m => m.text)).toEqual(['before', 'DIE HERE', 'after']);
      expect(early).toEqual([]);
      expect(readFileSync(join(t.root, 'died'), 'utf8')).toBe(dieAt);
      expect(t.server.connections).toBeGreaterThanOrEqual(4);
      // The session still works in both directions of the ratchet.
      await t.server.direct(t.dana, { conversation: 'and on' });
      await until('the next message', () => t.messages().length === 4);
      expect(noticed(t.server.frames)).toEqual([]);
    }, 60_000);
  }

  test('goes on after a lost connection and after a restart of the server', async () => {
    const t = await setUp();
    await t.linked();
    t.server.drop();
    await t.server.direct(t.dana, { conversation: 'one' });
    await until('one', () => t.messages().length === 1);
    await t.collectors.stop();
    await t.server.direct(t.dana, { conversation: 'two' });
    await t.restart();
    await until('two', () => t.messages().length === 2);
    await until('working', async () => (await t.collectors.connection('whatsapp')).state === 'working');
  }, 60_000);

  for (const how of ['silent', '515'] as const) {
    test(`stops coming back to a WhatsApp that ends each connection at once (${how}), says so, and tries again when told`, async () => {
      const t = await setUp({ waits: { first: 20, mostRefused: 80, tries: 6, givenUp: 86_400_000, steady: 1500 } });
      await t.linked();
      await Bun.sleep(1800);
      const before = t.server.connections;
      t.server.hangUp = how;
      t.server.drop();
      await until('needs you', async () => (await t.collectors.connection('whatsapp')).state === 'needs_you');
      expect((await t.collectors.connection('whatsapp')).problem?.code).toBe('turned_away');
      const tried = t.server.connections;
      expect(tried - before).toBeLessThanOrEqual(7);
      await t.server.direct(t.dana, { conversation: 'meanwhile' });
      await Bun.sleep(800);
      expect(t.server.connections).toBe(tried);
      // A restart of the server is no way around it.
      await t.restart();
      await Bun.sleep(1200);
      expect(t.server.connections).toBe(tried);
      expect((await t.collectors.connection('whatsapp')).state).toBe('needs_you');
      t.server.hangUp = null;
      expect(await t.collectors.retry('whatsapp')).toBe(true);
      await until('working', async () => (await t.collectors.connection('whatsapp')).state === 'working');
      await until('the message', () => t.messages().length === 1);
      expect(t.server.connections).toBe(tried + 1);
    }, 60_000);
  }

  test('waits longer each time WhatsApp ends the connection, and a connection that holds ends that', async () => {
    const t = await setUp({ waits: { first: 100, mostRefused: 1600, steady: 700 } });
    await t.linked();
    await Bun.sleep(1000);
    const at: number[] = [];
    const first = t.server.connections;
    t.server.hangUp = 'silent';
    t.server.drop();
    for (let n = 1; n <= 5; n++) { await until(`connection ${n}`, () => t.server.connections >= first + n); at.push(Date.now()); }
    const pauses = at.slice(1).map((time, i) => time - at[i]!);
    for (const [i, least] of [100, 200, 400, 800].entries()) expect(pauses[i]!).toBeGreaterThanOrEqual(least - 30);
    t.server.hangUp = null;
    await until('working again', async () => (await t.collectors.connection('whatsapp')).state === 'working');
    const again = t.server.connections;
    const dropped = Date.now();
    t.server.drop();
    await until('the next one', () => t.server.connections > again);
    expect(Date.now() - dropped).toBeLessThan(700);
  }, 60_000);

  for (const reason of ['401', '402', '403', '406', '411']) {
    test(`stops for good when WhatsApp answers ${reason}, which is about the link or the account, and asks for a new link`, async () => {
      const t = await setUp({ waits: { givenUp: 300 } });
      await t.linked();
      t.server.refuseLogin = reason;
      t.server.drop();
      await until('needs you', async () => (await t.collectors.connection('whatsapp')).state === 'needs_you');
      expect((await t.collectors.connection('whatsapp')).problem?.code).toBe('logged_out');
      const { connections } = t.server;
      await Bun.sleep(700);
      expect(await t.collectors.retry('whatsapp')).toBe(false);
      await t.restart();
      await Bun.sleep(700);
      expect(t.server.connections).toBe(connections);
      expect((await t.collectors.connection('whatsapp')).problem?.code).toBe('logged_out');
    }, 60_000);
  }

  for (const reason of ['407', '409', '500', '503']) {
    test(`keeps the link when WhatsApp answers ${reason}, which says nothing against the account, and looks again after it has stopped`, async () => {
      const t = await setUp({ waits: { first: 20, mostRefused: 40, tries: 4, givenUp: 2500 } });
      await t.linked();
      t.server.refuseLogin = reason;
      t.server.drop();
      await until('needs you', async () => (await t.collectors.connection('whatsapp')).state === 'needs_you');
      expect((await t.collectors.connection('whatsapp')).problem?.code).toBe('turned_away');
      const { connections } = t.server;
      await Bun.sleep(1000);
      expect(t.server.connections).toBe(connections);
      t.server.refuseLogin = null;
      await until('the daily look', () => t.server.loggedIn && t.server.connections === connections + 1);
      await t.server.direct(t.dana, { conversation: 'still linked' });
      await until('the message', () => t.messages().length === 1);
    }, 60_000);
  }

  for (const status of [401, 403]) {
    test(`a ${status} from something in front of WhatsApp, such as a proxy, doesn’t end the link`, async () => {
      const t = await setUp();
      await t.linked();
      t.server.proxySays = status;
      t.server.drop();
      await until('a few tries', () => t.server.turnedBack >= 4);
      expect((await t.collectors.connection('whatsapp')).problem?.code).toBe('service_unreachable');
      t.server.proxySays = null;
      await until('the connection', () => t.server.loggedIn);
      await t.server.direct(t.dana, { conversation: 'still linked' });
      await until('the message', () => t.messages().length === 1);
    }, 60_000);
  }

  test('says so when the phone ended the link, and doesn’t try again', async () => {
    const t = await setUp();
    await t.linked();
    t.server.refuseLogin = '401';
    t.server.drop();
    await until('needs you', async () => (await t.collectors.connection('whatsapp')).state === 'needs_you');
    const over = await t.collectors.connection('whatsapp');
    expect(over.problem?.code).toBe('logged_out');
    // Nothing reports any more, and it is still true a month later.
    expect(Date.parse(over.report_good_until!)).toBeGreaterThan(Date.now() + 30 * 86_400_000);
    const { connections } = t.server;
    await Bun.sleep(600);
    expect(t.server.connections).toBe(connections);
    // Linking again is possible then.
    t.server.refuseLogin = null;
    await t.linked();
    expect((await t.collectors.connection('whatsapp')).state).toBe('working');
  }, 60_000);

  test('ends the link when it is turned off, deletes the login and its key, and keeps what arrived', async () => {
    const t = await setUp();
    await t.linked();
    await t.server.direct(t.dana, { conversation: 'kept' });
    await until('the message', () => t.messages().length === 1);
    const own = t.server.linkedJid!;
    expect(await t.collectors.off('whatsapp')).toBe(true);
    expect(t.server.linkedJid).toBeNull();
    // From the link to its end, only this device is named, and only this one is removed.
    expect(otherDevices(t.server.frames, own)).toEqual([]);
    expect(t.server.frames.filter(f => f.attrs.xmlns === 'md' && f.attrs.type === 'set').flatMap(f => f.content as Node[]).map(({ tag, attrs }) => [tag, attrs.jid])).toEqual([['remove-companion-device', own]]);
    expect((await t.collectors.connection('whatsapp'))).toMatchObject({ state: 'off', unsaved_messages: 1, problem: null });
    expect(t.secrets.size).toBe(0);
    const queue = openQueue('whatsapp', t.root);
    expect(queue.db.query('SELECT count(*) AS n FROM login').get()).toEqual({ n: 0 });
    queue.close();
    expect(t.messages().map(m => m.text)).toEqual(['kept']);
  }, 60_000);

  test('refuses another person’s account at once and stores nothing of it', async () => {
    const t = await setUp();
    await t.linked();
    await t.collectors.off('whatsapp');
    const other = new Phone(t.b, '15550003333@s.whatsapp.net', '900000000003333@lid', 'Other');
    await t.collectors.startPairing('whatsapp', { method: 'qr' });
    const code = await t.waiting();
    t.server.scan(code, other);
    await until('the refusal', () => t.pairing().status === 'failed');
    expect(t.pairing().problem?.code).toBe('other_account');
    expect(t.server.linkedJid).toBeNull();
    expect(t.messages()).toEqual([]);
    expect((await t.collectors.connection('whatsapp')).state).toBe('off');
  }, 60_000);

  for (const linking of ['1', null]) {
    test(`a saved login of another account, from a link that was cut off, collects nothing and is ended (${linking ? 'known to be unfinished' : 'found out by the collector'})`, async () => {
      const t = await setUp();
      await t.linked();
      await t.collectors.stop();
      const queue = openQueue('whatsapp', t.root);
      queue.set('account', '15550003333');
      queue.set('linking', linking);
      const known = () => ({ names: queue.db.query('SELECT * FROM names ORDER BY id').all(), aliases: queue.db.query('SELECT * FROM aliases ORDER BY alias').all() });
      const before = known();
      await t.server.direct(t.dana, { conversation: 'not for this brain' });
      await t.restart();
      await until('the end of the login', () => queue.db.query<{ n: number }, []>('SELECT count(*) AS n FROM login').get()!.n === 0);
      await until('the end of the link', () => t.server.linkedJid === null);
      expect(t.messages()).toEqual([]);
      expect(queue.arrivalCount()).toBe(0);
      expect(known()).toEqual(before);
      queue.close();
    }, 60_000);
  }

  test('lets a code run out, ends a link that is no longer wanted, and refuses a second link', async () => {
    const t = await setUp();
    t.server.refCount = 1;
    const first: Pairing = await t.collectors.startPairing('whatsapp', { method: 'qr' });
    await t.waiting();
    await t.collectors.cancelPairing('whatsapp', 'another');
    expect(t.pairing().id).toBe(first.id);
    await t.collectors.cancelPairing('whatsapp', first.id);
    expect(t.collectors.pairing('whatsapp')).toBeNull();
    await t.linked();
    await expect(t.collectors.startPairing('whatsapp', { method: 'qr' })).rejects.toThrow('linked already');
    expect((await t.collectors.connection('whatsapp')).state).toBe('working');
  }, 60_000);

  test('links and connects with the version WhatsApp offers when the library’s is too old', async () => {
    const t = await setUp({ newestVersion: [2, 3000, 1999999999] });
    t.server.oldestRevision = 1999999999;
    await t.linked();
    await t.restart();
    await t.server.direct(t.dana, { conversation: 'Hello' });
    expect((await until('the message', () => t.messages()[0])).text).toBe('Hello');
    expect((await t.collectors.connection('whatsapp')).state).toBe('working');
  }, 60_000);

  test('says when WhatsApp asks for a passkey', async () => {
    const t = await setUp();
    await t.collectors.startPairing('whatsapp', { method: 'qr' });
    await t.waiting();
    t.server.sendNode({ tag: 'notification', attrs: { from: 's.whatsapp.net', type: 'companion_passkey_request', id: 'p1', t: '1798050000' }, content: [] });
    await until('the answer', () => t.pairing().status === 'failed');
    expect(t.pairing().problem?.code).toBe('passkey_required');
  }, 60_000);

  test('has an edit, a deletion, a message it can’t show and the history the phone sends', async () => {
    const t = await setUp();
    await t.linked();
    const id = await t.server.direct(t.dana, { conversation: 'At 3' });
    const key = { remoteJid: t.dana.pn, fromMe: false, id };
    await t.server.direct(t.dana, { protocolMessage: { key, type: 14, editedMessage: { conversation: 'At 4' } } });
    await t.server.direct(t.dana, { protocolMessage: { key, type: 0 } });
    await t.server.direct(t.dana, { audioMessage: { ptt: true } });
    const all = await until('four', () => { const m = t.messages(); return m.length === 4 ? m : null; });
    expect(all.map(m => [m.text, m.attachments, m.change?.kind ?? null, m.change?.sentAt === all[0]!.sentAt])).toEqual([
      ['At 3', [], null, false], ['At 4', [], 'edited', true], [null, [], 'deleted', true], [null, ['voice note'], null, false]]);
  }, 60_000);

  /** Takes the login out of gbrain and gives it as `useMultiFileAuthState` of 7.0.0-rc14 writes it. */
  function asFolder(t: Awaited<ReturnType<typeof setUp>>) {
    const key = Buffer.from(t.secrets.get('chat-app-login:whatsapp.default').secret.token, 'base64');
    const old = openQueue('whatsapp', t.root);
    const folder = join(t.root, 'auth');
    mkdirSync(folder);
    const write = (name: string, value: unknown) => writeFileSync(join(folder, name.replace(/\//g, '__').replace(/:/g, '-')), JSON.stringify(value, t.b.BufferJSON.replacer));
    const never = (error: unknown): never => { throw error; };
    for (const { type, id, value } of new WhatsAppLogin(old, key, t.b, never).records()) write(type === 'creds' ? 'creds.json' : `${type}-${id}.json`, value);
    old.close();
    rmSync(join(t.root, 'whatsapp'), { recursive: true });
    return { key, folder, write };
  }

  test('a move that is cut off leaves nothing here, and the link stays with the other program', async () => {
    const t = await setUp();
    await t.linked();
    await t.collectors.stop();
    const { key, folder } = asFolder(t);
    const { records } = WhatsAppLogin.prototype;
    try {
      WhatsAppLogin.prototype.records = () => { throw new Error('cut off'); };
      await expect(moveLogin(folder, t.root, key, t.b)).rejects.toThrow('cut off');
    } finally { WhatsAppLogin.prototype.records = records; }
    const queue = openQueue('whatsapp', t.root);
    expect(WhatsAppLogin.exists(queue)).toBe(false);
    await t.restart();
    await Bun.sleep(1500);
    expect(t.server.linkedJid).not.toBeNull();
    // Messages of another account are here: its login stays out.
    queue.set('account', '15550007777');
    queue.close();
    await expect(moveLogin(folder, t.root, key, t.b)).rejects.toThrow('another WhatsApp account');
  }, 60_000);

  test('takes over the login another Baileys program used, record by record, and reads on without a new link', async () => {
    const t = await setUp();
    await t.linked();
    await t.server.direct(t.dana, { conversation: 'Read by the other program' });
    await until('the message', () => t.messages()[0]);
    await t.server.group(t.dana, '120363000000000001@g.us', { conversation: 'Its group' });
    await until('both to be confirmed', () => t.messages().length === 2 && t.server.held.size === 0);
    await t.collectors.stop();

    const { key, folder, write } = asFolder(t);
    write('app-state-sync-key-AAAA/w==.json', { keyData: Buffer.from('made up'), fingerprint: { rawId: 1, currentIndex: 0, deviceIndexes: [0] }, timestamp: '1798000000' });
    write('sender-key-memory-120363000000000001@g.us.json', { 'x:1@lid': true });
    write('tctoken-__index.json', { token: Buffer.from('["1@lid"]') });
    for (let i = 0; i < 500; i++) write(`lid-mapping-9000000${i}_reverse.json`, `1555100${i}`);
    const files = () => Object.fromEntries(readdirSync(folder).sort().map(name => [name, readFileSync(join(folder, name), 'utf8')]));
    const before = files();

    // A file that can't be read: nothing moves.
    write('mystery-1.json', {});
    await expect(moveLogin(folder, t.root, key, t.b)).rejects.toThrow('nothing was moved');
    rmSync(join(folder, 'mystery-1.json'));
    writeFileSync(join(folder, 'pre-key-999999.json'), '{"torn');
    await expect(moveLogin(folder, t.root, key, t.b)).rejects.toThrow();
    rmSync(join(folder, 'pre-key-999999.json'));
    const empty = openQueue('whatsapp', t.root);
    expect(WhatsAppLogin.exists(empty)).toBe(false);
    empty.close();

    expect(await moveLogin(folder, t.root, key, t.b)).toEqual({ records: Object.keys(before).length - 1 });
    expect(files()).toEqual(before);
    await expect(moveLogin(folder, t.root, key, t.b)).rejects.toThrow('already');

    await t.server.direct(t.dana, { conversation: 'Sent while nobody read' });
    await t.restart();
    await until('the message', () => t.messages().some(m => m.text === 'Sent while nobody read'));
    await t.server.group(t.dana, '120363000000000001@g.us', { conversation: 'Same group' });
    await until('the group message', () => t.messages().some(m => m.text === 'Same group'));
    expect((await t.collectors.connection('whatsapp'))).toMatchObject({ state: 'working', account_label: '…9999' });
    expect(t.messages().map(m => m.text).sort()).toEqual(['Same group', 'Sent while nobody read']);
    await Bun.sleep(1500);
    expect(noticed(t.server.frames)).toEqual([]);
  }, 60_000);

  /** Lets the login run on after a copy, with new keys of every kind, then puts the copy back. */
  async function restored(over: Parameters<typeof setUp>[0] = {}) {
    const t = await setUp(over);
    const lunch = '120363000000000001@g.us';
    t.server.groups.set(lunch, { subject: 'Lunch', people: [t.dana, t.eve, t.owner] });
    await t.linked();
    await t.server.direct(t.dana, { conversation: 'before the copy' });
    await until('the message', () => t.messages().length === 1 && t.server.held.size === 0);
    await t.collectors.stop();
    cpSync(join(t.root, 'whatsapp'), join(t.root, 'copy'), { recursive: true });
    const connections = t.server.connections;
    await t.restart();
    await until('the connection', () => t.server.connections > connections && t.server.loggedIn);
    // New one-time keys that the copy doesn't have.
    t.server.device.preKeys.length = 0;
    t.server.sendNode({ tag: 'notification', attrs: { id: 'low-1', from: '@s.whatsapp.net', type: 'encrypt', t: '1798000000' }, content: [{ tag: 'count', attrs: { value: '0' } }] });
    await until('new keys', () => t.server.device.preKeys.length > 0);
    await t.server.direct(t.dana, { conversation: 'after the copy 1' });
    await t.server.direct(t.eve, { conversation: 'after the copy 2' });
    await t.server.group(t.eve, lunch, { conversation: 'after the copy 3' });
    await until('three more', () => t.messages().length === 4 && t.server.held.size === 0);
    await t.collectors.stop();
    rmSync(join(t.root, 'whatsapp'), { recursive: true });
    cpSync(join(t.root, 'copy'), join(t.root, 'whatsapp'), { recursive: true });
    expect(t.server.askedAgain).toEqual([]);
    return { ...t, t, lunch };
  }

  test('a login restored from an old copy reads on: what it can’t decrypt is sent again', async () => {
    const { t, lunch } = await restored();
    await t.server.direct(t.dana, { conversation: 'a known chat' });
    await t.server.direct(t.eve, { conversation: 'a chat begun after the copy' });
    await t.server.group(t.eve, lunch, { conversation: 'a group key given after the copy' }, false);
    await t.restart();
    await until('all three', () => t.messages().length === 4);
    expect(t.messages().map(m => m.text).sort()).toEqual(['a chat begun after the copy', 'a group key given after the copy', 'a known chat', 'before the copy']);
    expect(t.server.askedAgain.length).toBeGreaterThan(0);
    expect((await t.collectors.connection('whatsapp'))).toMatchObject({ state: 'working', problem: null });
    expect(noticed(t.server.frames)).toEqual([]);
  }, 60_000);

  test('says so when nothing can be decrypted, asks for a new link when that lasts, and recovers by itself', async () => {
    const { t } = await restored({ waits: { unreadable: 300, outdated: 3000 } });
    t.server.resend = false;
    const problem = async () => (await t.collectors.connection('whatsapp'));
    await t.server.direct(t.eve, { conversation: 'one' });
    await t.restart();
    await until('failing', async () => (await problem()).state === 'failing' && (await problem()).problem?.code === 'cannot_decrypt');
    await Bun.sleep(3500);
    // One message is no reason to link again.
    expect((await problem()).state).toBe('failing');
    await t.server.direct(t.eve, { conversation: 'two' });
    await t.server.direct(t.eve, { conversation: 'three' });
    await until('a new link', async () => (await problem()).state === 'needs_you' && (await problem()).problem?.code === 'login_outdated');
    expect(t.messages().map(m => m.text)).toEqual(['before the copy']);
    t.server.resend = true;
    await t.server.direct(t.eve, { conversation: 'four' });
    await until('the message', () => t.messages().some(m => m.text === 'four'));
    await until('working', async () => (await problem()).state === 'working');
  }, 60_000);

  test('a bot’s answer, which comes unencrypted, is on disk before WhatsApp hears that it arrived', async () => {
    const t = await setUp({ dieAt: 'before receive' });
    await t.linked();
    const { connections } = t.server;
    const id = t.server.id();
    t.server.deliver({ tag: 'message', attrs: { id, from: '900000000001234@bot', t: '1798050000', type: 'text' }, content: [{ tag: 'plaintext', attrs: {}, content: t.b.proto.Message.encode({ conversation: 'DIE HERE' }).finish() }] });
    await until('the restart', () => t.server.connections > connections && t.server.loggedIn);
    expect(readFileSync(join(t.root, 'died'), 'utf8')).toBe('before receive');
    await until('the answer', () => t.messages().some(m => m.text === 'DIE HERE'));
    await t.server.direct(t.dana, { conversation: 'after' });
    await until('the next message', () => t.messages().some(m => m.text === 'after'));
    expect(t.messages().map(m => m.text).sort()).toEqual(['DIE HERE', 'after']);
    await until('both to be confirmed', () => t.server.held.size === 0);
  }, 60_000);

  test('an answer of Meta AI, sealed with the question’s own key, is on disk before WhatsApp hears that it arrived', async () => {
    const t = await setUp({ dieAt: 'before receive' });
    await t.linked();
    const bot = '867051314767696@bot';
    const lunch = '120363000000000001@g.us';
    t.server.groups.set(lunch, { subject: 'Lunch', people: [t.dana, t.owner] });
    const secret = Buffer.alloc(32, 5);
    const question = await t.server.group(t.owner, lunch, { conversation: '@Meta AI What is a bike?', messageContextInfo: { messageSecret: secret } });
    await until('the question', () => t.messages().length === 1 && t.server.held.size === 0);
    const early: string[] = [];
    const answer = t.server.id();
    t.server.onFrame = node => {
      if (node.tag !== 'receipt' || node.attrs.id !== answer) return;
      const queue = openQueue('whatsapp', t.root);
      if (!queue.db.query('SELECT 1 FROM arrivals WHERE raw LIKE ?1 UNION SELECT 1 FROM messages WHERE key LIKE ?1').get(`%${answer}%`)) early.push(answer);
      queue.close();
    };
    const iv = Buffer.alloc(12, 6);
    const encPayload = t.b.messageSecretCrypto.encryptBotMessage(t.b.proto.Message.encode({ conversation: 'DIE HERE' }).finish(), secret, iv, { msgId: answer, targetSender: t.owner.lid, botJid: bot });
    const { connections } = t.server;
    t.server.deliver({ tag: 'message', attrs: { id: answer, from: lunch, participant: bot, t: '1798050000', type: 'text' }, content: [{ tag: 'meta', attrs: { target_id: question } }, { tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: t.b.proto.MessageSecretMessage.encode({ version: 1, encIv: iv, encPayload }).finish() }] });
    await until('the restart', () => t.server.connections > connections && t.server.loggedIn);
    await until('the answer', () => t.messages().some(m => m.text === 'DIE HERE'));
    expect(t.messages().map(m => [m.text, m.chat, m.direction]).sort()).toEqual([['@Meta AI What is a bike?', lunch, 'out'], ['DIE HERE', lunch, 'in']]);
    expect(early).toEqual([]);
  }, 60_000);

  test('a message it could not read and the owner’s phone hands over leaves no line that it is missing', async () => {
    const t = await setUp({ waits: { unread: 1000 } });
    await t.linked();
    const id = t.server.id();
    t.server.deliver({ tag: 'message', attrs: { id, from: t.dana.pn, t: '1798050000', type: 'text' }, content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.alloc(40) }] });
    const webMessageInfoBytes = t.b.proto.WebMessageInfo.encode({ key: { remoteJid: t.dana.pn, fromMe: false, id }, message: { conversation: 'The lease ends in March' }, messageTimestamp: 1798050000 }).finish();
    await t.server.peer({ protocolMessage: { type: 17, peerDataOperationRequestResponseMessage: { peerDataOperationResult: [{ placeholderMessageResendResponse: { webMessageInfoBytes } }] } } });
    await until('the message', () => t.messages().length === 1);
    await Bun.sleep(2500);
    expect(t.messages().map(m => [m.text, m.attachments])).toEqual([['The lease ends in March', []]]);
  }, 60_000);

  test('a history that comes newest first keeps the order of messages of one second', async () => {
    const t = await setUp();
    await t.linked();
    const said = (text: string, at: number) => ({ message: { key: { remoteJid: t.dana.pn, fromMe: false, id: t.server.id() }, message: { conversation: text }, messageTimestamp: at } });
    const history = t.b.proto.HistorySync.encode({ syncType: 0, conversations: [{ id: t.dana.pn, messages: [said('third', 1798050060), said('second', 1798050000), said('first', 1798050000)] }] }).finish();
    await t.server.peer({ protocolMessage: { type: 5, historySyncNotification: { syncType: 0, initialHistBootstrapInlinePayload: deflateSync(history) } } });
    await until('three', () => t.messages().length === 3);
    expect(t.messages().map(m => m.text)).toEqual(['first', 'second', 'third']);
  }, 60_000);

  test('an answer to a question this device never saw leaves a line in its chat, and the question stays out of the chat with himself', async () => {
    const t = await setUp({ waits: { unread: 500 } });
    await t.linked();
    const bot = '867051314767696@bot';
    await t.server.own(bot, { conversation: 'What is a bike?' });
    t.server.deliver({ tag: 'message', attrs: { id: t.server.id(), from: bot, t: '1798050000', type: 'text' }, content: [{ tag: 'meta', attrs: { target_id: 'UNKNOWN' } }, { tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: t.b.proto.MessageSecretMessage.encode({ version: 1, encIv: Buffer.alloc(12), encPayload: Buffer.alloc(40) }).finish() }] });
    await until('both', () => t.messages().length === 2);
    expect(t.messages().map(m => [m.chat, m.direction, m.text, m.attachments])).toEqual([[bot, 'out', 'What is a bike?', []], [bot, 'in', null, ['a message WhatsApp could not decrypt']]]);
  }, 60_000);

  test('a group message that can’t be decrypted counts as one, also when the key that came with it can', async () => {
    const t = await setUp({ waits: { unreadable: 300 } });
    await t.linked();
    t.server.resend = false;
    const lunch = '120363000000000001@g.us';
    t.server.groups.set(lunch, { subject: 'Lunch', people: [t.dana, t.owner] });
    const [key, message] = await t.dana.sealForGroup(t.server.device, lunch, { conversation: 'lost' });
    const sealed = Buffer.from(message!.content as Uint8Array);
    sealed[sealed.length - 1]! ^= 1;
    t.server.deliver({ tag: 'message', attrs: { id: t.server.id(), from: lunch, participant: t.dana.lid, participant_pn: t.dana.pn, addressing_mode: 'lid', t: '1798050000', type: 'text' }, content: [key!, { ...message!, content: sealed }] });
    await until('failing', async () => (await t.collectors.connection('whatsapp')).problem?.code === 'cannot_decrypt');
  }, 60_000);

  test('what the owner sends to his broadcast list stays there, and what somebody sends to his own goes to the chat with him', async () => {
    const t = await setUp();
    await t.linked();
    const list = '1700000000@broadcast';
    await t.server.direct(t.owner, { conversation: 'To all' }, { from: list, participant: t.owner.pn });
    await t.server.direct(t.dana, { conversation: 'From Dana’s list' }, { from: '1700000001@broadcast', participant: t.dana.pn });
    const history = t.b.proto.HistorySync.encode({ syncType: 0, conversations: [{ id: list, messages: [{ message: { key: { remoteJid: list, fromMe: true, id: t.server.id() }, message: { conversation: 'To all, earlier' }, messageTimestamp: 1798050000 } }] }] }).finish();
    await t.server.peer({ protocolMessage: { type: 5, historySyncNotification: { syncType: 0, initialHistBootstrapInlinePayload: deflateSync(history) } } });
    const all = await until('three', () => { const m = t.messages(); return m.length === 3 ? m : null; });
    expect(Object.fromEntries(all.map(m => [m.text, [m.chat, m.direction, m.sender]]))).toEqual({ 'From Dana’s list': [t.dana.pn, 'in', t.dana.pn], 'To all': [list, 'out', null], 'To all, earlier': [list, 'out', null] });
  }, 60_000);

  test('a message that waited to be read while WhatsApp was linked again is still the owner’s', async () => {
    const t = await setUp();
    const lunch = '120363000000000001@g.us';
    const stanza = { tag: 'message', attrs: { id: t.server.id(), from: lunch, participant: t.owner.lid, participant_pn: t.owner.pn, addressing_mode: 'lid', t: '1798050000', type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' } }] };
    const queue = openQueue('whatsapp', t.root);
    queue.set('account', t.owner.pn.split('@')[0]!);
    queue.arrive(JSON.stringify({ stanza, me: { id: t.owner.pn, lid: t.owner.lid } }), t.b.encodeWAMessage({ conversation: 'From my phone' }));
    queue.close();
    await t.linked();
    await until('the message', () => t.messages().length === 1);
    expect(t.messages().map(m => [m.text, m.direction, m.sender])).toEqual([['From my phone', 'out', null]]);
  }, 60_000);

  test('what was left unread when the link ended is read without a login and without a connection', async () => {
    const t = await setUp();
    await t.linked();
    const queue = openQueue('whatsapp', t.root);
    await t.collectors.off('whatsapp');
    const stanza = { tag: 'message', attrs: { id: t.server.id(), from: t.dana.lid, sender_pn: t.dana.pn, t: '1798050000', type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'msg' } }] };
    queue.arrive(JSON.stringify({ stanza, me: { id: t.owner.pn, lid: t.owner.lid } }), t.b.encodeWAMessage({ conversation: 'Kept' }));
    queue.db.query("UPDATE arrivals SET error='no network'").run();
    const runs = () => queue.db.query('SELECT count(*) AS n FROM runs').get();
    const before = runs();
    await t.restart();
    await until('the message', () => t.messages().length === 1);
    expect(t.messages().map(m => [m.text, m.direction, m.sender])).toEqual([['Kept', 'in', t.dana.pn]]);
    expect(queue.arrivalCount()).toBe(0);
    expect(runs()).toEqual(before);
    expect((await t.collectors.connection('whatsapp')).state).toBe('off');
    queue.close();
  }, 60_000);

  test('no second collector can start while one works, however long ago it began', async () => {
    const t = await setUp({ dieAt: 'never' });
    await t.linked();
    await Bun.sleep(500);
    await t.server.direct(t.dana, { conversation: 'still here' });
    await until('the message', () => t.messages().length === 1);
    expect(holdLock(join(t.root, 'whatsapp'), 'collector')).toBeNull();
  }, 60_000);
});
