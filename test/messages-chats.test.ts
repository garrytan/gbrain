/** `gbrain messages chats`, `read`, `draft`, `decline` and `cancel` (GST-7281): what the owner sees, and that only what he approved can leave. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitFlagEquals } from '../src/cli/flag-equals.ts';
import { runMessages } from '../src/commands/messages.ts';
import { Outbox, TAKE_WITHIN_MS } from '../src/core/messages/outbox.ts';
import { openQueue } from '../src/core/messages/queue.ts';
import { turnOff, turnOn } from '../src/core/messages/status.ts';
import type { ChatMessage } from '../src/core/messages/types.ts';
import { makeDirectory } from '../src/core/messages/whatsapp/directory.ts';

const DANA = '15550001111@s.whatsapp.net';
const EVE = '15550002222@s.whatsapp.net';
const HIDDEN = '900000000001111@lid';
const TRIP = '120363000000000001@g.us';
const LUNCH = '120363000000000002@g.us';
const T0 = Date.now() - 86_400_000;
const at = (n: number) => new Date(T0 + n * 1000).toISOString();
const cleanups: Array<() => void> = [];
afterEach(() => { for (const clean of cleanups.splice(0).reverse()) clean(); });

function message(chat: string, id: string, n: number, over: Partial<ChatMessage> = {}): ChatMessage {
  const out = over.direction === 'out';
  const sender = out ? null : chat.endsWith('@g.us') ? DANA : chat;
  return { key: JSON.stringify([chat, sender, id]), chat, chatName: null, group: chat.endsWith('@g.us'), sentAt: at(n), direction: 'in', sender, senderName: out ? null : 'Dana', text: id, attachments: [], ...over };
}

function setUp(connected = true) {
  const root = mkdtempSync(join(tmpdir(), 'messages-chats-'));
  const queue = openQueue('whatsapp', root);
  if (connected) turnOn(queue, '…9999');
  const outbox = new Outbox(queue);
  cleanups.push(() => { queue.close(); rmSync(root, { recursive: true, force: true }); });
  const run = async (args: string[], text = '') => {
    const said: string[] = [];
    const exit = await runMessages([args[0]!, 'whatsapp', ...args.slice(1), '--json'], { root, print: line => said.push(line), stdin: async () => text, times: { take: 60, result: 200, look: 5 } });
    expect(said.length).toBeLessThanOrEqual(1);
    return { exit, ...(said[0]?.startsWith('{') ? JSON.parse(said[0]) : {}) } as Record<string, any>;
  };
  /** Stands in for the collector: takes what waits and ends it. */
  const deliver = (state: 'sent' | 'failed' | 'unknown') => {
    const timer = setInterval(() => { const next = outbox.take(); if (next) outbox.settle(next.id, state, state === 'failed' ? 'No.' : null, state === 'failed' ? 'refused' : null); }, 2);
    cleanups.push(() => clearInterval(timer));
    return () => clearInterval(timer);
  };
  return { root, queue, outbox, run, deliver };
}
const send = (id: string, to: string, ...more: string[]) => ['send', '--to', to, '--text-file', '-', '--id', id, ...more];
const draft = (id: string, to: string, ...more: string[]) => ['draft', '--to', to, '--text-file', '-', '--id', id, ...more];

test('every value may be written as --name=value too, through the check in front of the command', async () => {
  const flags = ['to', 'text-file', 'id', 'name', 'member', 'draft', 'by', 'chat', 'before', 'limit'];
  expect(await splitFlagEquals('messages', ['send', 'whatsapp', ...flags.map(flag => `--${flag}=a=b`), '--edited', '--json']))
    .toEqual({ args: ['send', 'whatsapp', ...flags.flatMap(flag => [`--${flag}`, 'a=b']), '--edited', '--json'] });
  expect(await splitFlagEquals('messages', ['send', 'whatsapp', '--edited=no'])).toHaveProperty('refusal');
});

