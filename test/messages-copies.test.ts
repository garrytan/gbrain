/** A brain or a message file put back to an older copy, a page or a source the owner removed: no message is lost, and none is doubled without need. */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noteStart } from '../src/core/messages/gap.ts';
import { chatKey } from '../src/core/messages/page.ts';
import { openQueue, type MessageQueue } from '../src/core/messages/queue.ts';
import { RETRY_MS } from '../src/core/messages/save.ts';
import { finishRun, messageConnection, startRun, turnOn } from '../src/core/messages/status.ts';
import { accountIn, messageCollector } from '../src/core/messages/source.ts';
import { memoryBrain, message, saveInto, times } from './helpers/message-brain.ts';

const DAY = 86_400_000;
let root: string;
let queue: MessageQueue;
let brain: ReturnType<typeof memoryBrain>;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-message-copies-')); queue = openQueue('whatsapp', root); brain = memoryBrain(); });
afterEach(() => { queue.close(); rmSync(root, { recursive: true, force: true }); });

const file = () => join(root, 'whatsapp/queue.sqlite');
/** An older copy of the message file, and putting it back. */
const copyFile = () => { const to = join(root, 'copy.sqlite'); rmSync(to, { force: true }); queue.db.query('VACUUM INTO ?').run(to); return to; };
const putBack = (copy: string) => { queue.close(); for (const end of ['', '-wal', '-shm']) rmSync(file() + end, { force: true }); copyFileSync(copy, file()); queue = openQueue('whatsapp', root); };
const expectOnce = (...texts: string[]) => { for (const text of texts) expect([text, times(brain.text(), `: ${text}\n`)]).toEqual([text, 1]); };

test('a brain put back to an older copy gets what it lost from the message file, once', async () => {
  queue.receive([message({ text: 'one' })]);
  await brain.save(queue);
  const older = brain.store.backup();
  queue.receive([message({ text: 'two' }), message({ text: 'other chat', chat: 'chat-b@example' })]);
  await brain.save(queue);
  brain.store.restore(older);
  expect(brain.text()).not.toContain('two');
  queue.receive([message({ text: 'three' })]);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expectOnce('one', 'two', 'three', 'other chat');
  expect(queue.unsavedCount()).toBe(0);
});

test('another brain, or one put back to before the link, gets everything the message file still has', async () => {
  queue.receive([message({ text: 'one' }), message({ text: 'two', chat: 'chat-b@example' })]);
  await brain.save(queue);
  brain = memoryBrain();
  queue.receive([message({ text: 'three' })]);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expectOnce('one', 'two', 'three');
  expect(messageConnection(queue).possible_gap).toBeNull();
});

test('a brain that forgot its receipts and kept its pages gets nothing twice', async () => {
  queue.receive([message({ text: 'one' }), message({ text: 'yes' }), message({ text: 'yes', sentAt: '2026-12-20T18:30:00Z' })]);
  await brain.save(queue);
  const { source } = brain;
  const [page] = brain.pages();
  brain.store.removeSource(source);
  const again = await brain.store.openSource({ account: source.account, ownerOnly: true, settings: source.settings });
  await brain.store.withAccount(again, async run => { await run.savePage({ ...page!, path: `${page!.slug}.md` }); await run.keep({ last: queue.queueId, queues: {}, report: null }); });
  queue.receive([message({ text: 'new' })]);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expectOnce('one', 'new');
  expect(times(brain.text(), ': yes\n')).toBe(2);
});

test('a message file put back to an older copy adds nothing twice, and what arrives after it is saved', async () => {
  queue.receive([message({ text: 'one' })]);
  await brain.save(queue);
  queue.receive([message({ text: 'waited in the copy' })]);
  const older = copyFile();
  await brain.save(queue);
  queue.receive([message({ text: 'only the brain has it' })]);
  await brain.save(queue);
  putBack(older);
  queue.receive([message({ text: 'after it' })]);
  for (let i = 0; i < 3; i++) await brain.save(queue);
  expectOnce('one', 'waited in the copy', 'only the brain has it', 'after it');
  expect(queue.unsavedCount()).toBe(0);
});

test('two copies of one message file that go on apart each keep what they received', async () => {
  queue.receive([message({ text: 'shared' })]);
  const copy = copyFile();
  await brain.save(queue);
  putBack(copy);
  queue.receive([message({ text: 'by the copy' })]);
  for (let i = 0; i < 3; i++) await brain.save(queue);
  expectOnce('shared', 'by the copy');
});

