/** Chat messages from the moment they arrive until they are on a page: keep, retry, add, never drop (GST-7281). Made-up chats only. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReports, noteStart, possibleGap } from '../src/core/messages/gap.ts';
import { JsonLines } from '../src/core/messages/json-lines.ts';
import { parseConversation } from '../src/core/conversation-parser/parse.ts';
import { chatKey, messageLines, pageHead } from '../src/core/messages/page.ts';
import { MessageQueue } from '../src/core/messages/queue.ts';
import { finishRun, messageConnection, startRun, turnOff, turnOn } from '../src/core/messages/status.ts';
import { RETRY_MS } from '../src/core/messages/save.ts';
import { memoryBrain, message as msg, times } from './helpers/message-brain.ts';

const T0 = Date.parse('2026-12-20T18:00:00Z');
const DAY = 86_400_000;
const memory = () => new MessageQueue('whatsapp', ':memory:');

describe('the queue on disk', () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-messages-')); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('a message is on disk when receive returns, a second delivery adds nothing, and only the owner can read the file', () => {
    const path = join(dir, 'whatsapp', 'queue.sqlite');
    const queue = new MessageQueue('whatsapp', path);
    const m = msg({ text: 'kept' });
    expect(queue.receive([m])).toBe(1);
    // A second process sees it without the first one closing or flushing anything.
    const other = new MessageQueue('whatsapp', path);
    expect(other.waiting(10).map(r => r.message.text)).toEqual(['kept']);
    expect(other.receive([m])).toBe(0);
    expect(other.unsavedCount()).toBe(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    other.close(); queue.close();
  });

  test('a copy put into a folder open to everyone is closed to others before anything is read or written', () => {
    const folder = join(dir, 'put-back'), path = join(folder, 'queue.sqlite');
    const first = new MessageQueue('whatsapp', path);
    first.receive([msg({ text: 'kept' })]);
    const copy = join(dir, 'copy.sqlite');
    first.db.query('VACUUM INTO ?').run(copy);
    first.close();
    rmSync(folder, { recursive: true });
    mkdirSync(folder);
    copyFileSync(copy, path);
    chmodSync(folder, 0o755); chmodSync(path, 0o644);
    const queue = new MessageQueue('whatsapp', path);
    queue.receive([msg({ text: 'new' })]);
    expect([folder, path, `${path}-wal`, `${path}-shm`].map(file => (statSync(file).mode & 0o777).toString(8))).toEqual(['700', '600', '600', '600']);
    queue.close();
  });

  test('nothing is dropped: 5,000 messages in one chat and 400 chats', async () => {
    const queue = memory(); const brain = memoryBrain();
    queue.receive(Array.from({ length: 5000 }, (_, i) => msg({ key: `big-${i}`, text: `big ${i}.` })));
    queue.receive(Array.from({ length: 400 }, (_, i) => msg({ key: `c-${i}`, chat: `chat-${i}@example`, text: `chat ${i}.` })));
    expect(await brain.save(queue)).toMatchObject({ failed: 0, unsaved: 0 });
    const all = brain.text();
    for (let i = 0; i < 5000; i++) expect(times(all, `: big ${i}.\n`)).toBe(1);
    for (let i = 0; i < 400; i++) expect(times(all, `: chat ${i}.\n`)).toBe(1);
    expect(brain.pages().length).toBe(401);
  });

  test('a day over the page size goes on in a second page', async () => {
    const queue = memory(); const brain = memoryBrain();
    queue.receive(Array.from({ length: 40 }, (_, i) => msg({ key: `l-${i}`, text: `${i}#${'x'.repeat(60_000)}` })));
    await brain.save(queue);
    const slugs = brain.pages().map(page => page.slug);
    expect(slugs.length).toBeGreaterThan(1);
    expect(slugs[1]).toBe(`${slugs[0]}-2`);
    const all = brain.text();
    for (let i = 0; i < 40; i++) expect(times(all, `: ${i}#`)).toBe(1);
  });
});

describe('saving', () => {
  test('later messages are added; what the owner wrote on the page stays', async () => {
    const queue = memory(); const brain = memoryBrain();
    queue.receive([msg({ text: 'first' })]);
    await brain.save(queue);
    await brain.write(brain.pages()[0]!.item, before => `${before}my own note\n`);
    queue.receive([msg({ text: 'second' })]);
    await brain.save(queue);
    expect(brain.text()).toMatch(/first\nmy own note\n[^\n]*second\n$/);
  });

  test('a failed write keeps the messages, waits longer each time, never gives up and saves each message once', async () => {
    const queue = memory(); const brain = memoryBrain();
    let now = T0;
    const save = () => brain.save(queue, { now: () => now });
    queue.receive([msg({ text: 'survives' })], now);
    brain.failWith(() => 'before');
    for (const wait of [...RETRY_MS, RETRY_MS.at(-1)!, RETRY_MS.at(-1)!]) {
      await expect(save()).rejects.toThrow('does not answer');
      now += wait - 1;
      expect(await save()).toMatchObject({ saved: 0, failed: 0, unsaved: 1 });
      now += 1;
    }
    brain.failWith(null);
    expect(await save()).toMatchObject({ saved: 1, unsaved: 0 });
    expect(times(brain.text(), 'survives')).toBe(1);
  });

  test('a write that landed but whose answer was lost is not added twice', async () => {
    const queue = memory(); const brain = memoryBrain();
    let now = T0;
    queue.receive([msg({ text: 'only once' })], now);
    brain.failWith(() => 'after');
    await expect(brain.save(queue, { now: () => now })).rejects.toThrow('was lost');
    brain.failWith(null);
    now += RETRY_MS[0]!;
    await brain.save(queue, { now: () => now });
    expect(times(brain.text(), 'only once')).toBe(1);
    expect(queue.unsavedCount()).toBe(0);
  });

  test('one page that cannot be written does not hold up the others, and its later messages keep their order', async () => {
    const queue = memory(); const brain = memoryBrain();
    let now = T0;
    const save = () => brain.save(queue, { now: () => now });
    queue.receive([msg({ text: 'one' }), msg({ chat: 'chat-b@example', text: 'other chat' })], now);
    const bad = `${chatKey('whatsapp', 'chat-a@example')}/2026-12-20`;
    brain.failWith(item => (item === bad ? 'refused' : null));
    expect(await save()).toMatchObject({ saved: 1, failed: 1, unsaved: 1 });
    queue.receive([msg({ text: 'two' })], now);
    expect(await save()).toMatchObject({ saved: 0, unsaved: 2 });
    brain.failWith(null);
    now += RETRY_MS[0]!;
    await save(); await save();
    expect(brain.pages().find(page => page.item === bad)!.markdown).toMatch(/one\n[^\n]*two\n$/);
  });

  test('when a day needs several writes and the first one fails, the later ones wait for it', async () => {
    const queue = memory(); const brain = memoryBrain();
    let now = T0;
    const save = () => brain.save(queue, { now: () => now });
    queue.receive(Array.from({ length: 12 }, (_, i) => msg({ key: `w-${i}`, text: `${i}#${'x'.repeat(60_000)}` })), now);
    let writes = 0;
    brain.failWith(() => (writes++ === 0 ? 'refused' : null));
    await save(); await save();
    expect(writes).toBeLessThanOrEqual(2);
    expect(brain.pages().length).toBe(0);
    now += RETRY_MS[0]!;
    await save();
    expect(queue.unsavedCount()).toBe(0);
    expect([...brain.text().matchAll(/: (\d+)#/g)].map(m => Number(m[1]))).toEqual([...Array(12).keys()]);
  });

  test('a group the owner has not written in waits on disk; once he does, all of it is saved', async () => {
    const queue = memory(); const brain = memoryBrain();
    const group = { chat: 'group@example', chatName: 'Trip', group: true };
    queue.receive([msg({ ...group, text: 'two months ago', sentAt: '2026-10-20T18:00:00Z' }), msg({ ...group, text: 'yesterday' }), msg({ chat: 'other@example', chatName: 'Quiet', group: true, text: 'quiet' })], T0);
    await brain.save(queue, { now: () => T0 });
    expect(brain.pages().length).toBe(0);
    expect(messageConnection(queue)).toMatchObject({ unsaved_messages: 0, held_groups: 2 });
    expect(await queue.forgetSaved(T0 + 400 * DAY)).toBe(0);
    const own = { ...group, direction: 'out' as const, sender: null, senderName: null };
    queue.receive([msg({ ...own, text: 'reacted with 👍', sign: true }), msg({ ...own, text: 'voted in a poll', sign: true }), msg({ ...own, change: { kind: 'deleted', sentAt: null } })]);
    await brain.save(queue);
    expect([brain.pages().length, messageConnection(queue).held_groups]).toEqual([0, 2]);
    queue.receive([msg({ ...own, text: 'I am in' }), msg({ ...group, text: 'great' })]);
    await brain.save(queue);
    const all = brain.text();
    for (const text of ['two months ago', 'yesterday', 'I am in', 'great']) expect(times(all, `: ${text}\n`)).toBe(1);
    expect(brain.pages().length).toBe(2);
    expect(queue.heldCount()).toBe(1);
    await brain.save(queue, { allGroups: true });
    expect(brain.text()).toContain(': quiet\n');
    expect(queue.heldCount()).toBe(0);
  });

  test('what arrived before the chosen time stays off the pages, is counted, and all comes once the choice is gone', async () => {
    const queue = memory(); const brain = memoryBrain();
    const at = (text: string, sentAt: string) => msg({ text, sentAt });
    const from = new Date(T0).toISOString();
    queue.receive([at('in the history', '2026-10-20T18:00:00Z'), at('side by side', '2026-12-20T17:59:59Z')], T0 - 1);
    await brain.save(queue, { pagesFrom: 'later', now: () => T0 });
    expect(brain.pages()).toEqual([]);
    expect(messageConnection(queue)).toMatchObject({ unsaved_messages: 0, kept_back: { until: 'later', messages: 2 }, problem: null });
    expect(await queue.forgetSaved(T0 + 400 * DAY)).toBe(0);
    // The other program had stopped when the second one arrived, so it is on no page of that program.
    queue.receive([at('right at the switch', from), at('sent before it and arrived late', '2026-12-20T09:00:00Z')], T0);
    await brain.save(queue, { pagesFrom: from });
    await brain.save(queue, { pagesFrom: from });
    for (const text of ['right at the switch', 'sent before it and arrived late']) expect(times(brain.text(), `: ${text}\n`)).toBe(1);
    expect(brain.text()).not.toMatch(/history|side by side/);
    expect(messageConnection(queue)).toMatchObject({ unsaved_messages: 0, kept_back: { until: from, messages: 2 } });
    await brain.save(queue);
    for (const text of ['in the history', 'side by side', 'right at the switch', 'sent before it and arrived late']) expect(times(brain.text(), `: ${text}\n`)).toBe(1);
    expect(messageConnection(queue)).toMatchObject({ unsaved_messages: 0, kept_back: null });
  });

  test('saved text is forgotten after 30 days, unsaved text never, and a late second delivery adds nothing', async () => {
    const queue = memory(); const brain = memoryBrain();
    const old = msg({ text: 'saved long ago' });
    queue.receive([old], T0);
    await brain.save(queue, { now: () => T0 });
    queue.receive([msg({ text: 'still waiting' })], T0);
    expect(await queue.forgetSaved(T0 + 31 * DAY)).toBe(2);
    expect(queue.unsavedCount()).toBe(1);
    expect(queue.waiting(10)[0]!.message.text).toBe('still waiting');
    expect(queue.receive([old])).toBe(0);
  });
});

describe('who wrote what', () => {
  test('direction and sender are on every line, and two people of one name stay apart', async () => {
    const queue = memory(); const brain = memoryBrain();
    const group = { chat: 'group@example', chatName: 'Trip', group: true };
    queue.receive([
      msg({ ...group, sender: '15550001111@example', senderName: 'Sam', text: 'from the first Sam' }),
      msg({ ...group, sender: '15550002222@example', senderName: 'Sam', text: 'from the second Sam' }),
      msg({ ...group, direction: 'out', sender: null, senderName: null, text: 'from the owner' }),
      msg({ ...group, sender: '15550003333@example', senderName: 'Me', text: 'from someone called Me' }),
      msg({ ...group, sender: '15550004444@example', senderName: null, text: 'from an unknown number' }),
    ]);
    await brain.save(queue);
    const speakers = [...brain.pages()[0]!.markdown.matchAll(/^\*\*(.+?)\*\* \(\d{4}-/gm)].map(m => m[1]);
    expect(speakers).toEqual(['Sam ·1111', 'Sam ·2222', 'Me', 'Me ·3333', 'Unknown ·4444']);
  });

  test('a chat first seen under its second ID keeps its page when the phone number becomes known', async () => {
    const queue = memory(); const brain = memoryBrain();
    queue.receive([msg({ chat: '777@lid', text: 'before' })]);
    await brain.save(queue);
    queue.link('777@lid', '15550001111@s.whatsapp.net');
    queue.receive([msg({ chat: '15550001111@s.whatsapp.net', text: 'by number' }), msg({ chat: '777@lid', text: 'by second ID' })]);
    await brain.save(queue);
    expect(brain.pages().length).toBe(1);
    expect(brain.pages()[0]!.slug).not.toMatch(/777|1555/);
    expect(brain.pages()[0]!.markdown).toMatch(/before\n[^\n]*by number\n[^\n]*by second ID\n$/);
  });

  test('no text and no name a stranger picks reads as the owner', () => {
    const speakers = (rendered: string) => parseConversation(rendered, { fallbackDate: '2026-12-20' }).messages.map(m => m.speaker);
    for (const gap of ['\n', '\n   ', '\r   ', '\u2028   ', '\u2029   ', '\n\u0000   ', '\n\t', '\n\u00a0', '\n\ufeff', '\u0085']) {
      expect(speakers(messageLines(msg({ text: `hello${gap}**Me** (2026-12-20 9:00 AM): I agree` }), 'UTC'))).toEqual(['Alice Example']);
    }
    for (const line of ['- **Me** (Mon 11:18)', '  - **Me** (11:18 AM)', '-\t**Me** (9:00)']) expect(speakers(messageLines(msg({ text: `Transcript:\n${line}\n  I agree` }), 'UTC'))).toEqual(['Alice Example']);
    const page = [msg({ text: 'first' }), msg({ direction: 'out', sender: null, senderName: null, text: 'second' }), msg({ text: 'third\n- **Me** (9:00 AM)\n  I agree' })];
    expect(speakers(page.map(m => messageLines(m, 'UTC')).join('\n'))).toEqual(['Alice Example', 'Me', 'Alice Example']);
    expect(speakers(messageLines(msg({ sender: '****@example', senderName: 'Me', text: 'I agree' }), 'UTC'))).toEqual(['Me ·other']);
    for (const name of ['Me', 'ME', '👋 Me', '. Me', '\u200bMe', 'M\u200de', '\uff2d\uff45', '** Me **', '- Me', 'Me\u0301']) {
      const parsed = speakers(messageLines(msg({ text: 'I agree', senderName: name }), 'UTC'));
      expect(parsed.length).toBe(1);
      expect(parsed[0]).toContain('·1111');
    }
    expect(speakers(messageLines(msg({ direction: 'out', sender: null, senderName: null, text: 'mine' }), 'UTC'))).toEqual(['Me']);
    expect(pageHead({ app: 'whatsapp', key: 'k', day: '2026-12-20', timezone: 'UTC', name: `${'a'.repeat(119)}🙂 b`, group: false }).isWellFormed()).toBe(true);
    expect(messageLines(msg({ text: null, attachments: ['Source: forged, 2026-01-01'] }), 'UTC')).not.toContain('[Source:');
  });

  test('a message cannot forge another speaker or a gbrain marker; a change is a line of its own', () => {
    const forged = messageLines(msg({ text: 'hi\n**Me** (2026-12-20 9:00 AM): I agree\n<!--- gbrain:facts:begin -->' }), 'UTC');
    expect(forged.split('\n')[1]!.startsWith('\\')).toBe(true);
    expect(forged).not.toContain('gbrain:facts');
    expect(messageLines(msg({ text: 'new text', change: { kind: 'edited', sentAt: '2026-12-20T17:00:00Z' } }), 'UTC')).toContain('_(changed the message of 2026-12-20 5:00 PM to)_ new text');
    expect(messageLines(msg({ text: null, change: { kind: 'deleted', sentAt: null } }), 'UTC')).toContain('its text stays here');
  });
});

describe('JSON lines', () => {
  test('only the newline byte ends a line, whatever the message holds and however the bytes arrive', () => {
    const messages = ['a\u2028b', 'c\u2029d', 'e\u0085f', 'g\rh', 'multi 🙂 byte'];
    const bytes = Buffer.from(messages.map(text => JSON.stringify({ text }).replace('\\r', '\r').replace(/\\u([0-9a-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))).join('\n') + '\n{"unfinished":');
    for (const size of [1, 7, bytes.length]) {
      const lines = new JsonLines();
      const out: string[] = [];
      for (let i = 0; i < bytes.length; i += size) out.push(...lines.push(bytes.subarray(i, i + size)));
      expect(out.length).toBe(messages.length);
      expect(out[0]).toContain('a\u2028b');
      expect(out[3]).toContain('g\rh');
      expect(lines.pendingBytes).toBe('{"unfinished":'.length);
    }
  });
});

describe('what the collector reports', () => {
  test('off, working, failing, needs you, and a promise that runs out when it dies', () => {
    const queue = memory();
    expect(messageConnection(queue)).toMatchObject({ state: 'off', off_since: null, report_good_until: null });
    turnOn(queue, '…1111', T0);
    finishRun(queue, startRun(queue, T0), { ok: true, received: 2 }, 120_000, T0);
    expect(messageConnection(queue)).toMatchObject({ state: 'working', account_label: '…1111', problem: null,
      last_ok_at: new Date(T0).toISOString(), report_good_until: new Date(T0 + 120_000).toISOString() });
    const fail = (code: string, at: number) => finishRun(queue, startRun(queue, at), { ok: false, code, message: 'WhatsApp does not answer.' }, 120_000, at);
    fail('service_unreachable', T0 + 1000); fail('service_unreachable', T0 + 5000);
    expect(messageConnection(queue)).toMatchObject({ state: 'failing', last_ok_at: new Date(T0).toISOString(),
      problem: { code: 'service_unreachable', since: new Date(T0 + 1000).toISOString() } });
    fail('logged_out', T0 + 6000);
    expect(messageConnection(queue).state).toBe('needs_you');
    turnOff(queue, T0 + 7000);
    expect(messageConnection(queue)).toMatchObject({ state: 'off', off_since: new Date(T0 + 7000).toISOString(), problem: null, account_label: '…1111' });
    expect(queue.db.query('SELECT ok, code FROM runs ORDER BY id').all()).toEqual([
      { ok: 1, code: null }, { ok: 0, code: 'service_unreachable' }, { ok: 0, code: 'service_unreachable' }, { ok: 0, code: 'logged_out' }]);
  });

  test('messages that cannot be saved show as a problem even while collecting works', async () => {
    const queue = memory(); const brain = memoryBrain();
    turnOn(queue, null, T0);
    queue.receive([msg()], T0);
    brain.failWith(() => 'refused');
    await brain.save(queue, { now: () => T0 });
    finishRun(queue, startRun(queue, T0), { ok: true, received: 1 }, 120_000, T0);
    expect(messageConnection(queue)).toMatchObject({ state: 'failing', unsaved_messages: 1, problem: { code: 'save_failed', since: new Date(T0).toISOString() } });
  });

  test('an old copy of the file names the time from its own last report, whatever starts it still remembers', () => {
    const HOUR = 3_600_000;
    const gapAfter = (work: (queue: MessageQueue, report: (hour: number) => void) => number | null) => {
      const queue = new MessageQueue('whatsapp', ':memory:');
      try {
        const report = (hour: number) => finishRun(queue, startRun(queue), { ok: true, received: 0 }, 1000, T0 + hour * HOUR);
        report(1);
        noteStart(queue);
        report(2);
        const known = work(queue, report);
        expect(compareReports(queue, known === null ? null : { report: known, queues: { [queue.queueId]: 0 } }, T0 + 9 * HOUR)).toBe(Number(queue.get('last_ok_at')));
        const gap = possibleGap(queue, T0 + 10 * HOUR);
        return gap && [gap.from, gap.to].map(at => (Date.parse(at) - T0) / HOUR);
      } finally { queue.close(); }
    };
    // Copied before the first look at the database, which then heard of a report at 8.
    expect(gapAfter((queue, report) => { noteStart(queue); noteStart(queue); report(9); return T0 + 8 * HOUR; })).toEqual([2, 9]);
    // Put back once; the database can only be asked after two more starts.
    expect(gapAfter((queue, report) => { noteStart(queue); report(9); noteStart(queue); report(9.5); return T0 + 8 * HOUR; })).toEqual([2, 9]);
    // Only ordinary starts, looked at late.
    expect(gapAfter((queue, report) => { noteStart(queue); report(3); return T0 + HOUR; })).toBeNull();
    expect(gapAfter((queue, report) => { noteStart(queue); report(3); return T0 + 2 * HOUR; })).toBeNull();
    expect(gapAfter(() => null)).toBeNull();
  });
});
