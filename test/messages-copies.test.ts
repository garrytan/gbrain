/** A brain or a message file put back to an older copy, a page or a source the owner removed: no message is lost, and none is doubled without need. */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noteStart } from '../src/core/messages/gap.ts';
import { chatKey } from '../src/core/messages/page.ts';
import { messagesReport } from '../src/core/messages/report.ts';
import { openQueue, type MessageQueue } from '../src/core/messages/queue.ts';
import { RETRY_MS, saveWaiting } from '../src/core/messages/save.ts';
import { finishRun, messageConnection, startRun, turnOn } from '../src/core/messages/status.ts';
import { accountIn, claimQueue, messageCollector, messageSource } from '../src/core/messages/source.ts';
import { memoryBrain, message, saveInto, sourcesMade, times } from './helpers/message-brain.ts';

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

const DAY_PAGE = `${chatKey('whatsapp', 'chat-a@example')}/2026-12-20`;

test('another brain, or one put back to before the link, gets what arrives from then on, and the rest only if its owner says so', async () => {
  turnOn(queue, '…9999');
  const other = (chat: string) => `${chatKey('whatsapp', chat)}/2026-12-20`;
  queue.receive(['on a page', 'deleted', 'purged'].map(text => message({ text, chat: `${text}@example` })), 1000);
  await brain.save(queue);
  await brain.delete(other('deleted@example'));
  brain.store.removeForGood(brain.source, other('purged@example'));
  await brain.save(queue);
  queue.receive([message({ text: 'not saved yet' })], 2000);

  const first = brain;
  brain = memoryBrain();
  await claimQueue(queue, sourcesMade(brain.store));
  queue.set('taken', JSON.stringify({ ...JSON.parse(queue.get('taken')!), at: 5000 }));
  // Its server starts once more before the first save.
  await claimQueue(queue, sourcesMade(brain.store));
  queue.receive([message({ text: 'new' })], 6000);
  for (let i = 0; i < 3; i++) await brain.save(queue);
  expectOnce('new');
  expect(brain.text()).not.toMatch(/on a page|deleted|purged|not saved yet/);
  expect(messageConnection(queue)).toMatchObject({ unsaved_messages: 0, possible_gap: null, kept_back: { until: new Date(5000).toISOString(), messages: 2 } });
  expect(messagesReport(root, Date.now()).linked[0]).toContain('gbrain config set messages.whatsapp.pages_from 2000-01-01T00:00:00Z');

  const all = { pagesFrom: '1970-01-01T00:00:00.000Z' };
  for (let i = 0; i < 2; i++) await brain.save(queue, all);
  expectOnce('on a page', 'not saved yet', 'new');
  expect(brain.text()).not.toMatch(/deleted|purged/);
  expect(messagesReport(root, Date.now()).linked[0]).not.toContain('began to save it');

  // Back to the first brain: it has its own pages still, and gets what comes from then on.
  brain = first;
  queue.receive([message({ text: 'only the second has it' })], Date.now() - 60_000);
  await claimQueue(queue, sourcesMade(brain.store));
  queue.receive([message({ text: 'back again' })], Date.now() + 1000);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expectOnce('on a page', 'back again');
  expect(brain.text()).not.toMatch(/: deleted|: purged|only the second has it/);
});

test('messages that a brain never got to save stay off another one too', async () => {
  await claimQueue(queue, sourcesMade(brain.store));
  queue.receive([message({ text: 'for the first' })], 1000);
  brain = memoryBrain();
  await claimQueue(queue, sourcesMade(brain.store));
  queue.receive([message({ text: 'new' })], Date.now() + 1000);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expectOnce('new');
  expect(brain.text()).not.toContain('for the first');
});

test('a brain that takes the messages over begins with its own time, not with the one of a brain before it', async () => {
  await claimQueue(queue, sourcesMade(brain.store));
  await claimQueue(queue, sourcesMade(memoryBrain().store));
  queue.set('taken', JSON.stringify({ ...JSON.parse(queue.get('taken')!), at: 5000 }));
  queue.receive([message({ text: 'for the second' })], 6000);
  brain = memoryBrain();
  await claimQueue(queue, sourcesMade(brain.store));
  queue.receive([message({ text: 'for the third' })], Date.now() + 1000);
  await brain.save(queue);
  expectOnce('for the third');
  expect(brain.text()).not.toContain('for the second');
});

