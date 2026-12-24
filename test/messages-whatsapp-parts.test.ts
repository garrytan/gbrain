/** WhatsApp's own parts without its library (GST-7281): what may be sent, the saved login, the download, and what a message says. */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chatOf } from '../src/commands/messages.ts';
import { Outbox, TAKE_WITHIN_MS } from '../src/core/messages/outbox.ts';
import { ensurePackages, type PackageSet } from '../src/core/messages/packages.ts';
import { MessageQueue } from '../src/core/messages/queue.ts';
import { refuseFrame, type Frame } from '../src/core/messages/whatsapp/gate.ts';
import { linkedTo, openWith, sealWith, WhatsAppLogin, type BaileysLogin } from '../src/core/messages/whatsapp/login.ts';
import { importRaw, readSent } from '../src/core/messages/whatsapp/move.ts';
import { contentOf, type BaileysRead } from '../src/core/messages/whatsapp/read.ts';

describe('what may be sent to WhatsApp', () => {
  const own = ['15550009999:7@s.whatsapp.net', '900000000009999:7@lid'];
  const sent = (tag: string, attrs: Frame['attrs'] = {}, content?: unknown) => refuseFrame({ tag, attrs, content }, own) === null;

  test('nothing another person could notice', () => {
    const refused: Array<[string, Frame['attrs'], unknown?]> = [
      ['message', { to: '15550001111@s.whatsapp.net', type: 'text' }], ['message', { to: '15550001111@s.whatsapp.net', category: 'peer' }], ['message', { to: '120363000000000001@g.us' }],
      ['message', { to: '155500099990@s.whatsapp.net', category: 'peer' }], ['message', { to: '15550009999@g.us', category: 'peer' }],
      ['presence', {}], ['presence', { name: 'Owner' }], ['presence', { type: 'available' }], ['presence', { type: 'subscribe', to: '15550001111@s.whatsapp.net' }],
      ['chatstate', { to: '15550001111@s.whatsapp.net' }, [{ tag: 'composing', attrs: {} }]], ['call', { to: '15550001111@s.whatsapp.net' }],
      ['receipt', { type: 'read' }], ['receipt', { type: 'read-self' }], ['receipt', { type: 'played' }], ['receipt', { type: 'played-self' }], ['receipt', { type: 'something-new' }],
      ['iq', { type: 'set', xmlns: 'status' }], ['iq', { type: 'set', xmlns: 'w:profile:picture' }], ['iq', { type: 'set', xmlns: 'privacy' }], ['iq', { type: 'set', xmlns: 'blocklist' }],
      ['iq', { type: 'set', xmlns: 'w:g2' }], ['iq', { type: 'get', xmlns: 'w:mex' }], ['iq', { type: 'set' }], ['iq', { type: 'set', xmlns: 'toString' }],
      ['iq', { type: 'set', xmlns: 'w:sync:app:state' }, [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: {}, content: [{ tag: 'patch', attrs: {} }] }] }]],
      ['iq', { type: 'set', xmlns: 'md' }, [{ tag: 'other', attrs: {} }]], ['something-new', {}],
    ];
    for (const [tag, attrs, content] of refused) expect([tag, attrs, sent(tag, attrs, content)]).toEqual([tag, attrs, false]);
  });

  test('creating exactly the group he asked for, and no other request about groups', () => {
    const [dana, eve] = ['15550001111@s.whatsapp.net', '15550002222@s.whatsapp.net'];
    const person = (jid: string, over = {}) => ({ tag: 'participant', attrs: { jid }, ...over });
    const frame = (parts: unknown, attrs: Frame['attrs'] = {}) => ({ tag: 'iq', attrs: { type: 'set', xmlns: 'w:g2', to: '@g.us', id: '1', ...attrs }, content: parts });
    const create = (people: unknown, subject = 'Trip', tag = 'create') => ({ tag, attrs: { subject, key: 'k' }, content: people });
    const passes = (f: Frame, wanted: { name: string; members: string[] } | null = { name: 'Trip', members: [dana, eve] }) => refuseFrame(f, own, () => false, wanted) === null;
    const right = [person(dana), person(eve)];
    expect(passes(frame([create(right)]))).toBe(true);
    expect(passes(frame([create(right)]), null)).toBe(false);
    for (const wrong of [frame([create([person(dana)])]), frame([create([person(dana), person(dana)])]), frame([create([...right, person('15550003333@s.whatsapp.net')])]), frame([create(right, 'Other')]), frame([create(right), create(right)]),
      frame([create(right), { tag: 'leave', attrs: {} }]), frame([create(right, 'Trip', 'subject')]), frame([create(right)], { to: '120363000000000001@g.us' }), frame([create([person(dana), { ...person(eve), tag: 'add' }])]),
      frame([create([person(dana), person(eve, { content: [{ tag: 'x', attrs: {} }] })])]), frame(undefined)]) expect([JSON.stringify(wrong), passes(wrong as Frame)]).toEqual([JSON.stringify(wrong), false]);
  });

  test('a message of the owner’s, by its ID and only to whom he sends it, and no other', () => {
    const dana = '15550001111@s.whatsapp.net';
    const mine = (frame: Frame) => refuseFrame(frame, own, (id, to) => id === '3EB0MINE' && to === dana) === null;
    const to = (attrs: Frame['attrs']) => mine({ tag: 'message', attrs: { id: '3EB0MINE', type: 'text', ...attrs } });
    // The second is a copy for the owner's own phone.
    expect([to({ to: dana }), to({ to: '15550009999:0@s.whatsapp.net', recipient: dana })]).toEqual([true, true]);
    expect([to({ to: '15550002222@s.whatsapp.net' }), to({ to: '15550002222@s.whatsapp.net', recipient: dana }), to({ to: '15550009999:0@s.whatsapp.net', recipient: '15550002222@s.whatsapp.net' }), to({ to: '15550009999:0@s.whatsapp.net' }), to({})]).toEqual([false, false, false, false, false]);
    expect(mine({ tag: 'message', attrs: { id: '3EB0MINE', to: '15550001111@s.whatsapp.net', type: 'text' } })).toBe(true);
    for (const attrs of [{ id: '3EB0OTHER', to: '15550001111@s.whatsapp.net' }, { to: '15550001111@s.whatsapp.net' }]) expect(mine({ tag: 'message', attrs })).toBe(false);
    expect(mine({ tag: 'chatstate', attrs: { id: '3EB0MINE' } })).toBe(false);
  });

  test('what a linked device needs to receive', () => {
    const allowed: Array<[string, Frame['attrs'], unknown?]> = [
      ['ack', { class: 'message' }], ['receipt', {}], ['receipt', { type: 'inactive' }], ['receipt', { type: 'retry' }], ['presence', { type: 'unavailable' }],
      ['message', { to: '15550009999@s.whatsapp.net', category: 'peer' }], ['iq', { type: 'get', xmlns: 'w:p' }], ['iq', { type: 'set', xmlns: 'encrypt' }], ['iq', { type: 'result' }],
      ['iq', { type: 'set', xmlns: 'md' }, [{ tag: 'remove-companion-device', attrs: {} }]], ['iq', { type: 'set', xmlns: 'w:sync:app:state' }, [{ tag: 'sync', attrs: {} }]], ['ib', {}],
    ];
    for (const [tag, attrs, content] of allowed) expect([tag, attrs, sent(tag, attrs, content)]).toEqual([tag, attrs, true]);
  });
});

