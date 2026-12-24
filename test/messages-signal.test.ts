/** Signal (GST-7281): the real collector process with a made-up signal-cli, from linking to the messages in the queue. */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { MessageCollectors } from '../src/core/messages/collectors.ts';
import { openQueue } from '../src/core/messages/queue.ts';
import { collectSignal, pause, SignalLogin } from '../src/core/messages/signal/collector.ts';
import { ensureProgram, SIGNAL_CLI, signalRunsHere } from '../src/core/messages/signal/program.ts';
import { readLine, signalDirectory, type SignalLine } from '../src/core/messages/signal/read.ts';
import { turnOn } from '../src/core/messages/status.ts';
import type { ChatMessage } from '../src/core/messages/types.ts';

const OWNER = { number: '+15550009999', aci: '11111111-1111-4111-8111-111111111111' };
const DANA = { sourceNumber: '+15550001111', sourceUuid: '22222222-2222-4222-8222-222222222222', sourceName: 'Dana', sourceDevice: 1 };
const EVE = { sourceNumber: null, sourceUuid: '33333333-3333-4333-8333-333333333333', sourceName: 'Eve', sourceDevice: 2 };
const T0 = Date.parse('2026-12-20T18:00:00Z');
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const until = async <T>(what: string, check: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) { const value = await check(); if (value) return value as NonNullable<T>; }
  throw new Error(`waited too long for: ${what}`);
};
const from = (who: object, dataMessage: object, at = T0): SignalLine => ({ account: OWNER.number, envelope: { ...who, timestamp: at, dataMessage: { timestamp: at, ...dataMessage } } as never });
const sent = (sentMessage: object, at = T0): SignalLine => ({ account: OWNER.number, envelope: { sourceNumber: OWNER.number, sourceUuid: OWNER.aci, sourceName: 'Owner', sourceDevice: 1, timestamp: at, syncMessage: { sentMessage: { timestamp: at, ...sentMessage } } } as never });
const DAY = { groupId: 'R3JvdXA=', groupName: 'Bike trip', type: 'DELIVER' };

