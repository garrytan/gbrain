/** Chat messages from the moment they arrive until they are on a page: keep, retry, add, never drop (GST-7281). Made-up chats only. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareReports, noteStart, possibleGap } from '../src/core/messages/gap.ts';
import { JsonLines } from '../src/core/messages/json-lines.ts';
import { parseConversation } from '../src/core/conversation-parser/parse.ts';
import { messageLines, pageHead } from '../src/core/messages/page.ts';
import { MessageQueue } from '../src/core/messages/queue.ts';
import { finishRun, messageConnection, startRun, turnOff, turnOn } from '../src/core/messages/status.ts';
import { planBatches, RETRY_MS, saveWaiting, type PageWriter } from '../src/core/messages/save.ts';
import type { ChatMessage } from '../src/core/messages/types.ts';

const T0 = Date.parse('2026-12-20T18:00:00Z');
let n = 0;
const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({ key: `k${++n}`, chat: 'chat-a@example', chatName: 'Alice Example', group: false,
  sentAt: new Date(T0 + n * 1000).toISOString(), direction: 'in', sender: '15550001111@example', senderName: 'Alice Example', text: `message ${n}`, attachments: [], ...over });

/** A page store that behaves like append_page: one request ID adds its text once. */
function fakeBrain() {
  const pages = new Map<string, string>();
  const done = new Set<string>();
  let fail: ((slug: string) => 'before' | 'after' | null) | null = null;
  const writer: PageWriter = {
    async write(batch) {
      const when = fail?.(batch.slug) ?? null;
      if (when === 'before') throw new Error('the database does not answer');
      if (!done.has(batch.id)) {
        if (batch.mode === 'create' && pages.has(batch.slug)) throw new Error('exists');
        pages.set(batch.slug, (pages.get(batch.slug) ?? batch.head) + batch.text);
        done.add(batch.id);
      }
      if (when === 'after') throw new Error('the answer was lost');
    },
    async outcome(batch) { if (fail?.(batch.slug)) throw new Error('the database does not answer'); return done.has(batch.id) ? 'committed' : 'none'; },
    async page(slug) { return pages.has(slug) ? 'live' : 'none'; },
  };
  return { pages, writer, failWith: (f: typeof fail) => { fail = f; } };
}
const memory = () => new MessageQueue('whatsapp', ':memory:');
const times = (text: string, part: string) => text.split(part).length - 1;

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

  test('nothing is dropped: 5,000 messages in one chat and 400 chats', async () => {
    const queue = memory(); const brain = fakeBrain();
    queue.receive(Array.from({ length: 5000 }, (_, i) => msg({ key: `big-${i}`, text: `big ${i}.` })));
    queue.receive(Array.from({ length: 400 }, (_, i) => msg({ key: `c-${i}`, chat: `chat-${i}@example`, text: `chat ${i}.` })));
    expect(await saveWaiting(queue, brain.writer, { timezone: 'UTC' })).toMatchObject({ failed: 0, unsaved: 0 });
    const all = [...brain.pages.values()].join('\n');
    for (let i = 0; i < 5000; i++) expect(times(all, `: big ${i}.\n`)).toBe(1);
    for (let i = 0; i < 400; i++) expect(times(all, `: chat ${i}.\n`)).toBe(1);
    expect(brain.pages.size).toBe(401);
  });

  test('a day over the page size goes on in a second page', async () => {
    const queue = memory(); const brain = fakeBrain();
    queue.receive(Array.from({ length: 40 }, (_, i) => msg({ key: `l-${i}`, text: `${i}#${'x'.repeat(60_000)}` })));
    await saveWaiting(queue, brain.writer, { timezone: 'UTC' });
    const slugs = [...brain.pages.keys()].sort();
    expect(slugs.length).toBeGreaterThan(1);
    expect(slugs[1]).toBe(`${slugs[0]}-2`);
    const all = [...brain.pages.values()].join('\n');
    for (let i = 0; i < 40; i++) expect(times(all, `: ${i}#`)).toBe(1);
  });
});