const baileys: BaileysLogin = {
  BufferJSON: {
    replacer: (_k, value: any) => (value?.type === 'Buffer' ? { type: 'Buffer', data: Buffer.from(value.data).toString('base64') } : value),
    reviver: (_k, value: any) => (value?.type === 'Buffer' ? Buffer.from(value.data, 'base64') : value),
  },
  initAuthCreds: () => ({ fresh: true }),
  proto: { Message: { AppStateSyncKeyData: { fromObject: value => value } } },
};
const never = (error: unknown): never => { throw error; };

describe('the saved login', () => {
  const key = new Uint8Array(32).fill(7);
  const open = (queue: MessageQueue, k = key, fail = never) => new WhatsAppLogin(queue, k, baileys, fail);

  test('is unreadable on disk, bound to its place, and refused with another key', () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    const login = open(queue);
    login.creds.noiseKey = Buffer.from('made-up secret');
    login.saveCreds();
    expect(open(queue).creds.noiseKey).toEqual(Buffer.from('made-up secret'));
    const { value } = queue.db.query<{ value: Uint8Array }, []>('SELECT value FROM login').get()!;
    expect(Buffer.from(value).includes('made-up')).toBe(false);
    expect(() => open(queue, new Uint8Array(32).fill(8))).toThrow();
    expect(WhatsAppLogin.exists(queue)).toBe(true);
    const sealed = sealWith(key, 'session/a', 'x');
    expect(openWith(key, 'session/a', sealed)).toBe('x');
    expect(() => openWith(key, 'session/b', sealed)).toThrow();
  });

  test('gives back the keys of a decryption whose message did not reach the disk, and only of that one', async () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    const login = open(queue);
    await login.keys.set({ session: { a: 1, b: 1, c: 1 }, 'pre-key': { '5': 'used once' } });
    await login.decrypting(async () => { await login.keys.set({ session: { a: 2 } }); return new Uint8Array(); }, () => {});
    // The process dies before this one is on disk: nothing after the decryption runs.
    void login.decrypting(async () => { await login.keys.set({ session: { b: 2 }, 'pre-key': { '5': null as unknown } }); await login.keys.set({ session: { b: 3, d: 1 } }); return new Promise<Uint8Array>(() => {}); }, () => {});
    await login.keys.set({ session: { c: 2 } });
    await Bun.sleep(1);
    expect([login.read('session', 'b'), login.read('session', 'd')]).toEqual([3, 1]);
    const after = open(queue);
    expect(await after.keys.get('session', ['a', 'b', 'c', 'd'])).toEqual({ a: 2, b: 1, c: 2 });
    expect(await after.keys.get('pre-key', ['5'])).toEqual({ '5': 'used once' });
  });

  test('nobody builds on the keys of a decryption that could still be undone', async () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    const login = open(queue);
    await login.keys.set({ session: { dana: 'S0' } });
    const changed = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const first = login.decrypting(async () => { await login.keys.set({ session: { dana: 'S1' }, 'lid-mapping': { x: 'y' } }); changed.resolve(); await goOn.promise; return new Uint8Array(); }, () => {});
    await changed.promise;
    // The process dies here: a send and the next message of the same person have changed nothing yet.
    const order: string[] = [];
    const send = (async () => { const { dana } = await login.keys.get('session', ['dana']); order.push(`send reads ${dana}`); await login.keys.set({ session: { dana: 'S2' } }); })();
    const next = login.decrypting(async () => { await login.keys.set({ session: { dana: 'S3' } }); return new Uint8Array(); }, () => {});
    expect(await login.keys.get('lid-mapping', ['x'])).toEqual({ x: 'y' });
    await Bun.sleep(5);
    const died = new MessageQueue('whatsapp', ':memory:');
    const copy = (table: string) => { for (const row of queue.db.query<Record<string, any>, []>(`SELECT * FROM ${table}`).all()) died.db.query(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row)); };
    open(died);
    copy('login'); copy('undo');
    expect(order).toEqual([]);
    expect(await open(died).keys.get('session', ['dana'])).toEqual({ dana: 'S0' });
    goOn.resolve();
    await Promise.all([first, send, next]);
    expect(order).toHaveLength(1);
    expect(['S2', 'S3']).toContain(login.read('session', 'dana') as string);
    expect(open(queue).read('session', 'dana')).toBe(login.read('session', 'dana'));
  });

  test('a message that can’t be put on disk ends the process before its text goes on', async () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    const login = open(queue, key, () => { throw new Error('ended'); });
    await login.keys.set({ session: { a: 1 } });
    await expect(login.decrypting(async () => { await login.keys.set({ session: { a: 2 } }); return new Uint8Array(); }, () => { queue.arrive('{}', null); throw new Error('disk is full'); })).rejects.toThrow('ended');
    expect(queue.unsavedCount()).toBe(0);
    expect(await open(queue).keys.get('session', ['a'])).toEqual({ a: 1 });
  });

  test('forget deletes the login and keeps what arrived', async () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    const login = open(queue);
    login.saveCreds();
    await login.keys.set({ session: { a: 1 } });
    queue.arrive('{"stanza":{}}', null);
    WhatsAppLogin.forget(queue);
    expect(WhatsAppLogin.exists(queue)).toBe(false);
    expect([...open(queue).records()]).toEqual([]);
    expect(queue.unsavedCount()).toBe(1);
  });
});