async function setUp(over: { waits?: Record<string, number>; codeMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'made-up-signal-'));
  const box = join(root, 'box');
  for (const name of ['inbox', 'delivered']) mkdirSync(join(box, name), { recursive: true });
  const program = join(box, 'signal-cli');
  writeFileSync(program, `#!/bin/sh\nMADE_UP_SIGNAL='${box}' exec '${process.execPath}' '${join(import.meta.dir, 'helpers/made-up-signal-cli.ts')}' "$@"\n`);
  chmodSync(program, 0o755);
  const log: string[] = [];
  const waits = { look: 20, report: 50, first: 50, most: 200, end: 5000, unconnected: 200, ...over.waits };
  const make = () => new MessageCollectors({
    root, brain: { id: async () => 'brain-a', host: true }, log: line => log.push(line), reports: { get: async () => null, set: async () => {} },
    vault: { get: async () => { throw new Error('Signal needs no key'); }, put: async () => { throw new Error('Signal needs no key'); }, delete: async () => false },
    writer: async () => { throw new Error('no pages here'); },
    command: { cmd: [process.execPath, join(import.meta.dir, 'helpers/signal-child.ts')], env: { PATH: process.env.PATH!, GBRAIN_HOME: root, MADE_UP_SIGNAL: box, MADE_UP: JSON.stringify({ program, waits }), ...(over.codeMs ? { MADE_UP_CODE_MS: String(over.codeMs) } : {}) } },
    times: { save: 3_600_000, first: 3_600_000, restarts: [50, 50, 100], unlink: 8000, stop: 8000 },
  });
  let collectors = make();
  const queue = openQueue('signal', root);
  SignalLogin.exists(queue);
  const id = queue.get('id')!;
  let n = 0;
  const t = {
    root, box, log, queue, program,
    login: join(root, 'signal/login', id),
    /** What signal-cli wrote, as it lies there after everything stopped. */
    wrote: (n: number, ...lines: SignalLine[]) => writeFileSync(join(root, `signal/arrived-${id}-${n}.jsonl`), lines.map(line => `${JSON.stringify(line)}\n`).join('')),
    path: (n: number) => join(root, `signal/arrived-${id}-${n}.jsonl`),
    get collectors() { return collectors; },
    async restart() { await collectors.stop(); collectors = make(); collectors.start(); },
    put: (name: string, value: unknown = '') => writeFileSync(join(box, name), typeof value === 'string' ? value : JSON.stringify(value)),
    take: (name: string) => rmSync(join(box, name), { force: true }),
    deliver: (line: SignalLine | string) => writeFileSync(join(box, 'inbox', String(++n).padStart(5, '0')), typeof line === 'string' ? line : `${JSON.stringify(line)}\n`),
    calls: (): Array<{ args: string[]; home: string; keys: string[] }> => (existsSync(join(box, 'calls')) ? readFileSync(join(box, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []),
    messages: (): ChatMessage[] => queue.db.query<{ body: string }, []>('SELECT body FROM messages ORDER BY id').all().map(row => JSON.parse(row.body)),
    violations: () => existsSync(join(box, 'violations')),
    files: () => readdirSync(join(root, 'signal')).filter(name => /^(arrived|said)-/.test(name)),
    async linked(phone: object = OWNER) {
      await collectors.startPairing('signal', { method: 'qr' });
      await until('a code', () => collectors.pairing('signal')!.code);
      t.put('scan', phone);
      await until('the link', () => collectors.pairing('signal')!.status === 'connected');
    },
    state: () => collectors.connection('signal'),
    linkedBefore() {
      mkdirSync(join(t.login, 'data'), { recursive: true });
      writeFileSync(join(t.login, 'data/accounts.json'), JSON.stringify(OWNER));
      turnOn(queue, '…9999');
      queue.set('brain', 'brain-a');
      queue.set('account', OWNER.aci);
    },
  };
  cleanups.push(async () => { await collectors.stop(); queue.close(); rmSync(root, { recursive: true, force: true }); });
  return t;
}

const run = signalRunsHere() ? describe : describe.skip;
run('Signal collector', () => {
  test('links by QR code, reads chats of every kind, and asks signal-cli for nothing but reading', async () => {
    const t = await setUp();
    t.put('contacts', [{ number: '+15550007777', uuid: '77777777-7777-4777-8777-777777777777', name: 'Finn', profile: { givenName: 'F' } }]);
    await t.collectors.startPairing('signal', { method: 'qr' });
    expect(await until('a code', () => t.collectors.pairing('signal')!.code)).toBe('sgnl://linkdevice?uuid=made-up-1&pub_key=AbC%2B');
    expect(t.collectors.pairing('signal')).toMatchObject({ status: 'waiting', code_expires_at: null });
    t.put('scan', OWNER);
    await until('the link', () => t.collectors.pairing('signal')!.status === 'connected');
    await until('working', async () => (await t.state()).last_ok_at);
    expect(await t.state()).toMatchObject({ state: 'working', account_label: '…9999', problem: null });

    t.deliver(from(DANA, { message: 'hi 👋\u2028second line' }));
    t.deliver(sent({ destinationNumber: DANA.sourceNumber, destinationUuid: DANA.sourceUuid, message: 'hello' }, T0 + 1000));
    t.deliver(sent({ destinationNumber: '+15550007777', message: 'first to him' }, T0 + 2000));
    t.deliver(from(EVE, { message: 'in the group', groupInfo: DAY }, T0 + 3000));
    t.deliver({ account: OWNER.number, envelope: { ...DANA, timestamp: T0 + 4000, receiptMessage: {}, typingMessage: {} } as never });
    await until('the messages', () => t.messages().length === 4);
    expect(t.messages()).toMatchObject([
      { chat: DANA.sourceNumber, chatName: 'Dana', direction: 'in', sender: DANA.sourceNumber, senderName: 'Dana', text: 'hi 👋\u2028second line', sentAt: '2026-12-20T18:00:00.000Z', group: false },
      { chat: DANA.sourceNumber, chatName: 'Dana', direction: 'out', sender: null, text: 'hello' },
      { chat: '+15550007777', chatName: 'Finn', direction: 'out', text: 'first to him' },
      { chat: 'group:R3JvdXA=', chatName: 'Bike trip', group: true, direction: 'in', sender: EVE.sourceUuid, senderName: 'Eve', text: 'in the group' },
    ]);
    const { login } = t;
    expect(readFileSync(join(t.box, 'names'), 'utf8')).toBe('GBrain\n');
    expect(t.calls()).toEqual([
      { args: ['-d', login, '-o', 'json', 'jsonRpc', '--receive-mode=manual'], home: login, keys: [] },
      { args: ['-d', login, '-a', OWNER.aci, '-o', 'json', 'listContacts'], home: login, keys: [] },
      { args: ['-v', '-d', login, '-a', OWNER.aci, '--trust-new-identities', 'always', '-o', 'json', 'receive', '--timeout', '-1', '--ignore-attachments', '--ignore-stories', '--ignore-avatars', '--ignore-stickers'], home: login, keys: [] },
    ]);
    expect(statSync(login).mode & 0o777).toBe(0o700);
    for (const name of t.files()) expect(statSync(join(t.root, 'signal', name)).mode & 0o777).toBe(0o600);
  }, 30_000);

  test('loses nothing and takes nothing twice when the collector is killed, and never runs two programs on one login', async () => {
    const t = await setUp();
    await t.linked();
    t.collectors.start();
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 25; i++) t.deliver(from(DANA, { message: `${round}-${i}` }, T0 + round * 1000 + i));
      if (round < 3) {
        const before = t.calls().length;
        await until('a collector', () => { try { process.kill(Number(readFileSync(join(t.box, 'child'), 'utf8')), 0); return true; } catch { return false; } });
        process.kill(Number(readFileSync(join(t.box, 'child'), 'utf8')), 'SIGKILL');
        await until('a new start', () => t.calls().length > before);
      }
    }
    await until('all of them', () => t.messages().length === 100);
    expect(t.messages().map(m => m.text)).toEqual(Array.from({ length: 100 }, (_, i) => `${Math.floor(i / 25)}-${i % 25}`));
    expect(t.violations()).toBe(false);
  }, 60_000);

  test('goes on after a restart of the server and after signal-cli itself dies', async () => {
    const t = await setUp();
    await t.linked();
    t.deliver(from(DANA, { message: 'one' }));
    await until('one', () => t.messages().length === 1);
    await t.collectors.stop();
    t.deliver(from(DANA, { message: 'two' }, T0 + 1));
    await t.restart();
    await until('two', () => t.messages().length === 2);
    t.put('crash');
    await until('the crash', () => !existsSync(join(t.box, 'crash')));
    t.deliver(from(DANA, { message: 'three' }, T0 + 2));
    await until('three', () => t.messages().length === 3);
    await until('working', async () => (await t.state()).state === 'working');
    expect(t.violations()).toBe(false);
  }, 30_000);

  test('is started anew from time to time, and leaves no file behind', async () => {
    const t = await setUp({ waits: { fresh: 200 } });
    await t.linked();
    await until('several starts', () => t.calls().filter(call => call.args.includes('receive')).length > 3);
    t.deliver(from(DANA, { message: 'still here' }));
    await until('the message', () => t.messages().length === 1);
    expect(t.files().length).toBeLessThanOrEqual(2);
    expect(t.violations()).toBe(false);
    expect((await t.state()).problem).toBeNull();
  }, 30_000);

  test('says so when Signal can’t be reached, and when it can again', async () => {
    const t = await setUp();
    await t.linked();
    await until('working', async () => (await t.state()).last_ok_at);
    t.put('offline');
    await until('the problem', async () => (await t.state()).problem?.code === 'service_unreachable');
    expect((await t.state()).state).toBe('failing');
    t.take('offline');
    await until('working', async () => (await t.state()).state === 'working');
  }, 30_000);

  test('says so when the phone ended the link, deletes the login, and can be linked again', async () => {
    const t = await setUp();
    await t.linked();
    await until('working', async () => (await t.state()).last_ok_at);
    t.put('ended');
    t.put('crash');
    await until('needs you', async () => (await t.state()).state === 'needs_you');
    const over = await t.state();
    expect(over.problem?.code).toBe('logged_out');
    expect(Date.parse(over.report_good_until!)).toBeGreaterThan(Date.now() + 30 * 86_400_000);
    await until('no login', () => !existsSync(t.login));
    await t.linked();
    await until('working', async () => (await t.state()).state === 'working');
  }, 30_000);

  test('turning it off stops the program, deletes the login, keeps what arrived, and says the phone still lists it', async () => {
    const t = await setUp();
    await t.linked();
    t.deliver(from(DANA, { message: 'kept' }));
    await until('the message', () => t.messages().length === 1);
    expect(await t.collectors.off('signal')).toBe(false);
    expect(existsSync(join(t.box, 'receiving'))).toBe(false);
    expect(existsSync(t.login)).toBe(false);
    expect(await t.state()).toMatchObject({ state: 'off', unsaved_messages: 1, problem: null });
    const calls = t.calls().length;
    await t.restart();
    await Bun.sleep(300);
    expect(t.calls().length).toBe(calls);
  }, 30_000);

  test('what signal-cli had written when everything stopped is still read once the link is gone', async () => {
    const t = await setUp();
    t.wrote(7, from(DANA, { message: 'left' }));
    await t.restart();
    await until('the message', () => t.messages().length === 1);
    await until('no file', () => t.files().length === 0);
    expect(t.calls()).toEqual([]);
  }, 30_000);

  test('a last line without its line end is read when it is whole; a file put back from a copy is read again; both count once', async () => {
    const t = await setUp();
    writeFileSync(t.path(3), JSON.stringify(from(DANA, { message: 'whole' })));
    t.wrote(5, from(DANA, { message: 'whole' }), from(DANA, { message: 'from the copy' }, T0 + 1));
    t.queue.set('arrived-5', '100000');
    await t.restart();
    await until('no file', () => t.files().length === 0);
    await until('both', () => t.queue.arrivalCount() === 0);
    expect(t.messages().map(m => m.text)).toEqual(['whole', 'from the copy']);
  }, 30_000);

  test('a message that does not say whose it is stays until it can be read', async () => {
    const t = await setUp();
    t.wrote(1, sent({ message: 'to nobody' }), from({}, { message: 'by nobody' }), from(DANA, { message: 'fine' }, T0 + 1));
    await t.restart();
    await until('the good one', () => t.messages().length === 1);
    await until('no file', () => t.files().length === 0);
    expect(t.queue.arrivalCount()).toBe(2);
    expect(t.queue.saveProblem()?.code).toBe('unread_arrival');
  }, 30_000);

  test('once it is turned off, a message that could not be decrypted leaves its line at once', async () => {
    const t = await setUp();
    await t.linked();
    t.deliver({ account: OWNER.number, exception: { message: 'no session', type: 'ProtocolInvalidMessageException' }, envelope: { ...DANA, timestamp: T0 } as never });
    await until('its delivery', () => t.queue.get('unreadable'));
    expect(t.messages()).toEqual([]);
    await t.collectors.off('signal');
    await t.restart();
    await until('the line', () => t.messages().length === 1);
    expect(t.messages()[0]).toMatchObject({ chat: DANA.sourceNumber, attachments: ['a message Signal could not decrypt'] });
  }, 30_000);

  test('a signal-cli left behind before anybody wrote its number down is ended before its file is read to the end', async () => {
    const t = await setUp();
    t.linkedBefore();
    t.wrote(1);
    const left = Bun.spawn([t.program, '-v', '-d', t.login, '-a', OWNER.aci, '-o', 'json', 'receive'], { stdin: 'ignore', stdout: openSync(t.path(1), 'a'), stderr: 'ignore' });
    await until('its start', () => existsSync(join(t.box, 'receiving')));
    t.deliver(from(DANA, { message: 'before' }));
    await until('its line', () => statSync(t.path(1)).size > 0);
    t.collectors.start();
    expect(await left.exited).toBe(0);
    t.deliver(from(DANA, { message: 'after' }, T0 + 1));
    await until('both', () => t.messages().length === 2);
    expect(t.messages().map(m => m.text)).toEqual(['before', 'after']);
    expect(t.violations()).toBe(false);
  }, 30_000);

  test('takes nothing from a folder put back while it runs, and deletes nothing there', async () => {
    const t = await setUp();
    await t.linked();
    await until('working', async () => (await t.state()).last_ok_at);
    const copy = openQueue('signal', join(t.root, 'copy'));
    copy.set('brain', 'brain-b');
    SignalLogin.exists(copy);
    const id = copy.get('id')!;
    copy.close();
    const folder = join(t.root, 'copy/signal');
    mkdirSync(join(folder, 'login', id), { recursive: true });
    for (const n of [1, 2]) writeFileSync(join(folder, `arrived-${id}-${n}.jsonl`), `${JSON.stringify(from(DANA, { message: 'the other brain’s' }))}\n`);
    renameSync(join(t.root, 'signal'), join(t.root, 'before'));
    renameSync(folder, join(t.root, 'signal'));
    await until('its end', () => !existsSync(join(t.box, 'receiving')));
    expect((await t.state()).problem?.code).toBe('other_brain');
    await t.collectors.stop();
    expect(t.messages()).toEqual([]);
    expect(t.files().sort()).toEqual([`arrived-${id}-1.jsonl`, `arrived-${id}-2.jsonl`]);
    expect(existsSync(join(t.root, 'signal/login', id))).toBe(true);
  }, 30_000);

  test('refuses another person’s account and stores nothing of it', async () => {
    const t = await setUp();
    await t.linked();
    await until('working', async () => (await t.state()).last_ok_at);
    await t.collectors.off('signal');
    await t.collectors.startPairing('signal', { method: 'qr' });
    await until('a code', () => t.collectors.pairing('signal')!.code);
    t.put('scan', { number: '+15550003333', aci: '44444444-4444-4444-8444-444444444444' });
    await until('the refusal', () => t.collectors.pairing('signal')!.status === 'failed');
    expect(t.collectors.pairing('signal')!.problem?.code).toBe('other_account');
    await until('no login', () => !existsSync(t.login));
    expect((await t.state()).state).toBe('off');
    expect(t.calls().filter(call => call.args.includes('receive'))).toHaveLength(1);
  }, 30_000);

  test('shows a new code when one runs out, then gives up; a link that is no longer wanted ends', async () => {
    const t = await setUp({ codeMs: 150 });
    await t.collectors.startPairing('signal', { method: 'qr' });
    const seen = new Set<string>();
    await until('the end', () => { const { code, status } = t.collectors.pairing('signal')!; if (code) seen.add(code); return status === 'expired'; });
    expect(seen.size).toBe(3);
    const { id } = await t.collectors.startPairing('signal', { method: 'qr' });
    await until('a code', () => t.collectors.pairing('signal')!.code);
    await t.collectors.cancelPairing('signal', id);
    expect(t.collectors.pairing('signal')).toBeNull();
    expect(existsSync(t.login)).toBe(false);
    t.put('offline');
    await t.collectors.startPairing('signal', { method: 'qr' });
    await until('the problem', () => t.collectors.pairing('signal')!.problem?.code === 'service_unreachable');
  }, 30_000);

  test('a server that got its files back without the login asks for a new link', async () => {
    const t = await setUp();
    turnOn(t.queue, '…9999');
    t.collectors.start();
    await until('needs you', async () => (await t.state()).state === 'needs_you');
    expect((await t.state()).problem?.code).toBe('logged_out');
    expect(t.calls()).toEqual([]);
  }, 30_000);

  test('a message that can’t be decrypted is there when it comes again, else its chat says that one is missing', async () => {
    const t = await setUp({ waits: { unread: 600, unreadable: 0 } });
    await t.linked();
    const broken = (who: object, at: number): SignalLine => ({ account: OWNER.number, exception: { message: 'no session', type: 'ProtocolInvalidMessageException' }, envelope: { ...who, timestamp: at } as never });
    t.deliver(broken(DANA, T0));
    t.deliver(broken(EVE, T0 + 5));
    await until('the problem', async () => (await t.state()).problem?.code === 'cannot_decrypt');
    t.deliver(from(DANA, { message: 'here again' }));
    // One whose key was used before is here already.
    t.deliver({ account: OWNER.number, exception: { message: 'old counter', type: 'ProtocolDuplicateMessageException' }, envelope: { ...DANA, timestamp: T0 } as never });
    await until('both', () => t.messages().length === 2);
    await Bun.sleep(300);
    expect(t.messages().map(m => [m.chat, m.text, m.attachments])).toEqual([[DANA.sourceNumber, 'here again', []], [EVE.sourceUuid, null, ['a message Signal could not decrypt']]]);
    expect((await t.state()).problem).toBeNull();
  }, 30_000);

  test('a line that was cut off when signal-cli was killed leaves a line in its chat', async () => {
    const t = await setUp({ waits: { unread: 100 } });
    await t.linked();
    await until('working', async () => (await t.state()).last_ok_at);
    const whole = JSON.stringify({ envelope: from(DANA, { message: 'never finished' }).envelope, account: OWNER.number });
    t.deliver(whole.slice(0, whole.indexOf('never') + 3));
    await until('its delivery', () => readdirSync(join(t.box, 'inbox')).length === 0);
    t.put('crash');
    await until('the line', () => t.messages().length === 1);
    expect(t.messages()[0]).toMatchObject({ chat: DANA.sourceNumber, sentAt: '2026-12-20T18:00:00.000Z', attachments: ['a message Signal could not decrypt'] });
  }, 30_000);

  test('stops signal-cli before the disk is full, so that Signal keeps the messages', async () => {
    const t = await setUp();
    t.linkedBefore();
    let free = 1e9;
    const collector = collectSignal({ queue: t.queue, program: t.program, freeBytes: () => free, waits: { look: 20, report: 50, first: 50, most: 100 }, abort: error => { throw error; } });
    try {
      await until('the start', () => existsSync(join(t.box, 'receiving')));
      free = 1e6;
      await until('the stop', () => !existsSync(join(t.box, 'receiving')));
      await until('the problem', () => t.queue.get('problem')?.includes('disk_full'));
      t.deliver(from(DANA, { message: 'waits at Signal' }));
      await Bun.sleep(300);
      expect(t.messages()).toEqual([]);
      free = 1e9;
      await until('the message', () => t.messages().length === 1);
    } finally { await collector.stop(); }
  }, 30_000);
});