test('a page over 1 MB that nobody removed takes what is sent late, also after an older file was put back', async () => {
  turnOn(queue, '…9999');
  queue.receive([message({ text: 'one' })]);
  const older = copyFile();
  await brain.save(queue);
  await brain.write(DAY_PAGE, before => before.replace('\n---\n', `\n---\n\n${'x'.repeat(1024 * 1024)}\n`));
  putBack(older);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  queue.receive([message({ text: 'late' })]);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expectOnce('one', 'late');
  expect(messageConnection(queue).possible_gap).toBeNull();
  expect(queue.removed().size).toBe(0);
});

test('a day deleted long after it was saved stays off too, with a new message file and once the brain has cleaned up', async () => {
  const gone = message({ text: 'gone' });
  queue.receive([gone]);
  await brain.save(queue, { now: () => Date.now() - 40 * DAY });
  await queue.forgetSaved();
  await brain.delete(DAY_PAGE);
  await brain.save(queue);
  const cleaned = brain.store.backup() as Map<string, { deleted: Map<string, string> }>;
  for (const own of cleaned.values()) own.deleted.clear();
  brain.store.restore(cleaned);
  queue.close();
  rmSync(join(root, 'whatsapp'), { recursive: true });
  queue = openQueue('whatsapp', root);
  queue.receive([gone]);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expect(brain.text()).not.toContain('gone');
  expect(messageConnection(queue).possible_gap).toEqual({ from: gone.sentAt, to: gone.sentAt });
});

test('with many pages the removed ones are looked for every hour', async () => {
  queue.receive([message({ text: 'gone' })]);
  await brain.save(queue);
  await brain.save(queue);
  queue.set('looked', JSON.stringify({ at: Date.now() - 30 * 60_000, pages: 501 }));
  await brain.delete(DAY_PAGE);
  await brain.save(queue);
  expect(queue.removed().size).toBe(0);
  await brain.save(queue, { now: () => Date.now() + 31 * 60_000 });
  expect([...queue.removed()]).toEqual([DAY_PAGE]);
});

test('a brain put back to between the link and its first save gets everything', async () => {
  const sources = sourcesMade(brain.store);
  await claimQueue(queue, sources);
  const claim = queue.get('claim')!;
  queue.receive([message({ text: 'one' })]);
  await brain.save(queue);
  brain = memoryBrain();
  await sourcesMade(brain.store).add(claim);
  await claimQueue(queue, sourcesMade(brain.store));
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expectOnce('one');
});

describe.each(['deleted', 'removed for good'])('a day that was %s', how => {
  const remove = async (item: string) => { if (how === 'deleted') await brain.delete(item); else brain.store.removeForGood(brain.source, item); };

  test('stays off when the brain is put back to before it, and the other days come back', async () => {
    queue.receive([message({ text: 'older', sentAt: '2026-12-18T10:00:00Z' })]);
    await brain.save(queue);
    const older = brain.store.backup();
    queue.receive([message({ text: 'gone' }), message({ text: 'lost', sentAt: '2026-12-19T10:00:00Z' })]);
    await brain.save(queue);
    await remove(DAY_PAGE);
    await brain.save(queue);
    brain.store.restore(older);
    for (const text of ['new', 'newer']) {
      queue.receive([message({ text })]);
      for (let i = 0; i < 2; i++) await brain.save(queue);
    }
    expectOnce('older', 'lost', 'new', 'newer');
    expect(brain.text()).not.toContain('gone');
    expect(messageConnection(queue).possible_gap).toBeNull();
  });

  test.each(['put back', 'new'])('stays off with the message file %s, and a message that may have been on it is named', async file => {
    const gone = message({ text: 'gone' });
    const waited = message({ text: 'never on a page' });
    const other = message({ text: 'other day', sentAt: '2026-12-19T10:00:00Z' });
    queue.receive([gone, waited, other]);
    const older = copyFile();
    await brain.save(queue);
    await remove(DAY_PAGE);
    await brain.save(queue);
    if (file === 'put back') putBack(older);
    else {
      queue.close();
      rmSync(join(root, 'whatsapp'), { recursive: true });
      queue = openQueue('whatsapp', root);
      queue.receive([gone, waited, other]);
    }
    for (let i = 0; i < 2; i++) await brain.save(queue);
    expect(brain.text()).not.toMatch(/gone|never on a page/);
    expect(messageConnection(queue)).toMatchObject({ unsaved_messages: 0, possible_gap: { from: gone.sentAt, to: waited.sentAt } });
    queue.receive([message({ text: 'later', sentAt: new Date(Date.now() + 60_000).toISOString() })]);
    for (let i = 0; i < 2; i++) await brain.save(queue);
    expectOnce('other day', 'later');
  });

  test.each([false, true])('stays off when the brain lost its position and the message file is an older one, with a sync first: %p', async syncs => {
    await brain.save(queue);
    queue.receive([message({ text: 'gone' })]);
    const older = copyFile();
    await brain.save(queue);
    await remove(DAY_PAGE);
    await brain.save(queue);
    putBack(older);
    const { queueId } = queue;
    queue.set('account', '15550009999');
    queue.set('brain', 'brain-a');
    // As a file from the middle of the first save has it.
    queue.set('first_save', '1');
    await brain.store.withAccount(brain.source, async run => { await run.keep(null); });
    if (syncs) await brain.store.withAccount(brain.source, run => messageCollector('whatsapp', root).collect(run));
    for (let i = 0; i < 2; i++) await brain.save(queue);
    expect(queue.queueId).not.toBe(queueId);
    expect(brain.pages()).toEqual([]);
    expect(messageConnection(queue)).toMatchObject({ unsaved_messages: 0, possible_gap: { from: expect.any(String) } });
    queue.receive([message({ text: 'other day', sentAt: '2026-12-28T10:00:00Z' })]);
    await brain.save(queue);
    expectOnce('other day');
  });

  test('goes on beside the page for what is sent after the older file was put back', async () => {
    const today = () => new Date().toISOString();
    queue.receive([message({ text: 'gone', sentAt: today() })]);
    const older = copyFile();
    await brain.save(queue);
    await remove(`${chatKey('whatsapp', 'chat-a@example')}/${today().slice(0, 10)}`);
    await brain.save(queue);
    putBack(older);
    await brain.save(queue);
    queue.receive([message({ text: 'later', sentAt: today() })]);
    for (let i = 0; i < 2; i++) await brain.save(queue);
    expectOnce('later');
    expect(brain.text()).not.toContain('gone');
  });
});