describe('the chats', () => {
  test('come newest first, one for each person however he is named, with what may be written to', async () => {
    const { queue, outbox, run } = setUp();
    const directory = makeDirectory(queue);
    queue.receive([message(HIDDEN, 'old', 1), message(EVE, 'hi', 5, { senderName: null }), message(TRIP, 'where?', 3), message(LUNCH, 'noon', 2), message(LUNCH, 'ok', 4, { direction: 'out' })]);
    queue.db.query("UPDATE messages SET batch='b', saved_at=? WHERE chat=?").run(Date.now(), HIDDEN);
    directory.same(HIDDEN, DANA);
    directory.rename(DANA, 'Dana Example', true);
    directory.rename(TRIP, 'Bike trip', true);
    queue.receive([message(DANA, 'new', 6, { attachments: ['photo'] })]);
    const list = await run(['chats']);
    expect(list).toMatchObject({ exit: 0, api: 1, connection: { state: 'working', problem: null }, drafts: [] });
    expect(Date.parse(list.connection.report_good_until)).toBeGreaterThan(0);
    expect(list.chats).toEqual([
      { chat: DANA, name: 'Dana Example', group: false, number: '+15550001111', writable: true, last: { at: at(6), direction: 'in', sender_name: 'Dana', text: 'new', attachments: ['photo'] } },
      { chat: EVE, name: null, group: false, number: '+15550002222', writable: true, last: expect.objectContaining({ text: 'hi', sender_name: null }) },
      { chat: LUNCH, name: null, group: true, number: null, writable: true, last: expect.objectContaining({ direction: 'out', sender_name: null }) },
      { chat: TRIP, name: 'Bike trip', group: true, number: null, writable: false, last: expect.objectContaining({ text: 'where?' }) },
    ]);
    expect((await run(['chats', '--limit', '1'])).chats).toHaveLength(1);
    expect((await run(['read', '--chat', HIDDEN])).messages.map((m: any) => m.text)).toEqual(['new', 'old']);
    outbox.leaveDraft({ id: 'd1', chat: HIDDEN, text: 'Hello', by: null });
    outbox.send('s1', HIDDEN, 'Hi');
    for (const chat of [HIDDEN, DANA]) {
      const page = await run(['read', '--chat', chat]);
      expect([page.chat.chat, page.drafts.map((d: any) => d.chat), page.sends.map((s: any) => s.chat)]).toEqual([chat, [chat], [chat]]);
      expect(page.chat.number).toBe('+15550001111');
    }
    expect((await run(['chats'])).drafts).toMatchObject([{ chat: DANA, number: '+15550001111' }]);
    expect((await run(['read', '--chat', '+1 555 000 1111'])).chat.chat).toBe(DANA);
  });

  test('a chat is read in pages without a gap or a repeat, also when several messages share a second', async () => {
    const { queue, run } = setUp();
    queue.receive(Array.from({ length: 23 }, (_, i) => message(DANA, `m${i}`, Math.floor(i / 5))));
    queue.receive([message(DANA, 'edit', 9, { text: 'better', change: { kind: 'edited', sentAt: at(1) } }), message(EVE, 'other', 10)]);
    const seen: string[] = [];
    let before: string | null = null;
    let pages = 0;
    do {
      const page = await run(['read', '--chat', DANA, '--limit', '5', ...(before ? ['--before', before] : [])]);
      seen.push(...page.messages.map((m: any) => m.text));
      before = page.before;
      pages++;
      if (pages === 1) {
        expect(page.messages[0]).toMatchObject({ text: 'better', change: { kind: 'edited', sentAt: at(1) }, send: null });
        queue.receive([message(DANA, 'just now', 20)]);
      }
    } while (before);
    expect(seen).toEqual(['better', ...Array.from({ length: 23 }, (_, i) => `m${22 - i}`)]);
    expect(pages).toBe(5);
    const lost = message(DANA, 'lost', 21, { direction: 'out', text: null, attachments: ['a message WhatsApp could not decrypt'] });
    queue.receive([{ ...lost, key: `${lost.key}?` }]);
    expect((await run(['read', '--chat', DANA, '--limit', '1'])).messages).toMatchObject([{ text: null, attachments: ['a message WhatsApp could not decrypt'], send: null }]);
    expect((await run(['read', '--chat', DANA, '--before', 'x'])).exit).toBe(2);
    expect((await run(['read', '--chat', DANA, '--limit', '0'])).exit).toBe(2);
  });

  test('what was forgotten after 30 days on a page is gone, and an empty or missing queue is no error', async () => {
    const { queue, run } = setUp();
    queue.receive([message(DANA, 'long ago', 1)]);
    queue.db.query("UPDATE messages SET batch='b', saved_at=1").run();
    queue.forgetSaved();
    expect(await run(['chats'])).toMatchObject({ exit: 0, chats: [] });
    expect(await run(['read', '--chat', DANA])).toMatchObject({ exit: 0, chat: { chat: DANA, last: null }, messages: [], before: null });
    const root = mkdtempSync(join(tmpdir(), 'messages-none-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const said: string[] = [];
    expect(await runMessages(['chats', 'whatsapp', '--json'], { root, print: line => said.push(line) })).toBe(0);
    expect(JSON.parse(said[0]!)).toEqual({ api: 1, connection: { state: 'off', problem: null, report_good_until: null }, chats: [], drafts: [] });
  });

  test('a message gbrain sent names the ID it was sent under, and what failed is shown with its reason', async () => {
    const { queue, outbox, run, deliver } = setUp();
    const stop = deliver('sent');
    expect(await run(send('a1', DANA), 'On my way')).toMatchObject({ exit: 0, api: 1, state: 'sent', code: null, draft: null });
    stop();
    queue.receive([message(DANA, outbox.get('a1')!.wireId, 5, { direction: 'out', text: 'On my way' })]);
    expect(await run(send('a2', DANA), 'Late')).toMatchObject({ exit: 1, state: 'failed', code: 'no_connection_now' });
    const { messages, sends } = await run(['read', '--chat', DANA]);
    expect(messages).toEqual([expect.objectContaining({ text: 'On my way', send: 'a1' })]);
    expect(sends.map((s: any) => [s.id, s.text, s.state, s.code])).toEqual([['a2', 'Late', 'failed', 'no_connection_now'], ['a1', 'On my way', 'sent', null]]);
  });
});

describe('a draft', () => {
  test('sends nothing, is shown, can be changed while it is open, and goes out once, exactly as approved', async () => {
    const { outbox, run, deliver } = setUp();
    expect(await run(draft('d1', '+15550001111', '--by', 'Helper'), 'See you at 3')).toMatchObject({ exit: 0, api: 1, draft: { id: 'd1', chat: DANA, text: 'See you at 3', by: 'Helper', state: 'open', number: '+15550001111', group: false } });
    expect(outbox.take()).toBeNull();
    expect((await run(['chats'])).drafts).toHaveLength(1);
    expect((await run(['read', '--chat', EVE])).drafts).toEqual([]);
    await run(draft('d1', DANA, '--by', 'Helper'), 'See you at 4');
    deliver('sent');
    // What he approved before the agent changed it is worth nothing, down to a space or the recipient.
    for (const [to, text] of [[DANA, 'See you at 3'], [DANA, 'See you at 4 '], [EVE, 'See you at 4']] as const) expect(await run(send('s1', to, '--draft', 'd1'), text)).toMatchObject({ exit: 1, state: 'failed', code: 'draft_changed' });
    expect(await run(['show', '--id', 's1'])).toEqual({ exit: 1, api: 1, id: 's1', state: 'none' });
    expect(await run(send('s1', DANA, '--draft', 'd1'), 'See you at 4')).toMatchObject({ exit: 0, state: 'sent', draft: 'd1' });
    expect(await run(send('s1', DANA, '--draft', 'd1'), 'See you at 4')).toMatchObject({ exit: 0, state: 'sent' });
    expect(await run(send('s2', DANA, '--draft', 'd1'), 'See you at 4')).toMatchObject({ exit: 1, code: 'draft_closed' });
    expect(await run(draft('d1', DANA), 'Again')).toMatchObject({ exit: 1, code: 'draft_closed' });
    expect(await run(['decline', '--draft', 'd1'])).toMatchObject({ exit: 1, code: 'draft_closed' });
    expect((await run(['chats'])).drafts).toEqual([]);
    expect(await run(send('s3', DANA, '--draft', 'nope'), 'x')).toMatchObject({ exit: 1, code: 'draft_closed' });
  });

  test('the owner can change its text but not its recipient', async () => {
    const { run, deliver } = setUp();
    await run(draft('d1', DANA), 'Hi');
    deliver('sent');
    expect(await run(send('s1', EVE, '--draft', 'd1', '--edited'), 'Hello')).toMatchObject({ code: 'draft_changed' });
    expect(await run(send('s1', DANA, '--draft', 'd1', '--edited'), 'Hello')).toMatchObject({ exit: 0, state: 'sent', draft: 'd1' });
    expect(await run(send('s2', DANA, '--draft', 'd1'), 'Hi')).toMatchObject({ code: 'draft_closed' });
    expect((await run(send('s3', DANA, '--edited'), 'x')).exit).toBe(2);
  });

  test('is open again only when it certainly did not go out', async () => {
    const { outbox, run, deliver } = setUp();
    await run(draft('d1', DANA), 'Hi');
    let stop = deliver('failed');
    expect(await run(send('s1', DANA, '--draft', 'd1'), 'Hi')).toMatchObject({ exit: 1, state: 'failed', code: 'refused' });
    stop();
    expect((await run(['chats'])).drafts).toMatchObject([{ id: 'd1', state: 'open' }]);
    stop = deliver('unknown');
    expect(await run(send('s2', DANA, '--draft', 'd1'), 'Hi')).toMatchObject({ exit: 3, state: 'unknown' });
    stop();
    expect(outbox.draft('d1')!.state).toBe('sent');
    expect(await run(send('s3', DANA, '--draft', 'd1'), 'Hi')).toMatchObject({ code: 'draft_closed' });
  });

  test('two sends of it at one moment give one message', async () => {
    const { root, outbox } = setUp();
    outbox.leaveDraft({ id: 'd1', chat: DANA, text: 'Hi', by: null });
    const script = `import { runMessages } from '${join(import.meta.dir, '../src/commands/messages.ts')}'; process.exit(await runMessages(['send','whatsapp','--to','${DANA}','--text-file','-','--id',process.argv[1],'--draft','d1','--json'],{root:'${root}',stdin:async()=>'Hi',times:{take:3000,result:3000,look:20}}));`;
    const all = Array.from({ length: 6 }, (_, i) => Bun.spawn([process.execPath, '-e', script, `s${i}`], { stdout: 'pipe', stderr: 'pipe' }));
    const timer = setInterval(() => { const next = outbox.take(); if (next) outbox.settle(next.id, 'sent', null); }, 10);
    const answers = await Promise.all(all.map(async child => JSON.parse(await new Response(child.stdout).text()) as { state: string; code: string | null }));
    clearInterval(timer);
    expect(answers.filter(a => a.state === 'sent')).toHaveLength(1);
    expect(answers.filter(a => a.code === 'draft_closed')).toHaveLength(5);
  }, 30_000);

  test('once declined, it stays so', async () => {
    const { run } = setUp();
    await run(draft('d1', DANA), 'Hi');
    expect(await run(['decline', '--draft', 'd1'])).toMatchObject({ exit: 0, draft: { state: 'declined' } });
    expect(await run(['decline', '--draft', 'd1'])).toMatchObject({ exit: 0, draft: { state: 'declined' } });
    expect(await run(send('s1', DANA, '--draft', 'd1'), 'Hi')).toMatchObject({ code: 'draft_closed' });
    expect(await run(draft('d1', DANA), 'Hi again')).toMatchObject({ code: 'draft_closed' });
    expect(await run(['decline', '--draft', 'nope'])).toMatchObject({ exit: 1, code: 'draft_closed' });
  });
});

describe('a send', () => {
  test('goes into no group he has not written in, unless he created it here', async () => {
    const { queue, outbox, run, deliver } = setUp();
    queue.receive([message(TRIP, 'where?', 1), message(LUNCH, 'ok', 2, { direction: 'out' })]);
    deliver('sent');
    expect(await run(send('s1', TRIP), 'Hi')).toMatchObject({ exit: 1, state: 'failed', code: 'group_not_joined' });
    expect(await run(draft('d1', TRIP), 'Hi')).toMatchObject({ exit: 1, code: 'group_not_joined' });
    expect(await run(send('s2', LUNCH), 'Hi')).toMatchObject({ exit: 0 });
    const made = '120363000000000003@g.us';
    expect(await run(send('s3', made), 'Hi')).toMatchObject({ code: 'group_not_joined' });
    outbox.addGroup('g1', 'New one', [DANA]);
    await Bun.sleep(30);
    outbox.goesTo('g1', made);
    expect(await run(send('s3', made), 'Hi')).toMatchObject({ exit: 0, state: 'sent' });
  });

  test('that nobody took in time is over, whoever asks, and is not taken any more', async () => {
    const { outbox, run } = setUp();
    const long = Date.now() - TAKE_WITHIN_MS;
    outbox.send('killed', DANA, 'Hi', null, long);
    expect(await run(['show', '--id', 'killed'])).toMatchObject({ exit: 1, state: 'failed', code: 'no_connection_now' });
    outbox.send('killed 2', DANA, 'Hi', null, long);
    expect((await run(['read', '--chat', DANA])).sends.map((s: any) => s.state)).toEqual(['failed', 'failed']);
    expect(outbox.take(long + 1)).toBeNull();
  });

  test('can be cancelled before it is asked for or taken, not after', async () => {
    const { outbox, run } = setUp();
    expect(await run(['cancel', '--id', 'lost'])).toMatchObject({ exit: 1, api: 1, id: 'lost', state: 'failed', code: 'cancelled' });
    // The first request arrives after all.
    expect(await run(send('lost', DANA), 'First text')).toMatchObject({ exit: 1, state: 'failed', code: 'cancelled' });
    outbox.send('waits', DANA, 'Hi');
    expect(await run(['cancel', '--id', 'waits'])).toMatchObject({ state: 'failed', code: 'cancelled' });
    expect(outbox.take()).toBeNull();
    outbox.send('gone', DANA, 'Hi');
    outbox.take();
    expect(await run(['cancel', '--id', 'gone'])).toMatchObject({ exit: 3, state: 'sending' });
    outbox.settle('gone', 'sent', null);
    expect(await run(['cancel', '--id', 'gone'])).toMatchObject({ exit: 0, state: 'sent', code: null });
  });

  test('says why it failed, also when WhatsApp is off or an ID was used for something else', async () => {
    const { queue, run, deliver } = setUp();
    const stop = deliver('sent');
    await run(send('a', DANA), 'one');
    stop();
    expect(await run(send('a', DANA), 'two')).toMatchObject({ exit: 1, state: 'failed', code: 'id_used' });
    turnOff(queue);
    expect(await run(send('b', DANA), 'one')).toMatchObject({ exit: 1, state: 'failed', code: 'not_connected' });
    expect(await run(draft('d', DANA), 'one')).toMatchObject({ exit: 1, code: 'not_connected' });
    expect(await run(['chats'])).toMatchObject({ exit: 0, connection: { state: 'off' } });
  });
});