test('a pause leaves nothing behind, whether it runs out or is cut short', async () => {
  const stopping = new AbortController();
  let listening = 0;
  const { signal } = stopping;
  const [add, remove] = [signal.addEventListener.bind(signal), signal.removeEventListener.bind(signal)];
  signal.addEventListener = ((...args: Parameters<typeof add>) => { listening++; add(...args); }) as typeof add;
  signal.removeEventListener = ((...args: Parameters<typeof remove>) => { listening--; remove(...args); }) as typeof remove;
  for (let i = 0; i < 20; i++) await pause(1, signal);
  expect(listening).toBe(0);
  const long = pause(60_000, signal);
  expect(listening).toBe(1);
  stopping.abort();
  await long;
  await pause(60_000, signal);
  expect(listening).toBe(0);
});

describe('what a Signal message says', () => {
  const read = (...lines: SignalLine[]) => {
    const root = mkdtempSync(join(tmpdir(), 'signal-read-'));
    const queue = openQueue('signal', root);
    try { const directory = signalDirectory(queue); return lines.flatMap(line => readLine(line, directory)); } finally { queue.close(); rmSync(root, { recursive: true, force: true }); }
  };
  const said = (data: object) => read(from(DANA, data)).map(({ text, attachments }) => ({ text, attachments }))[0];

  test('every kind a person can send, in words', () => {
    expect(said({ message: 'look', attachments: [{ contentType: 'image/jpeg', caption: 'the lake' }, { contentType: 'video/mp4' }, { contentType: 'audio/aac', isVoiceNote: true }, { contentType: 'audio/mp3' }, { contentType: 'application/pdf', filename: 'plan.pdf' }] }))
      .toEqual({ text: 'look\nthe lake', attachments: ['photo', 'video', 'voice note', 'audio', 'document: plan.pdf'] });
    const long = 'long '.repeat(500);
    expect(said({ message: long, attachments: [{ contentType: 'text/x-signal-plain' }] })).toEqual({ text: long, attachments: [] });
    expect(said({ message: long.slice(0, 2000), attachments: [{ contentType: 'text/x-signal-plain' }] })).toEqual({ text: long.slice(0, 2000), attachments: ['the rest of a long text, which GBrain could not fetch'] });
    expect(said({ viewOnce: true, attachments: [{ contentType: 'image/jpeg' }] })).toEqual({ text: null, attachments: ['photo to view once'] });
    expect(said({ viewOnce: true })).toEqual({ text: null, attachments: ['photo or video to view once'] });
    expect(said({ reaction: { emoji: '❤️', isRemove: false } })).toEqual({ text: 'reacted with ❤️', attachments: [] });
    expect(said({ reaction: { emoji: '❤️', isRemove: true } })).toEqual({ text: 'took a reaction back', attachments: [] });
    expect(said({ sticker: { packId: 'x', stickerId: 1 } })).toEqual({ text: null, attachments: ['sticker'] });
    expect(said({ contacts: [{ name: { given: 'Charlie', family: 'Example' }, phone: [{ value: '+15550002222' }], email: [{ value: 'charlie@example.com' }] }] })).toEqual({ text: null, attachments: ['contact: Charlie Example (+15550002222, charlie@example.com)'] });
    expect(said({ pollCreate: { question: 'When?', options: ['Monday', 'Friday'] } })).toEqual({ text: 'Poll: When?\n- Monday\n- Friday', attachments: [] });
    expect(said({ pollVote: {} })?.text).toBe('voted in a poll');
    expect(said({ payment: { note: 'lunch' } })).toEqual({ text: 'lunch', attachments: ['payment'] });
    expect(said({ aKindOfTomorrow: {} })).toEqual({ text: null, attachments: ['something GBrain can’t show yet'] });
    for (const quiet of [{ isExpirationUpdate: true }, { isEndSession: true }, { isProfileKeyUpdate: true }, { groupCallUpdate: { eraId: 'x' } }, { pinMessage: {} }, { groupInfo: { ...DAY, type: 'UPDATE' } }]) expect(said(quiet)).toBeUndefined();
    expect(read({ account: OWNER.number, envelope: { ...DANA, timestamp: T0, callMessage: { offerMessage: {} } } })[0]).toMatchObject({ direction: 'in', attachments: ['call'] });
  });

  test('names stand where people are mentioned', () => {
    const [, message] = read(from(EVE, { message: 'x' }), from(DANA, { message: '👋 \uFFFC and \uFFFC, hi', mentions: [{ uuid: EVE.sourceUuid, number: null, start: 3, length: 1 }, { uuid: '99999999-9999-4999-8999-999999999999', number: '+15550004444', start: 9, length: 1 }] }));
    expect(message!.text).toBe('👋 @Eve and @+15550004444, hi');
  });

  test('an edit and a deletion name the message they change; the owner’s own look the same from another device', () => {
    const edit = { targetSentTimestamp: T0, dataMessage: { timestamp: T0 + 60_000, message: 'better' } };
    const [incoming, own, gone, byAdmin] = read(
      { account: OWNER.number, envelope: { ...DANA, timestamp: T0 + 60_000, editMessage: edit } },
      sent({ destinationNumber: DANA.sourceNumber, destinationUuid: DANA.sourceUuid, editMessage: edit }, T0 + 60_000),
      from(DANA, { remoteDelete: { targetTimestamp: T0 } }, T0 + 1), from(EVE, { groupInfo: DAY, adminDelete: { targetTimestamp: T0 } }, T0 + 2));
    expect(incoming).toMatchObject({ direction: 'in', text: 'better', sentAt: '2026-12-20T18:01:00.000Z', change: { kind: 'edited', sentAt: '2026-12-20T18:00:00.000Z' } });
    expect(own).toMatchObject({ direction: 'out', chat: DANA.sourceNumber, text: 'better', change: { kind: 'edited' } });
    expect(gone).toMatchObject({ text: null, change: { kind: 'deleted', sentAt: '2026-12-20T18:00:00.000Z' } });
    expect(byAdmin).toMatchObject({ group: true, change: { kind: 'deleted' } });
  });

  test('the same text sent to two chats in one moment is two messages, and a chat known by a hidden ID joins its number’s', () => {
    const keys = read(sent({ destinationNumber: DANA.sourceNumber, message: 'both' }), sent({ destinationUuid: EVE.sourceUuid, message: 'both' })).map(m => m.key);
    expect(new Set(keys).size).toBe(2);
    const incoming = [from(DANA, { message: 'both' }), from(DANA, { message: 'both', groupInfo: DAY })];
    expect(new Set(read(...incoming, ...incoming).map(m => m.key)).size).toBe(2);
    const chats = read(from({ ...DANA, sourceNumber: null }, { message: 'a' }), from(DANA, { message: 'b' }, T0 + 1), from({ ...DANA, sourceNumber: null }, { message: 'c' }, T0 + 2)).map(m => m.chat);
    expect(chats).toEqual([DANA.sourceUuid, DANA.sourceNumber, DANA.sourceNumber]);
    expect(read(sent({ destinationNumber: OWNER.number, message: 'milk' }))[0]).toMatchObject({ chatName: 'Note to Self', direction: 'out' });
  });
});