test('a server that gives the messages away while it notes whose they are, or makes their source, changes nothing more in their file', async () => {
  queue.receive([message({ text: 'of the first brain' })]);
  await claimQueue(queue, sourcesMade(brain.store));
  await brain.save(queue);
  const whose = () => ['claim', 'source', 'taken', 'moved'].map(key => queue.get(key));
  const before = whose();
  const other = memoryBrain();
  const list = sourcesMade(other.store);
  for (const work of [
    (signal: AbortSignal, sources: typeof list) => claimQueue(queue, sources, signal),
    (signal: AbortSignal, sources: typeof list) => messageSource(other.store, queue, '15550009999', { name: 'brain-a', sources, signal }, {}).then(() => {}),
  ]) {
    const over = new AbortController();
    await work(over.signal, { has: list.has, add: async made => { await list.add(made); over.abort(); } }).catch(() => {});
    expect(over.signal.aborted).toBe(true);
    expect(whose()).toEqual(before);
  }
});

test('a save that is over while the brain still answers changes nothing more in the message file', async () => {
  queue.receive([message({ text: 'of the first brain' })]);
  await claimQueue(queue, sourcesMade(brain.store));
  await brain.save(queue);
  const other = memoryBrain();
  const over = new AbortController();
  await brain.store.withAccount(brain.source, run => saveWaiting(queue, { ...run, items: async function* () {
    over.abort();
    await saveInto(other.store, queue);
    yield* [];
  } }, { timezone: 'UTC', allGroups: true, pagesFrom: '2026-01-01T00:00:00Z' }).then(() => {}), { signal: over.signal });
  expect(queue.get('moved')).not.toBeNull();
  for (let i = 0; i < 2; i++) await other.save(queue);
  expect(other.pages()).toEqual([]);
  expect(messageConnection(queue)).toMatchObject({ kept_back: { messages: 1 } });
});

test('a deleted day that the owner restores takes its messages again', async () => {
  queue.receive([message({ text: 'one' })]);
  await brain.save(queue);
  const page = brain.pages()[0]!;
  await brain.delete(DAY_PAGE);
  await brain.save(queue);
  await brain.store.withAccount(brain.source, async run => { await run.savePage({ ...page, path: `${page.slug}.md` }); });
  queue.receive([message({ text: 'two' })]);
  await brain.save(queue);
  const older = brain.store.backup();
  queue.receive([message({ text: 'three' })]);
  await brain.save(queue);
  brain.store.restore(older);
  for (let i = 0; i < 2; i++) await brain.save(queue);
  expectOnce('one', 'two', 'three');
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