describe('saving', () => {
  test('later messages are added; what the owner wrote on the page stays', async () => {
    const queue = memory(); const brain = fakeBrain();
    queue.receive([msg({ text: 'first' })]);
    await saveWaiting(queue, brain.writer, { timezone: 'UTC' });
    const [slug] = [...brain.pages.keys()];
    brain.pages.set(slug!, `${brain.pages.get(slug!)}my own note\n`);
    queue.receive([msg({ text: 'second' })]);
    await saveWaiting(queue, brain.writer, { timezone: 'UTC' });
    expect(brain.pages.get(slug!)).toMatch(/first\nmy own note\n[^\n]*second\n$/);
  });

  test('a failed write keeps the messages, waits longer each time, never gives up and saves each message once', async () => {
    const queue = memory(); const brain = fakeBrain();
    let now = T0;
    const save = () => saveWaiting(queue, brain.writer, { timezone: 'UTC', now: () => now });
    queue.receive([msg({ text: 'survives' })], now);
    brain.failWith(() => 'before');
    for (const wait of [...RETRY_MS, RETRY_MS.at(-1)!, RETRY_MS.at(-1)!]) {
      expect(await save()).toMatchObject({ failed: 1, unsaved: 1 });
      now += wait - 1;
      expect(await save()).toMatchObject({ saved: 0, failed: 0, unsaved: 1 });
      now += 1;
    }
    brain.failWith(null);
    expect(await save()).toMatchObject({ saved: 1, unsaved: 0 });
    expect(times([...brain.pages.values()].join(), 'survives')).toBe(1);
  });

  test('a write that landed but whose answer was lost is not added twice', async () => {
    const queue = memory(); const brain = fakeBrain();
    let now = T0;
    queue.receive([msg({ text: 'only once' })], now);
    brain.failWith(() => 'after');
    await saveWaiting(queue, brain.writer, { timezone: 'UTC', now: () => now });
    brain.failWith(null);
    now += RETRY_MS[0]!;
    await saveWaiting(queue, brain.writer, { timezone: 'UTC', now: () => now });
    expect(times([...brain.pages.values()].join(), 'only once')).toBe(1);
    expect(queue.unsavedCount()).toBe(0);
  });

  test('one page that cannot be written does not hold up the others, and its later messages keep their order', async () => {
    const queue = memory(); const brain = fakeBrain();
    let now = T0;
    const save = () => saveWaiting(queue, brain.writer, { timezone: 'UTC', now: () => now });
    queue.receive([msg({ text: 'one' }), msg({ chat: 'chat-b@example', text: 'other chat' })], now);
    planBatches(queue, 'UTC', now);
    const bad = queue.dueBatches(now).find(b => b.text.includes('one'))!.slug;
    brain.failWith(slug => (slug === bad ? 'before' : null));
    expect(await save()).toMatchObject({ saved: 1, failed: 1, unsaved: 1 });
    queue.receive([msg({ text: 'two' })], now);
    expect(await save()).toMatchObject({ saved: 0, unsaved: 2 });
    brain.failWith(null);
    now += RETRY_MS[0]!;
    await save(); await save();
    expect(brain.pages.get(bad)).toMatch(/one\n[^\n]*two\n$/);
  });

  test('when a day needs several writes and the first one fails, the later ones wait for it', async () => {
    const queue = memory(); const brain = fakeBrain();
    let now = T0;
    const save = () => saveWaiting(queue, brain.writer, { timezone: 'UTC', now: () => now });
    queue.receive(Array.from({ length: 12 }, (_, i) => msg({ key: `w-${i}`, text: `${i}#${'x'.repeat(60_000)}` })), now);
    let writes = 0;
    brain.failWith(() => (writes++ === 0 ? 'before' : null));
    await save(); await save();
    expect(writes).toBeLessThanOrEqual(2);
    expect(brain.pages.size).toBe(0);
    now += RETRY_MS[0]!;
    await save();
    expect(queue.unsavedCount()).toBe(0);
    expect([...[...brain.pages.values()].join('').matchAll(/: (\d+)#/g)].map(m => Number(m[1]))).toEqual([...Array(12).keys()]);
  });

  test('a group the owner has not written in waits on disk; once he does, all of it is saved', async () => {
    const queue = memory(); const brain = fakeBrain();
    const group = { chat: 'group@example', chatName: 'Trip', group: true };
    queue.receive([msg({ ...group, text: 'two months ago', sentAt: '2026-10-20T18:00:00Z' }), msg({ ...group, text: 'yesterday' }), msg({ chat: 'other@example', chatName: 'Quiet', group: true, text: 'quiet' })], T0);
    await saveWaiting(queue, brain.writer, { timezone: 'UTC', now: () => T0 });
    expect(brain.pages.size).toBe(0);
    expect(messageConnection(queue)).toMatchObject({ unsaved_messages: 0, held_groups: 2 });
    expect(queue.forgetSaved(T0 + 400 * 86_400_000)).toBe(0);
    queue.receive([msg({ ...group, direction: 'out', sender: null, senderName: null, text: 'I am in' }), msg({ ...group, text: 'great' })]);
    await saveWaiting(queue, brain.writer, { timezone: 'UTC' });
    const all = [...brain.pages.values()].join('\n');
    for (const text of ['two months ago', 'yesterday', 'I am in', 'great']) expect(times(all, `: ${text}\n`)).toBe(1);
    expect(brain.pages.size).toBe(2);
    expect(queue.heldCount()).toBe(1);
    await saveWaiting(queue, brain.writer, { timezone: 'UTC', allGroups: true });
    expect([...brain.pages.values()].join()).toContain(': quiet\n');
    expect(queue.heldCount()).toBe(0);
  });

  test('saved text is forgotten after 30 days, unsaved text never, and a late second delivery adds nothing', async () => {
    const queue = memory(); const brain = fakeBrain();
    const old = msg({ text: 'saved long ago' });
    queue.receive([old], T0);
    await saveWaiting(queue, brain.writer, { timezone: 'UTC', now: () => T0 });
    queue.receive([msg({ text: 'still waiting' })], T0);
    expect(queue.forgetSaved(T0 + 31 * 86_400_000)).toBe(1);
    expect(queue.unsavedCount()).toBe(1);
    expect(queue.waiting(10)[0]!.message.text).toBe('still waiting');
    expect(queue.receive([old])).toBe(0);
  });
});

describe('who wrote what', () => {
  test('direction and sender are on every line, and two people of one name stay apart', async () => {
    const queue = memory(); const brain = fakeBrain();
    const group = { chat: 'group@example', chatName: 'Trip', group: true };
    queue.receive([
      msg({ ...group, sender: '15550001111@example', senderName: 'Sam', text: 'from the first Sam' }),
      msg({ ...group, sender: '15550002222@example', senderName: 'Sam', text: 'from the second Sam' }),
      msg({ ...group, direction: 'out', sender: null, senderName: null, text: 'from the owner' }),
      msg({ ...group, sender: '15550003333@example', senderName: 'Me', text: 'from someone called Me' }),
      msg({ ...group, sender: '15550004444@example', senderName: null, text: 'from an unknown number' }),
    ]);
    await saveWaiting(queue, brain.writer, { timezone: 'UTC' });
    const speakers = [...[...brain.pages.values()][0]!.matchAll(/^\*\*(.+?)\*\* \(\d{4}-/gm)].map(m => m[1]);
    expect(speakers).toEqual(['Sam ·1111', 'Sam ·2222', 'Me', 'Me ·3333', 'Unknown ·4444']);
  });

  test('a chat first seen under its second ID keeps its page when the phone number becomes known', async () => {
    const queue = memory(); const brain = fakeBrain();
    queue.receive([msg({ chat: '777@lid', text: 'before' })]);
    await saveWaiting(queue, brain.writer, { timezone: 'UTC' });
    queue.link('777@lid', '15550001111@s.whatsapp.net');
    queue.receive([msg({ chat: '15550001111@s.whatsapp.net', text: 'by number' }), msg({ chat: '777@lid', text: 'by second ID' })]);
    await saveWaiting(queue, brain.writer, { timezone: 'UTC' });
    expect(brain.pages.size).toBe(1);
    expect([...brain.pages.keys()][0]).not.toMatch(/777|1555/);
    expect([...brain.pages.values()][0]).toMatch(/before\n[^\n]*by number\n[^\n]*by second ID\n$/);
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
    const queue = memory(); const brain = fakeBrain();
    turnOn(queue, null, T0);
    queue.receive([msg()], T0);
    brain.failWith(() => 'before');
    await saveWaiting(queue, brain.writer, { timezone: 'UTC', now: () => T0 });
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
        expect(compareReports(queue, known)).toBe(Number(queue.get('last_ok_at')));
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
