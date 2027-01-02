/** WhatsApp's own parts without its library (GST-7281): what may be sent, the saved login, the download, and what a message says. */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ensurePackages, type PackageSet } from '../src/core/messages/packages.ts';
import { MessageQueue } from '../src/core/messages/queue.ts';
import { refuseFrame, type Frame } from '../src/core/messages/whatsapp/gate.ts';
import { openWith, sealWith, WhatsAppLogin, type BaileysLogin } from '../src/core/messages/whatsapp/login.ts';
import { compareRaw, importRaw } from '../src/core/messages/whatsapp/move.ts';
import { makeDirectory } from '../src/core/messages/whatsapp/directory.ts';
import { messageLines } from '../src/core/messages/page.ts';
import { contentOf, readArrival, toMessages, type BaileysRead } from '../src/core/messages/whatsapp/read.ts';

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
      // Another device of the owner, the whole account, or all devices at once.
      ...[{}, { jid: '15550009999:8@s.whatsapp.net' }, { jid: '15550009999@s.whatsapp.net' }, { all: 'true' }, { jid: own[0], all: 'true' }].map((attrs): [string, Frame['attrs'], unknown] => ['iq', { type: 'set', xmlns: 'md' }, [{ tag: 'remove-companion-device', attrs }]]),
      ['iq', { type: 'set', xmlns: 'md' }, [{ tag: 'remove-companion-device', attrs: { jid: own[0] } }, { tag: 'remove-companion-device', attrs: { jid: '15550009999:8@s.whatsapp.net' } }]],
    ];
    for (const [tag, attrs, content] of refused) expect([tag, attrs, sent(tag, attrs, content)]).toEqual([tag, attrs, false]);
  });

  test('what a linked device needs to receive', () => {
    const allowed: Array<[string, Frame['attrs'], unknown?]> = [
      ['ack', { class: 'message' }], ['receipt', {}], ['receipt', { type: 'inactive' }], ['receipt', { type: 'retry' }], ['presence', { type: 'unavailable' }],
      ['message', { to: '15550009999@s.whatsapp.net', category: 'peer' }], ['iq', { type: 'get', xmlns: 'w:p' }], ['iq', { type: 'set', xmlns: 'encrypt' }], ['iq', { type: 'result' }],
      ['iq', { type: 'set', xmlns: 'md' }, [{ tag: 'remove-companion-device', attrs: { jid: own[0], reason: 'user_initiated' } }]], ['iq', { type: 'set', xmlns: 'w:sync:app:state' }, [{ tag: 'sync', attrs: {} }]], ['ib', {}],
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
    const read = ({ raw }: { raw: string }) => { if (raw === 'bad' && broken) throw new Error('no network'); return [{ key: raw, chat: 'x', chatName: null, group: false, sentAt: '2026-12-20T18:00:00Z', direction: 'in' as const, sender: 'x', senderName: null, senderSaved: false, text: raw, attachments: [] }]; };
    expect(await queue.readArrivals(read)).toEqual({ added: 2, unread: 1 });
    expect(queue.unsavedCount()).toBe(3);
    expect(queue.saveProblem()).toMatchObject({ code: 'unread_arrival', since: 1_700_000_000_000 });
    broken = false;
    expect(await queue.readArrivals(read)).toEqual({ added: 0, unread: 0 });
    expect(await queue.readArrivals(read, { retry: true })).toEqual({ added: 1, unread: 0 });
    expect(queue.saveProblem()).toBeNull();
  });

  test('a part of the history that could not be fetched is called that, without the address that opens it', async () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    const own = { protocolMessage: { historySyncNotification: {} } };
    const baileys = { proto: { Message: { decode: () => own } }, unwrapDeviceSentMessage: (m: unknown) => m, cleanMessage: () => {}, normalizeMessageContent: (m: unknown) => m,
      downloadAndProcessHistorySyncNotification: async () => { throw new Error('Failed to fetch stream from https://media.example/v/part.enc?hash=abc'); } } as unknown as BaileysRead;
    queue.arrive(JSON.stringify({ me: { id: '15550009999@s.whatsapp.net' }, wire: { key: { fromMe: true, id: 'H', remoteJid: '15550009999@s.whatsapp.net' } } }), new Uint8Array());
    expect(await queue.readArrivals(arrival => readArrival(arrival, makeDirectory(queue), baileys))).toEqual({ added: 0, unread: 1 });
    expect(queue.saveProblem()!.message).toBe('Part of the chats from before the link could not be fetched (Failed to fetch stream from media.example). It is kept and tried again.');
    expect(queue.unsavedCount()).toBe(1);
  });

  test('a collector that can’t start says why, also when gbrain itself is started for it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'collector-start-'));
    try {
      const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '..', 'src', 'cli.ts')], { env: { PATH: process.env.PATH!, GBRAIN_HOME: root, GBRAIN_INTERNAL_MESSAGE_COLLECTOR: '1' }, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
      child.stdin.write(`${JSON.stringify({ connection: 'whatsapp', root, brain: 'another', key: null })}\n`);
      await child.stdin.flush();
      expect(JSON.parse((await new Response(child.stdout).text()).trim())).toEqual({ type: 'failed', message: 'The messages here belong to another brain now.' });
      expect(await child.exited).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);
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