test('a page whose text the owner changed never swallows a message that reads the same', async () => {
  queue.receive([message({ text: 'yes', sentAt: '2026-12-20T18:00:00Z' })]);
  await brain.save(queue);
  const { item } = brain.pages()[0]!;
  await brain.write(item, before => before.replace(': yes\n', ': no\n'));
  queue.set('compare_before', new Date(Date.parse('2026-12-21T00:00:00Z')).toISOString());
  queue.receive([message({ text: 'yes', sentAt: '2026-12-20T18:00:30Z' })]);
  await brain.save(queue);
  expectOnce('yes', 'no');
});

test('a deleted page stays deleted, what arrives later gets a page of its own, and restoring the first shows both', async () => {
  queue.receive([message({ text: 'deleted' })]);
  await brain.save(queue);
  const day = `${chatKey('whatsapp', 'chat-a@example')}/2026-12-20`;
  const older = brain.store.backup();
  await brain.delete(day);
  queue.receive([message({ text: 'later' })]);
  await brain.save(queue);
  queue.receive([message({ text: 'even later' })]);
  await brain.save(queue);
  expect(brain.pages().map(page => page.item)).toEqual([`${day}/2`]);
  expectOnce('later', 'even later');
  expect(brain.text()).not.toContain(': deleted');
  brain.store.restore(older);
  await brain.save(queue);
  expectOnce('deleted', 'later', 'even later');
});

test('a page removed for good gets nothing more, and the day goes on beside it', async () => {
  queue.receive([message({ text: 'gone' })]);
  await brain.save(queue);
  const day = `${chatKey('whatsapp', 'chat-a@example')}/2026-12-20`;
  brain.store.removeForGood(brain.source, day);
  queue.receive([message({ text: 'later' })]);
  await brain.save(queue);
  expectOnce('later');
  expect(brain.text()).not.toContain('gone');
});

test('a source the owner removed isn’t filled again; new messages get a new one', async () => {
  queue.receive([message({ text: 'removed' }), message({ text: 'also', chat: 'chat-b@example' })]);
  await brain.save(queue);
  brain.store.removeSource(brain.source);
  queue.receive([message({ text: 'new' })]);
  for (let i = 0; i < 3; i++) await brain.save(queue);
  expectOnce('new');
  expect(brain.text()).not.toMatch(/removed|also/);
  // The new source is put back to an older copy like any other.
  const older = brain.store.backup();
  queue.receive([message({ text: 'newer' })]);
  await brain.save(queue);
  brain.store.restore(older);
  await brain.save(queue);
  expectOnce('new', 'newer');
});

test('what a brain lost after the file had forgotten it is named with its time', async () => {
  const empty = async () => { await saveInto(brain.store, queue); };
  await empty();
  const older = brain.store.backup();
  const now = Date.now();
  queue.receive([message({ text: 'long ago', sentAt: '2026-10-01T10:00:00Z' })]);
  await brain.save(queue, { now: () => now - 40 * DAY });
  await queue.forgetSaved(now);
  queue.receive([message({ text: 'recent' })]);
  brain.store.restore(older);
  await brain.save(queue);
  expectOnce('recent');
  expect(messageConnection(queue).possible_gap).toEqual({ from: '2026-10-01T10:00:00.000Z', to: '2026-10-01T10:00:00.000Z' });
});

test('a day that came back without its later messages is named too, and one that has them is not', async () => {
  const now = Date.now();
  const on = (time: string) => `2026-10-01T${time}:00Z`;
  const long = { now: () => now - 40 * DAY };
  queue.receive([message({ text: 'morning', sentAt: on('08:00') })]);
  await brain.save(queue, long);
  const older = brain.store.backup();
  queue.receive([message({ text: 'noon', sentAt: on('12:00') }), message({ text: 'evening', sentAt: on('18:30') })]);
  await brain.save(queue, long);
  await queue.forgetSaved(now);
  const whole = brain.pages()[0]!;
  brain.store.restore(older);
  await brain.save(queue);
  expect(messageConnection(queue).possible_gap).toEqual({ from: '2026-10-01T12:00:00.000Z', to: '2026-10-01T18:30:00.000Z' });
  // The pages without what the brain knew of them, and a server that has moved to another time zone.
  queue.set('gap', null);
  await brain.store.withAccount(brain.source, async run => { await run.savePage({ ...whole, path: `${whole.slug}.md` }); await run.keep({ last: queue.queueId, queues: {}, report: null }); });
  await brain.save(queue, { timezone: 'Asia/Tokyo' });
  expect(messageConnection(queue).possible_gap).toBeNull();
});