describe('what arrived and can’t be read', () => {
  test('stays, is counted and shown, does not stop the ones after it, and is read once it can be', async () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    for (const raw of ['a', 'bad', 'c']) queue.arrive(raw, null, 1_700_000_000_000);
    let broken = true;
    const read = ({ raw }: { raw: string }) => { if (raw === 'bad' && broken) throw new Error('no network'); return [{ key: raw, chat: 'x', chatName: null, group: false, sentAt: '2026-12-20T18:00:00Z', direction: 'in' as const, sender: 'x', senderName: null, text: raw, attachments: [] }]; };
    expect(await queue.readArrivals(read)).toEqual({ added: 2, unread: 1 });
    expect(queue.unsavedCount()).toBe(3);
    expect(queue.saveProblem()).toMatchObject({ code: 'unread_arrival', since: 1_700_000_000_000 });
    broken = false;
    expect(await queue.readArrivals(read)).toEqual({ added: 0, unread: 0 });
    expect(await queue.readArrivals(read, { retry: true })).toEqual({ added: 1, unread: 0 });
    expect(queue.saveProblem()).toBeNull();
  });
});

function archive(files: Record<string, string>, type = '0'): Uint8Array {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const head = Buffer.alloc(512);
    head.write(name, 0); head.write(Buffer.byteLength(text).toString(8).padStart(11, '0'), 124); head.write(type, 156);
    const body = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512); body.write(text);
    blocks.push(head, body);
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
const integrity = (bytes: Uint8Array) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