/** A time as pages write it, in UTC. */
function wallClockOf(seconds: number): string {
  const iso = new Date(seconds * 1000).toISOString();
  const hour = Number(iso.slice(11, 13));
  return `${iso.slice(0, 10)} ${hour % 12 || 12}:${iso.slice(14, 16)} ${hour < 12 ? 'AM' : 'PM'}`;
}

describe('what a message says', () => {
  const lib = { normalizeMessageContent: (m: any) => m, toNumber: (n: any) => Number(n ?? 0), jidNormalizedUser: (id: string) => (id ?? '').replace(/:\d+@/, '@') } as unknown as BaileysRead;
  const says = (message: Record<string, any>) => contentOf(message, lib);
  test('each kind has words, an unknown one is named, and only housekeeping has none', () => {
    expect(says({ conversation: 'hi' })).toEqual({ text: 'hi', attachments: [] });
    expect(says({ imageMessage: { caption: 'us' } })).toEqual({ text: 'us', attachments: ['photo'] });
    expect(says({ audioMessage: { ptt: true } })).toEqual({ text: null, attachments: ['voice note'] });
    expect(says({ documentMessage: { fileName: 'plan.pdf' } })).toEqual({ text: null, attachments: ['document: plan.pdf'] });
    expect(says({ reactionMessage: { text: '👍' } })).toEqual({ text: 'reacted with 👍', attachments: [], sign: true });
    expect(says({ pollCreationMessageV3: { name: 'When?', options: [{ optionName: '3' }] } })).toEqual({ text: 'Poll: When?\n- 3', attachments: [] });
    expect(says({ brandNewMessage: {} })!.attachments[0]).toContain('brandNew');
    expect(says({ protocolMessage: {} })).toBeNull();
    expect(says({ messageContextInfo: {}, senderKeyDistributionMessage: {} })).toBeNull();
    expect(says({ messageContextInfo: {}, conversation: 'hi' })).toEqual({ text: 'hi', attachments: [] });
  });

  test('an event has its date, and a cancelled one says so', () => {
    expect(says({ eventMessage: { name: 'Lunch', startTime: 1798050600, endTime: 1798054200, description: 'Bring soup', location: { name: 'The garden' }, joinLink: 'https://example.com/call' } })!.text)
      .toBe(`Event: Lunch\nWhen: 2026-12-23 ${new Date(1798050600_000).toISOString().slice(11, 16)} UTC to 2026-12-23 ${new Date(1798054200_000).toISOString().slice(11, 16)} UTC\nBring soup\nThe garden\nhttps://example.com/call`);
    expect(says({ eventMessage: { name: 'Lunch', isCanceled: true } })!.text).toBe('Cancelled event: Lunch');
  });

  test('a reply and a reaction say whose message of when they are about', async () => {
    const queue = new MessageQueue('whatsapp', ':memory:');
    const directory = makeDirectory(queue);
    const [lunch, dana, eve, me] = ['120363000000000001@g.us', '15550001111@s.whatsapp.net', '15550002222@s.whatsapp.net', ['15550009999:7@s.whatsapp.net', '']] as const;
    directory.rename(dana, 'Dana Example', true);
    const at = (n: number) => 1798050000 + n * 60;
    const got = async (id: string, n: number, who: string | null, message: Record<string, unknown>) => {
      const read = await toMessages({ key: { id, remoteJid: lunch, fromMe: !who, participant: who }, messageTimestamp: at(n), message }, directory, lib, 0, me);
      queue.receive(read);
      return messageLines(read[0]!, 'UTC', undefined, key => queue.sentAt(key)).replace(/^.*?\): /, '');
    };
    const clock = (n: number) => wallClockOf(at(n));
    await got('Q1', 0, dana, { conversation: 'Shall we sign?' });
    await got('Q2', 1, eve, { conversation: 'Shall I sell the bike?' });
    await got('A1', 2, null, { extendedTextMessage: { text: 'No', contextInfo: { stanzaId: 'Q1', participant: dana, quotedMessage: { conversation: 'Shall we sign?' } } } });
    expect(await got('A2', 3, null, { reactionMessage: { text: '👍', key: { id: 'Q2', remoteJid: lunch, participant: eve, fromMe: false } } })).toBe(`_(to the message of Unknown ·2222, ${clock(1)})_ reacted with 👍`);
    expect(await got('A3', 4, dana, { extendedTextMessage: { text: 'Why?', contextInfo: { stanzaId: 'A1', participant: '15550009999@s.whatsapp.net' } } })).toBe(`_(to the message of Me, ${clock(2)})_ Why?`);
    expect(await got('A4', 5, eve, { extendedTextMessage: { text: 'Yes', contextInfo: { stanzaId: 'LONG-AGO', participant: dana } } })).toBe('_(to an earlier message of Dana Example)_ Yes');
    expect(await got('A5', 6, eve, { conversation: 'plain' })).toBe('plain');
    queue.close();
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
        [lunch, 'Lunch', 'in', eve, 'Eve', 'text G1'], [lunch, 'Lunch', 'in', dana, 'Dana Example', 'text G2'], [lunch, 'Lunch', 'out', null, null, 'text G3'],
        [dana, 'Dana Example', 'in', dana, 'Dana Example', 'See you\u2028at 3\n\n  bring the key '], [dana, 'Dana Example', 'in', dana, 'Dana Example', 'text A2'], [dana, 'Dana Example', 'out', null, null, 'text A3']]);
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

  test('two devices side by side are compared by day, and nothing is changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raw-messages-'));
    const queue = new MessageQueue('whatsapp', ':memory:');
    try {
      const day = 86_400;
      // The same message under the hidden ID there and under the number here, one only here, and a group that is held.
      await importRaw([write(dir, 'ours.jsonl', [row('A1'), row('A2', { ts: 1798050000 + day }), row('B1', { ts: 1798050000 + day }), row('Q1', { jid: quiet, who: '15550002222@s.whatsapp.net' })])], queue);
      const before = queue.db.query('SELECT * FROM messages').all();
      const theirs = write(dir, 'theirs.jsonl', [row('A0', { ts: 1798050000 - 30 * day }), row('A1', { jid: '900000000001111@lid' }), row('A1', { jid: '900000000001111@lid' }), row('A2', { ts: 1798050000 + day }), row('C1', { ts: 1798050000 + day }), row('Q1', { jid: quiet, who: '15550002222@s.whatsapp.net' })]);
      expect(await compareRaw([theirs], queue, new Date((1798050000 - day) * 1000).toISOString())).toEqual({ damaged: [], days: [
        { day: '2026-12-23', theirs: 2, ours: 2, onlyTheirs: 0, onlyOurs: 0 }, { day: '2026-12-24', theirs: 2, ours: 2, onlyTheirs: 1, onlyOurs: 1 }] });
      expect(queue.db.query('SELECT * FROM messages').all()).toEqual(before);
      expect(queue.aliasesOf('15550001111@s.whatsapp.net')).toEqual([]);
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