test('a lost message file is noticed, with the time since its last report', async () => {
  const last = Date.now() - 3 * 3_600_000;
  turnOn(queue, '…9999');
  finishRun(queue, startRun(queue), { ok: true, received: 0 }, 1000, last);
  await brain.save(queue);
  queue.close();
  rmSync(join(root, 'whatsapp'), { recursive: true });
  queue = openQueue('whatsapp', root);
  turnOn(queue, '…9999');
  finishRun(queue, startRun(queue), { ok: true, received: 0 }, 1000);
  await brain.save(queue);
  const gap = messageConnection(queue).possible_gap!;
  expect(Date.parse(gap.from)).toBeLessThanOrEqual(last);
  expect(Date.parse(gap.to)).toBeGreaterThan(last);
});

test('an older message file that a sync saves from before the server starts is noticed all the same', async () => {
  const HOUR = 3_600_000;
  const at = Date.now() - 6 * HOUR;
  const report = (when: number) => finishRun(queue, startRun(queue), { ok: true, received: 0 }, 1000, when);
  const sync = () => brain.store.withAccount(brain.source, run => messageCollector('whatsapp', root).collect(run));
  queue.set('account', '15550009999'); queue.set('brain', 'brain-a');
  turnOn(queue, '…9999');
  report(at);
  queue.receive([message({ text: 'first' })]);
  await brain.save(queue);
  const older = copyFile();
  queue.receive([message({ text: 'second' }), message({ text: 'only in the file', chat: 'group-a@example', group: true })]);
  report(at + 3 * HOUR);
  await brain.save(queue);
  putBack(older);
  for (let i = 0; i < 2; i++) await sync();
  noteStart(queue);
  await sync();
  report(at + 5 * HOUR);
  await sync();
  expect(messageConnection(queue).possible_gap).toEqual({ from: new Date(at).toISOString(), to: new Date(at + 5 * HOUR).toISOString() });
  queue.set('gap', null);
  report(at + 6 * HOUR);
  for (let i = 0; i < 2; i++) await sync();
  expect(messageConnection(queue).possible_gap).toBeNull();
});

test('a page that is turned down waits and is tried under a new ID', async () => {
  queue.receive([message({ text: 'waits' })]);
  const day = `${chatKey('whatsapp', 'chat-a@example')}/2026-12-20`;
  brain.store.refuse(day, { code: 'too_odd', message: 'Not this one.' });
  let now = Date.now();
  expect(await brain.save(queue, { now: () => now })).toEqual({ saved: 0, failed: 1, unsaved: 1 });
  expect(messageConnection(queue).problem).toMatchObject({ code: 'save_failed', message: 'Not this one.' });
  brain.store.refuse(day, null);
  now += RETRY_MS[0]!;
  expect(await brain.save(queue, { now: () => now })).toEqual({ saved: 1, failed: 0, unsaved: 0 });
  expectOnce('waits');
});

test('text a managed brain has taken and not written yet is added once', async () => {
  brain.store.holdSaves();
  queue.receive([message({ text: 'on its way' })]);
  let now = Date.now();
  expect(await brain.save(queue, { now: () => now })).toMatchObject({ failed: 1, unsaved: 1 });
  brain.store.settle();
  now += RETRY_MS[0]!;
  expect(await brain.save(queue, { now: () => now })).toMatchObject({ saved: 1, unsaved: 0 });
  expectOnce('on its way');
});

test('two numbers have a queue and a source each, also for the same chat', async () => {
  const second = openQueue('whatsapp:work', root);
  const other = memoryBrain();
  Object.assign(other, { store: brain.store });
  queue.receive([message({ text: 'to the first' })]);
  second.receive([message({ text: 'to the second' })]);
  await brain.save(queue);
  const { source } = await saveInto(brain.store, second, { account: '15550008888' });
  expect([brain.source, source].map(s => [s.id, s.account.label, s.ownerOnly])).toEqual([['whatsapp', '…9999', true], ['whatsapp-work', '…8888', true]]);
  expect(brain.text()).not.toContain('second');
  expect(brain.store.pages(source).map(p => p.markdown).join()).toContain('to the second');
  expect(JSON.stringify(await brain.store.sources())).not.toMatch(/1555000/);
  second.close();
});

test('gbrain sync saves what the server left, into the same source, and nothing of another brain', async () => {
  queue.set('account', '15550009999'); queue.set('brain', 'brain-a');
  await brain.save(queue);
  queue.receive([message({ text: 'left by the server' })]);
  const sync = () => brain.store.withAccount(brain.source, run => messageCollector('whatsapp', root).collect(run));
  queue.set('brain', 'brain-b');
  await sync();
  expect(brain.text()).toBe('');
  queue.set('brain', 'brain-a');
  await sync();
  expectOnce('left by the server');
  expect(brain.source.account).toEqual(accountIn('whatsapp', '15550009999'));
});