describe('the signal-cli download', () => {
  const tar = (name: string, content: Buffer) => {
    const header = Buffer.alloc(512);
    header.write(name, 0); header.write('0000755\0', 100); header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124); header.write('0', 156);
    return gzipSync(Buffer.concat([header, content, Buffer.alloc((512 - content.length % 512) % 512 + 1024)]));
  };
  const content = Buffer.from('#!/bin/sh\necho made up\n'.repeat(5000));
  const pin = (archive: Uint8Array, over = {}) => ({ name: 'signal-cli-test', url: 'https://example.com/signal-cli.tar.gz', file: 'signal-cli', bytes: content.length, sha256: createHash('sha256').update(archive).digest('hex'), ...over });

  test('is unpacked only when it is the pinned file, runs only for its owner, and is fetched once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'signal-program-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const archive = tar('signal-cli', content);
    let fetched = 0;
    const open = async () => { fetched++; return new Response(archive); };
    const path = await ensureProgram(pin(archive), root, open);
    expect(readFileSync(path)).toEqual(content);
    expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(await ensureProgram(pin(archive), root, open)).toBe(path);
    expect(fetched).toBe(1);
    await expect(ensureProgram(pin(archive, { sha256: '0'.repeat(64) }), root, open)).rejects.toThrow('checksum differs');
    const other = tar('../signal-cli', content);
    await expect(ensureProgram(pin(other), root, async () => new Response(other))).rejects.toThrow('does not hold what gbrain expects');
    const cut = gzipSync(Buffer.from(Bun.gunzipSync(archive)).subarray(0, 40_000));
    await expect(ensureProgram(pin(cut), root, async () => new Response(cut))).rejects.toThrow('cut off');
    await expect(ensureProgram(pin(archive, { name: 'gone' }), root, async () => new Response('', { status: 404 }))).rejects.toThrow('404');
    expect(readdirSync(root)).toHaveLength(1);
    const newer = tar('signal-cli', content);
    await ensureProgram(pin(newer, { name: 'signal-cli-newer' }), root, async () => new Response(newer));
    expect(readdirSync(root)).toEqual([expect.stringContaining('signal-cli-newer')]);
    expect(SIGNAL_CLI.url).toStartWith('https://github.com/AsamK/signal-cli/releases/download/v0.14.11/');
  });
});