describe('the download of the client', () => {
  const good = archive({ 'package/index.js': 'a();\nb();\n' });
  const set = (over: Partial<PackageSet> = {}): PackageSet => ({ name: 'made-up-1.0.0', entry: 'node_modules/x/index.js', packages: [['node_modules/x', 'https://example.com/x.tgz', integrity(good)]], patches: [{ file: 'node_modules/x/index.js', find: 'a();', replace: 'c();' }], ...over });
  const inFolder = async (run: (root: string) => Promise<void>) => { const root = mkdtempSync(join(tmpdir(), 'gbrain-packages-')); try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); } };

  test('unpacks a file that is the expected one, changes it as written, and downloads it once', () => inFolder(async root => {
    let fetched = 0;
    const get = async () => { fetched++; return good; };
    const folder = await ensurePackages(set(), root, get);
    expect(readFileSync(join(folder, 'node_modules/x/index.js'), 'utf8')).toBe('c();\nb();\n');
    expect(await ensurePackages(set(), root, get)).toBe(folder);
    expect(fetched).toBe(1);
    // Another patch is another folder, never the old one with the old code.
    expect(await ensurePackages(set({ patches: [] }), root, get)).not.toBe(folder);
  }));

  test('leaves nothing behind when a file, a path or the code to change is another one', () => inFolder(async root => {
    const bad: Array<[Uint8Array, Partial<PackageSet>, string]> = [
      [archive({ 'package/index.js': 'evil' }), {}, 'checksum'],
      [archive({ 'package/../../outside.js': 'x' }), {}, 'unsafe path'],
      [archive({ 'package/link': '' }, '2'), {}, 'link or device'],
      [good, { patches: [{ file: 'node_modules/x/index.js', find: 'gone();', replace: '' }] }, 'does not look as expected'],
      [good, { patches: [{ file: 'node_modules/x/index.js', find: '();', replace: '' }] }, 'does not look as expected'],
    ];
    for (const [bytes, over, message] of bad) {
      const packages: PackageSet['packages'] = [['node_modules/x', 'https://example.com/x.tgz', message === 'checksum' ? integrity(good) : integrity(bytes)]];
      await expect(ensurePackages(set({ packages, ...over }), root, async () => bytes)).rejects.toThrow(message);
      expect(readdirSync(root)).toEqual([]);
      expect(existsSync(join(root, '..', 'outside.js'))).toBe(false);
    }
  }));
});