test('a file from before the first release opens, and what it had not saved yet is saved', async () => {
  queue.close();
  rmSync(join(root, 'whatsapp'), { recursive: true });
  mkdirSync(join(root, 'whatsapp'));
  const old = new Database(file(), { create: true });
  old.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, chat TEXT NOT NULL, sent_at TEXT NOT NULL, body TEXT NOT NULL, received_at INTEGER NOT NULL, batch TEXT, saved_at INTEGER, held INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE batches (id TEXT PRIMARY KEY, slug TEXT NOT NULL, head TEXT NOT NULL, text TEXT NOT NULL, mode TEXT NOT NULL, created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL DEFAULT 0, error_code TEXT, error_message TEXT, failing_since INTEGER, saved_at INTEGER);
    CREATE TABLE pages (slug TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
    CREATE TABLE state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    INSERT INTO batches(id,slug,head,text,mode,created_at) VALUES('b1','whatsapp/x/2026-12-20','h','t','create',1),('b2','whatsapp/x/2026-12-20','h','t','append',1);
    UPDATE batches SET saved_at=5 WHERE id='b1';`);
  const put = old.query('INSERT INTO messages(key,chat,sent_at,body,received_at,batch,saved_at) VALUES(?,?,?,?,1,?,?)');
  const add = (text: string, batch: string | null, saved: number | null) => { const { senderSaved: _, ...m } = message({ text }); put.run(m.key, m.chat, m.sentAt, JSON.stringify(m), batch, saved); };
  add('saved before', 'b1', 5); add('in an open batch', 'b2', null); add('waiting', null, null);
  old.close();
  queue = openQueue('whatsapp', root);
  await brain.save(queue);
  expectOnce('in an open batch', 'waiting');
  expect(brain.text()).not.toContain('saved before');
});

test('a long history that came newest first is on its pages in the order it was written', async () => {
  const at = (n: number) => new Date(Date.parse('2026-12-20T09:00:00Z') + n * 1000).toISOString();
  const chats = Array.from({ length: 60 }, (_, n) => `chat-${n}@example`);
  const part = (from: number, to: number) => chats.flatMap(chat => Array.from({ length: to - from }, (_, n) => message({ chat, text: `line ${String(from + n).padStart(2, '0')}`, sentAt: at(from + n) })));
  queue.receive(part(10, 20));
  queue.receive(part(0, 10));
  await brain.save(queue);
  const pages = brain.pages();
  expect(pages.length).toBe(60);
  for (const page of pages) { const lines = [...page.markdown.matchAll(/line \d\d/g)].map(found => found[0]); expect(lines).toEqual([...lines].sort()); expect(lines.length).toBe(20); }
});

test('a person first known by a hidden ID is one person once the number is known', async () => {
  const group = { chat: 'group@example', group: true, senderName: 'Dana Example' };
  queue.receive([message({ ...group, direction: 'out', sender: null, text: 'hello' }), message({ ...group, sender: '900000000001111@lid', text: 'before' })]);
  queue.link('900000000001111@lid', '15550001111@s.whatsapp.net');
  queue.receive([message({ ...group, sender: '15550001111@s.whatsapp.net', text: 'after' })]);
  await brain.save(queue);
  expect(brain.text()).toContain('**Dana Example** (');
  expect(brain.text()).not.toContain('Dana Example ·');
});

test('a group whose history comes again after its people became contacts is on the page once', async () => {
  const at = '2026-12-20T18:00:00Z';
  const said = (number: string, senderName: string, senderSaved: boolean, text: string) => message({ chat: 'group@example', group: true, sender: `${number}@s.whatsapp.net`, senderName, senderSaved, text, sentAt: at });
  queue.receive([message({ chat: 'group@example', group: true, direction: 'out', sender: null, text: 'hello', sentAt: at }), said('15550002222', 'Dana', false, 'one'), said('15550002222', 'Dana', false, 'yes'), said('15550003333', 'Erin', false, 'yes')]);
  await brain.save(queue);
  expect(times(brain.text(), ': yes\n')).toBe(2);
  queue.close();
  rmSync(join(root, 'whatsapp'), { recursive: true });
  queue = openQueue('whatsapp', root);
  queue.receive([message({ chat: 'group@example', group: true, direction: 'out', sender: null, text: 'hello', sentAt: at }), said('15550002222', 'Dana Example', true, 'one'), said('15550002222', 'Dana Example', true, 'yes'),
    said('15550003333', 'Erin Example', true, 'yes'), said('15550004444', 'Finn Example', true, 'yes')]);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expectOnce('hello', 'one');
  expect(times(brain.text(), ': yes\n')).toBe(3);
  expect(brain.text()).toContain('**Finn Example** (');
});