describe('what a message says', () => {
  const lib = { normalizeMessageContent: (m: any) => m } as unknown as BaileysRead;
  const says = (message: Record<string, any>) => contentOf(message, lib);
  test('each kind has words, an unknown one is named, and only housekeeping has none', () => {
    expect(says({ conversation: 'hi' })).toEqual({ text: 'hi', attachments: [] });
    expect(says({ imageMessage: { caption: 'us' } })).toEqual({ text: 'us', attachments: ['photo'] });
    expect(says({ audioMessage: { ptt: true } })).toEqual({ text: null, attachments: ['voice note'] });
    expect(says({ documentMessage: { fileName: 'plan.pdf' } })).toEqual({ text: null, attachments: ['document: plan.pdf'] });
    expect(says({ reactionMessage: { text: '👍' } })).toEqual({ text: 'reacted with 👍', attachments: [] });
    expect(says({ pollCreationMessageV3: { name: 'When?', options: [{ optionName: '3' }] } })).toEqual({ text: 'Poll: When?\n- 3', attachments: [] });
    expect(says({ brandNewMessage: {} })!.attachments[0]).toContain('brandNew');
    expect(says({ protocolMessage: {} })).toBeNull();
    expect(says({ messageContextInfo: {}, senderKeyDistributionMessage: {} })).toBeNull();
    expect(says({ messageContextInfo: {}, conversation: 'hi' })).toEqual({ text: 'hi', attachments: [] });
  });

  test('spaces and blank lines stay as they were written', () => {
    expect(says({ extendedTextMessage: { text: '    return 1\n' } })!.text).toBe('    return 1\n');
    expect(says({ imageMessage: { caption: '  examples\n' } })!.text).toBe('  examples\n');
    expect(says({ extendedTextMessage: { text: '' } })!.text).toBeNull();
  });

  test('every word of a message with buttons, a list or an unknown kind is kept, and nothing of the one it answers', () => {
    const contextInfo = { quotedMessage: { conversation: 'somebody else’s words' } };
    const image = { caption: 'Picture', url: 'https://example.com/x', mimetype: 'image/jpeg' };
    expect(says({ interactiveMessage: { header: { imageMessage: image, hasMediaAttachment: true }, body: { text: '  Please bring the bike' }, footer: { text: '3pm' }, contextInfo,
      nativeFlowMessage: { buttons: [{ name: 'quick_reply', buttonParamsJson: '{"display_text":"Yes","id":"1"}' }] } } })).toEqual({ text: 'Picture\n  Please bring the bike\n3pm\nYes', attachments: ['photo'] });
    expect(says({ buttonsMessage: { contentText: 'Coming?', footerText: 'Lunch', buttons: [{ buttonId: 'b1', buttonText: { displayText: 'Yes' }, type: 1 }], imageMessage: image } })).toEqual({ text: 'Coming?\nLunch\nYes\nPicture', attachments: ['photo'] });
    expect(says({ templateMessage: { hydratedTemplate: { documentMessage: { fileName: 'plan.pdf' }, hydratedContentText: 'Your plan', hydratedFooterText: 'Bye' } } })).toEqual({ text: 'plan.pdf\nYour plan\nBye', attachments: ['document'] });
    expect(says({ listMessage: { title: 'Menu', description: 'Pick', buttonText: 'Open', sections: [{ title: 'Pizza', rows: [{ title: 'Large', description: 'for two', rowId: 'r1' }] }] } })!.text).toBe('Menu\nPick\nOpen\nPizza\nLarge\nfor two');
    expect(says({ interactiveMessage: { body: { text: 'Hi' }, nativeFlowMessage: { buttons: [{ name: 'x', buttonParamsJson: '{"toString":{"a":1},"display_text":"Go"}' }] } } })).toEqual({ text: 'Hi\nGo', attachments: [] });
    expect(says({ productMessage: { product: { title: 'Bike', description: 'Red' }, body: 'Still there?' } })).toEqual({ text: 'Bike\nRed\nStill there?', attachments: ['something GBrain can\'t show yet (product)'] });
    expect(says({ contactMessage: { displayName: 'Eve', vcard: 'BEGIN:VCARD\nFN:Eve\nTEL;type=CELL;waid=15550002222:+1 555 000 2222\nitem1.EMAIL:eve@example.com\nEND:VCARD' } })!.attachments).toEqual(['contact: Eve (+1 555 000 2222, eve@example.com)']);
  });
});

describe('taking over the messages another program wrote down', () => {
  const write = (dir: string, name: string, rows: readonly unknown[]) => { const path = join(dir, name); writeFileSync(path, rows.map(r => `${JSON.stringify(r)}\n`).join('')); return path; };
  const row = (id: string, over: Record<string, unknown> = {}) => ({ id, jid: '15550001111@s.whatsapp.net', alt: null, fromMe: false, who: null, whoAlt: null, push: 'Dana', ts: 1798050000, text: `text ${id}`, ...over });
  const lunch = '120363000000000001@g.us';
  const quiet = '120363000000000002@g.us';

  test('every message comes in once, in its own chat, with its sender and its time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raw-messages-'));
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      const files = [
        write(dir, '2026-12-22.jsonl', [row('A1', { text: 'See you\u2028at 3\n\n  bring the key ' }), row('A2', { jid: '900000000001111@lid', alt: null }), row('A3', { fromMe: true, push: 'Owner' }),
          row('G1', { jid: lunch, who: '900000000002222@lid', whoAlt: '15550002222@s.whatsapp.net', push: 'Eve' }), row('Q1', { jid: quiet, who: '15550002222@s.whatsapp.net', push: 'Eve' })]),
        write(dir, '2026-12-23.jsonl', [{ kind: 'lid', lid: '900000000001111@lid', pn: '15550001111@s.whatsapp.net' }, { kind: 'name', jid: '15550001111@s.whatsapp.net', name: 'Dana Example' },
          { kind: 'group', jid: lunch, name: 'Lunch', members: [{ pn: '15550001111@s.whatsapp.net', lid: '900000000001111@lid' }, { pn: null, lid: '900000000003333@lid' }] },
          row('A2', { jid: '900000000001111@lid' }), row('G2', { jid: lunch, who: '900000000001111@lid' }), row('G3', { jid: lunch, fromMe: true })]),
      ];
      expect(await importRaw(files, queue)).toEqual({ lines: 8, added: 7, damaged: [] });
      expect(await importRaw(files, queue)).toEqual({ lines: 8, added: 0, damaged: [] });
      expect(queue.heldCount()).toBe(1);
      const dana = '15550001111@s.whatsapp.net';
      const eve = '15550002222@s.whatsapp.net';
      expect(queue.waiting(100).map(({ message: m }) => [m.chat, m.chatName, m.direction, m.sender, m.senderName, m.text])).toEqual([
        [dana, 'Dana Example', 'in', dana, 'Dana Example', 'See you\u2028at 3\n\n  bring the key '], [dana, 'Dana Example', 'in', dana, 'Dana Example', 'text A2'], [dana, 'Dana Example', 'out', null, null, 'text A3'],
        [lunch, 'Lunch', 'in', eve, 'Eve', 'text G1'], [lunch, 'Lunch', 'in', dana, 'Dana Example', 'text G2'], [lunch, 'Lunch', 'out', null, null, 'text G3']]);
      expect(queue.waiting(1)[0]!.message.sentAt).toBe(new Date(1798050000_000).toISOString());
    } finally { queue.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('a hidden ID whose number only a later message names adds nothing twice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raw-messages-'));
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      const file = write(dir, '2026-12-22.jsonl', [row('A1', { jid: '900000000001111@lid' }), row('A2', { jid: '900000000001111@lid', alt: '15550001111@s.whatsapp.net' })]);
      expect((await importRaw([file], queue)).added).toBe(2);
      expect((await importRaw([file], queue)).added).toBe(0);
    } finally { queue.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('a damaged or unfinished line is named and keeps nothing else out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raw-messages-'));
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      const path = join(dir, 'a.jsonl');
      writeFileSync(path, `${JSON.stringify(row('A1'))}\n{"id":"A2"\n${JSON.stringify(row('A3'))}\n{"id":"A4","jid"`);
      expect(await importRaw([path], queue)).toEqual({ lines: 2, added: 2, damaged: [`${path}:2`, `${path}:4`] });
    } finally { queue.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the outbox', () => {
  test('an ID sends once, a cut-off send stays unknown, and an old one is not taken any more', () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      const outbox = new Outbox(queue);
      outbox.add('a', 'chat', 'one', 1000);
      expect(outbox.add('a', 'chat', 'one', 5000).at).toBe(1000);
      expect(() => outbox.add('a', 'chat', 'two')).toThrow('another message');
      expect(() => outbox.add('a', 'other', 'one')).toThrow('another message');
      expect(outbox.leftAs(outbox.get('a', 1001)!.wireId)).toBeNull();
      expect(outbox.take(1001)!.id).toBe('a');
      expect(outbox.take(1002)).toBeNull();
      expect(outbox.withdraw('a', 'late')).toBe(false);
      outbox.cutOff();
      expect(outbox.get('a')!.state).toBe('unknown');
      expect(outbox.take(1003)).toBeNull();
      outbox.add('b', 'chat', 'late', 1000);
      expect(outbox.take(1000 + TAKE_WITHIN_MS)).toBeNull();
      outbox.add('c', 'chat', 'taken back', 9e9);
      expect(outbox.withdraw('c', 'no connection')).toBe(true);
      expect(outbox.take(9e9 + 1)).toBeNull();
    } finally { queue.close(); }
  });

  test('an ID that went out says so when its person is asked for by the number instead of the hidden ID', () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      const outbox = new Outbox(queue);
      outbox.add('a', '900000000001111@lid', 'one');
      outbox.settle(outbox.take()!.id, 'sent', null);
      expect(() => outbox.add('a', '15550001111@s.whatsapp.net', 'one')).toThrow('another message');
      queue.link('900000000001111@lid', '15550001111@s.whatsapp.net');
      expect(outbox.add('a', '15550001111@s.whatsapp.net', 'one')).toMatchObject({ state: 'sent' });
      expect(() => outbox.add('a', '15550002222@s.whatsapp.net', 'one')).toThrow('another message');
    } finally { queue.close(); }
  });

  test('a clock that is set back lets nothing go out late', () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      const outbox = new Outbox(queue);
      outbox.add('a', 'chat', 'Are you still there?', 1_800_000_000_000);
      expect(outbox.take(1_800_000_000_000 - 5 * 60_000)).toBeNull();
      expect(outbox.get('a')).toMatchObject({ state: 'failed' });
      expect(outbox.take(1_800_000_000_001)).toBeNull();
    } finally { queue.close(); }
  });

  test('once the other phone has the message, nothing makes it unknown again', () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      const outbox = new Outbox(queue);
      const { wireId } = outbox.add('a', 'chat', 'one');
      outbox.take();
      outbox.receipt('a', false, 5000);
      outbox.settle('a', 'unknown', 'no answer');
      expect(outbox.get('a')).toMatchObject({ state: 'sent', deliveredAt: 5000, message: null });
      expect(outbox.leftAs(wireId)!.to).toBe('chat');
      outbox.goesTo('a', 'real chat');
      expect(outbox.leftAs(wireId)!.to).toBe('real chat');
    } finally { queue.close(); }
  });

  test('what another program sent keeps its ID, and one without a confirmation stays unknown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sent-'));
    const queue = new MessageQueue('whatsapp', ':memory:');
    const record = (rows: Record<string, unknown>) => { const path = join(dir, 'sent.json'); writeFileSync(path, JSON.stringify(rows)); return readSent(path); };
    const row = (state: string, over: Record<string, unknown> = {}) => ({ jid: 'chat', text: `text ${state}`, at: '2026-12-23T18:00:00.000Z', state, id: `3EB0${state}`, ...over });
    try {
      const outbox = new Outbox(queue);
      const states = ['sending', 'submitted', 'error', 'sent', 'delivered', 'read'];
      outbox.takeOver(record({ ...Object.fromEntries(states.map(state => [state, row(state, state === 'sending' ? { id: undefined } : {})])), made: { name: 'Lunch', members: ['b', 'a'], at: '2026-12-23T18:00:00.000Z', state: 'created', jid: 'g' }, begun: { name: 'Trip', members: ['a'], at: '2026-12-23T18:00:00.000Z', state: 'creating' } }));
      expect(states.map(id => outbox.get(id)!.state)).toEqual(['unknown', 'unknown', 'failed', 'sent', 'sent', 'sent']);
      expect(outbox.addGroup('made', 'Lunch', ['a', 'b'])).toMatchObject({ state: 'sent', to: 'g', message: null });
      expect(outbox.addGroup('begun', 'Trip', ['a'])).toMatchObject({ state: 'unknown' });
      expect(() => outbox.addGroup('begun', 'Trip', ['a', 'b'])).toThrow('another message or group');
      expect(outbox.take(0)).toBeNull();
      expect(outbox.add('read', 'chat', 'text read')).toMatchObject({ state: 'sent', wireId: '3EB0read', to: 'chat', at: Date.parse('2026-12-23T18:00:00.000Z') });
      expect(() => outbox.add('read', 'chat', 'other text')).toThrow('another message');
      expect(outbox.leftAs('3EB0submitted')!.id).toBe('submitted');
      for (const bad of [row('new-state'), row('toString'), row('sent', { text: 1 }), row('sent', { at: 'yesterday' }), row('sent', { jid: undefined }), row('sent', { text: undefined, name: 'Lunch' }), row('created', { text: undefined, name: 'Lunch', members: ['a'], jid: undefined }), row('creating', { text: undefined, name: 'Lunch' })]) expect(() => record({ bad })).toThrow('"bad"');
    } finally { queue.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('a queue from before groups could be created keeps its messages and takes groups', () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      queue.db.exec(`CREATE TABLE outbox (id TEXT PRIMARY KEY, chat TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL, message TEXT, wire_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, sent_to TEXT, delivered_at INTEGER, read_at INTEGER);
        INSERT INTO outbox VALUES ('a','chat','one','sent',NULL,'3EB0A',5,'chat',6,NULL)`);
      const outbox = new Outbox(queue);
      expect(outbox.get('a')).toEqual({ id: 'a', chat: 'chat', to: 'chat', text: 'one', members: null, state: 'sent', message: null, code: null, draft: null, wireId: '3EB0A', at: 5, deliveredAt: 6, readAt: null });
      expect(new Outbox(queue).addGroup('g', 'Trip', ['b', 'a', 'b'])).toMatchObject({ members: ['a', 'b'], state: 'waiting' });
      outbox.take();
      expect(outbox.leftAs(outbox.get('g')!.wireId)).toBeNull();
    } finally { queue.close(); }
  });

  test('nothing asked for under one link goes out under the next', () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      const outbox = new Outbox(queue);
      outbox.add('a', 'chat', 'one');
      linkedTo(queue, '15550009999@s.whatsapp.net');
      expect(outbox.take()).toBeNull();
      expect(outbox.get('a')).toMatchObject({ state: 'failed' });
    } finally { queue.close(); }
  });

  test('a recipient is a phone number with its country code or a chat ID, nothing else', () => {
    expect(['+1 (555) 000-1111', '0015550001111', '15550001111@s.whatsapp.net'].map(chatOf)).toEqual(Array(3).fill('15550001111@s.whatsapp.net'));
    expect(chatOf('120363000000000001@g.us')).toBe('120363000000000001@g.us');
    for (const to of ['', 'Dana', '555', '0555 0001111', 'status@broadcast', '1@newsletter', '15550001111@example.com', '15550001111:3@s.whatsapp.net']) expect([to, chatOf(to)]).toEqual([to, null]);
  });
});
