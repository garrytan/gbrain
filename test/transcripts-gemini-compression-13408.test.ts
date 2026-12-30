/**
 * #13408: Gemini CLI compresses a long chat by itself. It then sends the model a summary, an acknowledgement and copies of
 * the latest turns, and records them as new messages followed by `$patch.removeIds` with every earlier message (through
 * 0.63: one `$set` list). A cancelled or failed request is recorded the same way, or as a `$rewindTo`. gbrain read all of
 * that as turns the user took back and removed them from saved pages. The record shapes are those a live Gemini CLI
 * 0.74.1 and 0.63.0 wrote (compression, Esc, /rewind); the text is synthetic. PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeContext } from '../src/cli/main.ts';
import { fmtSummary } from '../src/commands/transcripts.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled, type ArchiveReader } from '../src/core/transcripts/archive.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { geminiCliAdapter } from '../src/core/transcripts/gemini-cli.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const base = mkdtempSync(join(tmpdir(), 'gbrain-gemini-compression-'));
const root = join(base, '.gemini', 'tmp');
const file = join(root, 'proj-widget', 'chats', 'session-2026-12-08T11-00-ab123456.jsonl');
mkdirSync(dirname(file), { recursive: true });
afterAll(() => rmSync(base, { recursive: true, force: true }));

const SID = 'ab123456-1111-4222-8333-444455556666';
const header = { sessionId: SID, projectHash: 'proj-widget', startTime: '2026-12-08T11:00:00.000Z', lastUpdated: '2026-12-08T11:00:00.000Z', kind: 'main' };
type Message = { id: string; timestamp: string; type: string; content: unknown };
const at = (minute: number) => `2026-12-08T11:${String(minute).padStart(2, '0')}:00.000Z`;
const say = (id: string, minute: number, type: 'user' | 'gemini', text: string): Message => ({ id, timestamp: at(minute), type, content: [{ text }] });
const tick = (minute: number) => ({ $set: { lastUpdated: at(minute) } });
/** Gemini CLI writes the time after every message it records as it is said. */
const live = (messages: Message[]) => messages.flatMap(m => [m, tick(Number(m.timestamp.slice(14, 16)))]);

const early = [
  say('m1', 1, 'user', 'Summarize the roadmap.'), say('m2', 2, 'gemini', 'Milestone 1 ships next week.'),
  say('m3', 3, 'user', 'Who owns it?'), say('m4', 4, 'gemini', 'Alice owns it.'),
  say('m5', 5, 'user', 'Move it to March.'), say('m6', 6, 'gemini', 'Moved to March.'),
];
const summary = (id: string, minute: number) => say(id, minute, 'user', '<scratchpad>\nReviewed.\n</scratchpad>\n<state_snapshot>\nThe roadmap was discussed.\n</state_snapshot>');
const ack = (id: string, minute: number) => say(id, minute, 'gemini', 'Got it. Thanks for the additional context!');
const compressed = [summary('s1', 20), ack('a1', 20), say('c5', 20, 'user', 'Move it to March.'), say('c6', 20, 'gemini', 'Moved to March.')];
const swap = (gone: string[], history: Message[], minute: number) => [...history, { $patch: { removeIds: gone, orderIds: ['env', ...history.map(m => m.id)] } }, tick(minute)];
const compression = swap(early.map(m => m.id), compressed, 20);
const next = [say('n1', 21, 'user', 'Tell Bob.'), say('n2', 22, 'gemini', 'Bob knows.')];

const write = (records: unknown[], tail = '') => writeFileSync(file, [header, ...records].map(r => JSON.stringify(r)).join('\n') + '\n' + tail);
async function parse(records: unknown[], tail?: string): Promise<ParsedSession> {
  write(records, tail);
  const step = await geminiCliAdapter.parse(file).next();
  if (step.done) throw new Error('no session');
  return step.value;
}
const turns = async (records: unknown[], tail?: string) => (await parse(records, tail)).messages.map(m => [m.timestamp, m.role, m.text]);
const said = (messages: Message[]) => messages.map(m => [m.timestamp, m.type === 'user' ? 'user' : 'assistant', (m.content as Array<{ text: string }>)[0]!.text]);
const unclear = async (records: unknown[], tail?: string) => ((await parse(records, tail)).meta.raw as { unclear_removals?: number }).unclear_removals ?? 0;

describe('a Gemini CLI chat that compressed itself', () => {
  test('keeps every turn at its own time; the summary, its answer and the copies are not turns', async () => {
    const log = [...live(early), ...compression, ...live(next)];
    expect(await turns(log)).toEqual(said([...early, ...next]));
    expect(await unclear(log)).toBe(0);
  });

  test('a message without a time does not get the time the chat began (#15021)', async () => {
    const untimed = (m: Message) => ({ id: m.id, type: m.type, content: m.content });
    expect(await turns([early[0]!, untimed(early[1]!)])).toEqual([[at(1), 'user', 'Summarize the roadmap.'], ['', 'assistant', 'Milestone 1 ships next week.']]);
  });

  test('through 0.63, which wrote the new history as one list, again on every resume', async () => {
    const log = [...live(early), { $set: { messages: compressed, lastUpdated: at(20) } }, ...live(next), { $set: { messages: [...compressed, ...next] } }];
    expect(await turns(log)).toEqual(said([...early, ...next]));
  });

  test('when each message of the new history is recorded like a turn', async () => {
    const log = [...live(early), ...live(compressed), { $patch: { removeIds: early.map(m => m.id) } }, tick(20), ...live(next)];
    expect(await turns(log)).toEqual(said([...early, ...next]));
  });

  test('when the log holds no time after each message, or the summary stands before turns the model is still sent', async () => {
    expect(await turns([...early, ...compression, ...next])).toEqual(said([...early, ...next]));
    const again = [say('m7', 7, 'user', 'Who owns it?'), say('m8', 8, 'gemini', 'Alice owns it.')];
    const partial = [...early, ...again, summary('s1', 20), ack('a1', 20), { $patch: { removeIds: ['m1', 'm2', 'm3', 'm4'], orderIds: ['s1', 'a1', 'm5', 'm6', 'm7', 'm8'] } }, tick(20)];
    expect(await turns([...partial, ...live(next)])).toEqual(said([...early, ...again, ...next]));
    // The user goes back to the summary: the turns after it in the model's history go, those it replaced stay.
    expect(await turns([...partial, { $rewindTo: 's1' }, ...live(next)])).toEqual(said([...early.slice(0, 4), ...next]));
    expect(await turns([...partial, { $rewindTo: 'm7' }, ...live(next)])).toEqual(said([...early, ...next]));
  });

  test('when the whole history is written again with no summary; a message sent again after a cancelled one is a turn', async () => {
    const copies = early.map((m, i) => ({ ...m, id: `c${i}`, timestamp: at(20) }));
    expect(await turns([...live(early), ...copies, { $patch: { removeIds: early.map(m => m.id) } }, tick(20), ...live(next)])).toEqual(said([...early, ...next]));
    const twice = [say('m7', 7, 'user', 'Tell Bob.'), say('m8', 8, 'user', 'Tell Bob.')];
    expect(await turns([...live([...early, ...twice]), { $patch: { removeIds: ['m7'] } }, tick(8)])).toEqual(said([...early, ...twice]));
    expect(await turns([...live(twice), { $patch: { removeIds: ['m7'] } }, tick(8)])).toEqual(said(twice));
    const chat = [...early.slice(0, 2), ...early.slice(0, 2).map((m, i) => ({ ...m, id: `n${i}`, timestamp: at(7 + i) }))];
    expect(await turns([...live(chat), { $patch: { removeIds: ['m1', 'm2'] } }, tick(9)])).toEqual(said(chat));
    const retried = [...live([...early, twice[0]!]), { $set: { messages: [...early, twice[1]!] } }];
    expect(await turns(retried)).toEqual(said([...early, ...twice]));
    expect(await turns([...retried, { $rewindTo: 'm8' }])).toEqual(said([...early, twice[0]!]));
  });

  test('a second compression, and a rewind to a turn that by then is a copy of a copy', async () => {
    const second = swap(['s1', 'a1', 'c5', 'c6', 'n1', 'n2'], [summary('s2', 40), ack('a2', 40), say('d1', 40, 'user', 'Tell Bob.'), say('d2', 40, 'gemini', 'Bob knows.')], 40);
    const log = [...live(early), ...compression, ...live(next), ...second];
    expect(await turns(log)).toEqual(said([...early, ...next]));
    const later = say('n3', 41, 'user', 'Tell Carol instead.');
    expect(await turns([...log, { $rewindTo: 'd1' }, ...live([later])])).toEqual(said([...early, later]));
    expect(await turns([...live(early), ...compression, ...live(next), { $rewindTo: 's1' }, ...live([later])])).toEqual(said([...early.slice(0, 4), later]));
  });

  test('a tool call that says nothing yet is not taken for the summary of an earlier compression, so what it says later stays', async () => {
    const again = swap(['s1', 'a1', 'c5', 'c6', 'n1', 'n2'], [summary('s2', 30), ack('a2', 30), say('d1', 30, 'user', 'Tell Bob.'), say('d2', 30, 'gemini', 'Bob knows.'), say('t1', 30, 'gemini', '')], 30);
    const log = [...live(early), ...compression, ...live(next), ...again];
    expect(await turns(log)).toEqual(said([...early, ...next]));
    const answer = say('t1', 30, 'gemini', 'The deploy went through.');
    for (const later of [answer, { $patch: { id: 't1', content: answer.content } }]) {
      const session = await parse([...log, later, tick(31)]);
      expect(session.messages.map(m => [m.timestamp, m.role, m.text])).toEqual(said([...early, ...next, answer]));
      expect(session.filteredMessageIds ?? []).not.toContain(archiveMessageId({ role: 'assistant', timestamp: at(30), text: 'The deploy went through.' }));
    }
  });

  test('a rewind to a later summary takes back the turns after it, also when a copied tool call comes first', async () => {
    const pair = [say('p1', 21, 'user', 'Check the file.'), say('p2', 22, 'gemini', 'Looking now.')];
    const call = { ...say('p3', 23, 'gemini', ''), toolCalls: [{ id: 'x', name: 'read_file', status: 'success' }] };
    const result = { ...say('p4', 23, 'user', ''), content: [{ functionResponse: { id: 'x', name: 'read_file', response: {} } }] };
    const after = [say('n3', 24, 'user', 'Tell Bob.'), say('n4', 25, 'gemini', 'Bob knows.')];
    const copies = [summary('s2', 30), ack('a2', 30), { ...call, id: 'd1', timestamp: at(30) }, { ...result, id: 'd2', timestamp: at(30) }, say('d3', 30, 'user', 'Tell Bob.'), say('d4', 30, 'gemini', 'Bob knows.')];
    const live2 = [...live(early), ...compression, ...live([...pair, call, result, ...after])];
    const later = say('n5', 31, 'user', 'Tell Carol instead.');
    for (const again of [swap(['s1', 'a1', 'c5', 'c6', 'p1', 'p2', 'p3', 'p4', 'n3', 'n4'], copies, 30), [{ $set: { messages: copies, lastUpdated: at(30) } }]]) {
      expect(await turns([...live2, ...again])).toEqual(said([...early, ...pair, ...after]));
      const back = [...live2, ...again, { $rewindTo: 's2' }, ...live([later])];
      expect(await turns(back)).toEqual(said([...early, ...pair, later]));
      expect(await unclear(back)).toBe(0);
    }
    // With only the tool call copied, what was asked after it goes too, a cancelled request included.
    const only = [...live2, ...swap(['s1', 'a1', 'c5', 'c6', 'p1', 'p2', 'p3', 'p4', 'n3', 'n4'], copies.slice(0, 4), 30)];
    const letter = say('q1', 31, 'user', 'Write a letter.');
    const email = [say('q2', 32, 'user', 'Write an email.'), say('q3', 33, 'gemini', 'Written.')];
    for (const cancel of [{ $patch: { removeIds: ['q1'] } }, { $set: { messages: copies.slice(0, 4) } }]) {
      const asked = [...only, ...live([letter]), cancel, ...live(email)];
      expect(await turns(asked)).toEqual(said([...early, ...pair, ...after, letter, ...email]));
      expect(await turns([...asked, { $rewindTo: 's2' }, ...live([say('q4', 34, 'user', 'Never mind.')])])).toEqual(said([...early, ...pair, ...after, say('q4', 34, 'user', 'Never mind.')]));
    }
  });

  test('a rewind after a compression takes back what the user chose, also past the copy of a tool call or of two messages sent as one', async () => {
    const used = [{ id: 'm3c', timestamp: at(3), type: 'gemini', content: '', toolCalls: [{ id: 't1', name: 'read_file', status: 'success' }] },
      { id: 'm3r', timestamp: at(3), type: 'user', content: [{ functionResponse: { id: 't1', name: 'read_file', response: { output: 'owner: Alice' } } }] }];
    const chat: Message[] = [...early.slice(0, 3), ...used, ...early.slice(3)];
    const copy = (m: Message) => ({ ...m, id: m.id.replace('m', 'c'), timestamp: at(20) });
    const call = { ...copy(used[0]!), content: [{ functionCall: { id: 't1', name: 'read_file', args: {} } }], toolCalls: undefined };
    const copies = [summary('s1', 20), ack('a1', 20), copy(early[2]!), call, copy(used[1]!), ...early.slice(3).map(copy)];
    for (const compress of [swap(chat.map(m => m.id), copies, 20), [{ $set: { messages: copies, lastUpdated: at(20) } }]]) {
      const log = [...live(chat), ...compress];
      expect(await turns([...log, ...live(next)])).toEqual(said([...early, ...next]));
      for (const [to, left] of [['c5', 4], ['c3', 2]] as const) for (const more of [[], live(next)]) {
        const rewound = [...log, ...more, { $rewindTo: to }, ...live([say('n3', 30, 'user', 'Tell Carol.')])];
        expect(await turns(rewound)).toEqual(said([...early.slice(0, left), say('n3', 30, 'user', 'Tell Carol.')]));
        expect(await unclear(rewound)).toBe(0);
        const lost = (await parse(rewound)).filteredMessageIds ?? [];
        expect((await parse(live(chat))).messages.slice(left).map(archiveMessageId).filter(id => !lost.includes(id))).toEqual([]);
      }
    }
    // Two messages in a row reach the model as one, which matches neither. What the user took back is then not certain, so
    // the turns stay and the run says so.
    const both = [say('m1', 1, 'user', 'Summarize the roadmap.'), say('m2', 2, 'user', 'In one line.'), ...early.slice(3)];
    const joined = say('c1', 20, 'user', 'Summarize the roadmap.\nIn one line.');
    const log = [...live(both), ...swap(both.map(m => m.id), [summary('s1', 20), ack('a1', 20), joined, ...early.slice(3).map(copy)], 20)];
    for (const [to, left] of [['c5', [...both, joined]], ['c1', both]] as const) {
      const rewound = [...log, { $rewindTo: to }, ...live(next)];
      expect(await turns(rewound)).toEqual(said([...left, ...next]));
      expect(await unclear(rewound)).toBe(1);
    }
  });

  test('two messages sent as one are not taken for an older message that says the same, so a rewind to them keeps what came before', async () => {
    const old = [say('m1', 1, 'user', 'Summarize the roadmap. In one line.'), say('m2', 2, 'gemini', 'The original deadline was May.')];
    const pair = [say('m7', 7, 'user', 'Summarize the roadmap.'), say('m8', 8, 'user', 'In one line.'), say('m9', 9, 'gemini', 'Ship in June.')];
    const copies = [summary('s1', 20), ack('a1', 20), say('c7', 20, 'user', 'Summarize the roadmap.\nIn one line.'), say('c9', 20, 'gemini', 'Ship in June.')];
    const middle = [say('m3', 3, 'user', 'Check for updates.'), say('m4', 4, 'user', 'Use notes.'), say('m5', 5, 'gemini', 'The latest deadline is June.'), say('m6', 6, 'gemini', 'Details in notes.')];
    const more = [say('c3', 20, 'user', 'Check for updates.\nUse notes.'), say('c5', 20, 'gemini', 'The latest deadline is June.\nDetails in notes.')];
    for (const [chat, history] of [[[...old, ...pair], copies], [[...old, ...middle, ...pair], [...copies.slice(0, 2), ...more, ...copies.slice(2)]]] as const)
      for (const compress of [swap(chat.map(m => m.id), [...history], 20), [{ $set: { messages: history } }]]) {
        const rewound = [...live([...chat]), ...compress, { $rewindTo: 'c7' }, ...live(next)];
        const kept = (await turns(rewound)).map(([, , text]) => text);
        for (const m of old) expect(kept).toContain((m.content as Array<{ text: string }>)[0]!.text);
        expect(await unclear(rewound)).toBe(1);
      }
  });

  test('a question asked twice is taken back at its last place, also when the model was sent a shortened one', async () => {
    const call = (id: string, minute: number): Message => ({ id, timestamp: at(minute), type: 'gemini', content: [{ functionCall: { id: 't1', name: 'read_file', args: {} } }] });
    const result = (id: string, minute: number): Message => ({ id, timestamp: at(minute), type: 'user', content: [{ functionResponse: { id: 't1', name: 'read_file', response: { output: 'owner: Alice' } } }] });
    const chat = [say('m1', 1, 'user', 'Summarize the roadmap.'), say('m2', 2, 'gemini', 'The original deadline was May.'), say('m3', 3, 'user', 'Check the file.'), call('mt', 3), result('mr', 3),
      say('m5', 5, 'user', 'Summarize the roadmap.'), say('m6', 6, 'gemini', 'Ship in June.')];
    for (const asked of ['Summarize the roadmap.', 'Summarize …']) {
      const copies = [summary('s1', 20), ack('a1', 20), call('ct', 20), result('cr', 20), say('c5', 20, 'user', asked), say('c6', 20, 'gemini', 'Ship in June.')];
      for (const compress of [swap(chat.map(m => m.id), copies, 20), [{ $set: { messages: copies } }]]) {
        const log = [...live(chat), { $patch: { id: 'm5', content: 'Summarize …' } }, ...compress];
        expect(await turns([...log, { $rewindTo: 'c5' }, ...live(next)])).toEqual(said([...chat.slice(0, 3), ...next]));
      }
    }
  });

  test('two messages sent as one are not taken for an older, shortened message, so a rewind to them removes nothing', async () => {
    const chat = [say('m1', 1, 'user', 'Summarize the roadmap. In one line.'), say('m2', 2, 'gemini', 'May.'), say('m7', 7, 'user', 'Summarize the roadmap.'), say('m8', 8, 'user', 'In one line.'),
      say('m9', 9, 'gemini', 'Do not ship in May.'), say('m10', 10, 'gemini', 'Ship in June.')];
    const copies = [summary('s1', 20), ack('a1', 20), say('c7', 20, 'user', 'Summarize the roadmap.\nIn one line.'), say('c9', 20, 'gemini', 'Do not ship in May.\nShip in June.')];
    for (const compress of [swap(chat.map(m => m.id), copies, 20), [{ $set: { messages: copies } }]]) {
      const log = [...live(chat), { $patch: { updates: [{ id: 'm1', content: 'Summarize …' }, { id: 'm7', content: 'Summarize …' }] } }, ...compress, { $rewindTo: 'c7' }, ...live(next)];
      const parsed = await parse(log);
      for (const turn of (await parse(live(chat))).messages) {
        expect(parsed.messages.map(m => m.text)).toContain(turn.text);
        expect(parsed.filteredMessageIds ?? []).not.toContain(archiveMessageId(turn));
      }
      expect(await unclear(log)).toBe(1);
    }
  });

  test('a history written again whole is the same turns, whether the copies are shortened or not', async () => {
    for (const text of ['Summarize …', (early[0]!.content as Array<{ text: string }>)[0]!.text]) {
      const copies = early.map((m, i) => ({ ...m, id: `c${i}`, timestamp: at(20), ...(i ? {} : { content: [{ text }] }) }));
      const log = [...live(early), { $patch: { id: 'm1', content: 'Summarize …' } }, ...swap(early.map(m => m.id), copies, 20), ...live(next)];
      expect(await turns(log)).toEqual(said([...early, ...next]));
    }
  });

  test('the copies of a long history are not turns, though each is written a moment after the one before', async () => {
    const chat = Array.from({ length: 200 }, (_, i) => ({ ...say(`l${i}`, 1, i % 2 ? 'gemini' : 'user', `${i % 2 ? 'Answer' : 'Question'} ${i}`), timestamp: new Date(Date.parse(at(1)) + i * 5_000).toISOString() }));
    const again = (of: Message[], from: number) => of.map((m, i) => ({ ...m, id: `c-${m.id}`, timestamp: new Date(Date.parse(at(40)) + (from + i) * 2).toISOString() }));
    for (const history of [[summary('s1', 40), ack('a1', 40), ...again(chat.slice(60), 1)], again(chat, 0)])
      for (const compress of [swap(chat.map(m => m.id), history, 41), [{ $set: { messages: history } }]])
        expect(await turns([...live(chat), ...compress, ...live([say('n1', 42, 'user', 'Tell Bob.')])])).toEqual(said([...chat, say('n1', 42, 'user', 'Tell Bob.')]));
  });

  test('a copy the log writes again when its tool call ends is still a copy', async () => {
    const again = { ...compressed[3]!, toolCalls: [{ id: 't1', name: 'read_file', status: 'success' }] };
    expect(await turns([...live(early), ...compression, again, ...live(next)])).toEqual(said([...early, ...next]));
  });

  test('a copy of an answer the model is sent shortened is still a copy, and can still be completed', async () => {
    const shorten = { $patch: { updates: [{ id: 'm6', content: [{ text: 'Moved …' }] }] } };
    const copies = [...compressed.slice(0, 3), say('c6', 20, 'gemini', 'Moved …')];
    const log = [...live(early), shorten, tick(7), ...swap(early.map(m => m.id), copies, 20)];
    expect(await turns([...log, ...live(next)])).toEqual(said([...early, ...next]));
    expect(await turns([...log, { $patch: { updates: [{ id: 'c6', content: [{ text: 'Moved to March. Bob confirmed.' }] }] } }])).toEqual(said([...early.slice(0, 5), say('m6', 6, 'gemini', 'Moved to March. Bob confirmed.')]));
  });

  test('a message that mentions a snapshot, or is answered like one, survives a cancelled request before it', async () => {
    const asked = say('m7', 7, 'user', 'Draft the announcement.');
    for (const later of [[say('m8', 8, 'user', 'Explain the <state_snapshot> tag in this log.')], [say('m8', 8, 'user', 'We ship on Mondays.'), ack('m9', 8)], [summary('m8', 8), ack('m9', 9)]])
      for (const cancel of [{ $patch: { removeIds: ['m7'] } }, { $set: { messages: [...early, ...later] } }, { $patch: { removeIds: ['m5', 'm6'] } }, { $set: { messages: [...early.slice(0, 4), ...later] } }]) {
        const log = [...live([...early, asked, ...later]), cancel];
        expect(await turns(log)).toEqual(said([...early, asked, ...later]));
      }
  });

  test('the rest of an answer that reaches the log under its copy\'s id completes the turn, once', async () => {
    const whole = say('c6', 20, 'gemini', 'Moved to March. Bob confirmed.');
    const cut = say('c6', 20, 'gemini', 'Moved');
    const expected = said([...early.slice(0, 5), { ...whole, timestamp: at(6) }, ...next]);
    const log = [...live(early), ...compression];
    for (const rest of [{ $patch: { updates: [{ id: 'c6', content: whole.content }] } }, { $patch: { id: 'c6', content: whole.content } },
      { $set: { messages: [...compressed.slice(0, 3), whole] } }, whole]) {
      expect(await turns([...log, rest, ...live(next)])).toEqual(expected);
      for (const again of [rest, compressed[3]!, cut, { $patch: { updates: [{ id: 'c6', content: cut.content }] } }])
        expect(await turns([...log, rest, again, ...live(next)])).toEqual(expected);
      const before = [...(await parse(log)).messages, { role: 'assistant' as const, timestamp: at(20), text: 'Moved to March. Bob confirmed.' }].map(archiveMessageId);
      const now = await parse([...log, rest]);
      expect(before.filter(id => !now.messages.map(archiveMessageId).includes(id) && !now.filteredMessageIds?.includes(id))).toEqual([]);
    }
    const other = say('c6', 21, 'gemini', 'Bob knows about the move.');
    expect(await turns([...log, other])).toEqual(said([...early, other]));
  });

  test('a turn that repeats an earlier one is never taken for its copy', async () => {
    const again = [say('n1', 21, 'user', 'Who owns it?'), say('n2', 22, 'gemini', 'Alice owns it.')];
    const notice = { id: 'i1', timestamp: at(23), type: 'info', content: 'Settings saved.' };
    expect(await turns([...live(early), ...compression, notice, ...live(again), { $patch: { removeIds: ['i1'] } }])).toEqual(said([...early, ...again]));
    // The older turns leave the model's history while later ones stay in it under their own ids.
    const kept = [...early, say('m7', 7, 'user', 'Who owns it?'), say('m8', 8, 'gemini', 'Alice owns it.')];
    const partial = [...live(kept), summary('s1', 20), ack('a1', 20), { $patch: { removeIds: ['m1', 'm2', 'm3', 'm4'], orderIds: ['s1', 'a1', 'm5', 'm6', 'm7', 'm8'] } }];
    expect(await turns(partial)).toEqual(said(kept));
    // The same when each message of the new history is recorded like a turn, with and without copies in it.
    const gone = { $patch: { removeIds: ['m1', 'm2', 'm3', 'm4'] } };
    expect(await turns([...live(kept), ...live([summary('s1', 20), ack('a1', 20)]), gone, tick(20)])).toEqual(said(kept));
    const copies = [summary('s1', 20), ack('a1', 20), say('c3', 20, 'user', 'Who owns it?'), say('c4', 20, 'gemini', 'Alice owns it.')];
    const log = [...live(kept), ...live(copies), gone, tick(20), ...live(next)];
    expect(await turns(log)).toEqual(said([...kept, ...next]));
    // A rewind to a turn takes back what was said from it on, not the older turns whose copies the log wrote after it.
    for (const [to, left] of [['m7', early], ['c3', kept], ['s1', kept]] as const)
      expect(await turns([...log.slice(0, -4), { $rewindTo: to }, ...live(next)])).toEqual(said([...left, ...next]));
    const lost = (await parse(log)).filteredMessageIds ?? [];
    expect((await parse(live(kept))).messages.map(archiveMessageId).filter(id => lost.includes(id))).toEqual([]);
  });

  test('a history sync never blanks or shortens what a turn says', async () => {
    const log = [...live(early), { $patch: { updates: [{ id: 'm4', content: [{ functionCall: { name: 'read_file' } }] }] } }];
    expect(await turns(log)).toEqual(said(early));
    expect(await turns([...log, { $patch: { updates: [{ id: 'm2', content: [{ text: 'Milestone 1 …' }] }] } }])).toEqual(said(early));
    const shorter = early.map(m => (m.id === 'm2' ? say('m2', 2, 'gemini', 'Milestone 1 …') : m));
    expect(await turns([...live(early), { $set: { messages: shorter } }])).toEqual(said(early));
    expect(await turns([...live(early), say('m6', 6, 'gemini', 'Moved')])).toEqual(said(early));
    // What an earlier release archived of the shortened answer may go, at the time a later patch gave it too.
    const retimed = await parse([...live(early), { $patch: { id: 'm2', content: 'Milestone 1 …' } }, { $patch: { id: 'm2', timestamp: at(9) } }]);
    expect(retimed.filteredMessageIds).toEqual(expect.arrayContaining([2, 9].map(minute => archiveMessageId({ role: 'assistant', timestamp: at(minute), text: 'Milestone 1 …' }))));
    expect(retimed.messages.map(m => [m.timestamp, m.role, m.text])).toEqual(said(early));
  });

  test('a list that holds the rest of a message completes it', async () => {
    const calls = { ...early[3]!, content: '', toolCalls: [{ id: 't1', name: 'read_file', status: 'success' }] };
    const cut = say('m6', 6, 'gemini', 'Moved');
    const log = [...live([...early.slice(0, 3), calls, early[4]!, cut]), { $set: { messages: early, lastUpdated: at(7) } }];
    expect(await turns([...log, ...live(next)])).toEqual(said([...early, ...next]));
    // What is archived of a cut-off answer may be replaced by the whole one.
    const partial = (await parse(live([cut]))).messages.map(archiveMessageId);
    expect((await parse(log)).filteredMessageIds).toEqual(expect.arrayContaining(partial));
  });

  test('a summary the log changes later is still no turn, and what an earlier release archived of it may go', async () => {
    const changed = await parse([...live(early), ...compression, ...['s1', 'a1'].map(id => ({ $patch: { id, timestamp: at(21) } })), ...live(next)]);
    expect(changed.messages.map(m => [m.timestamp, m.role, m.text])).toEqual(said([...early, ...next]));
    const archived = said([summary('s1', 21), ack('a1', 21)]).map(([timestamp, role, text]) => archiveMessageId({ role: role as 'user' | 'assistant', timestamp, text }));
    expect(changed.filteredMessageIds).toEqual(expect.arrayContaining(archived));
  });

  test('a pasted text full of open snapshot tags, or a long chat with many patches, is read in seconds', async () => {
    const pasted = say('m7', 7, 'user', '<state_snapshot>'.repeat(15_000));
    const long = Array.from({ length: 1_000 }, (_, i) => say(`l${i}`, 8, i % 2 ? 'gemini' : 'user', `${i} ${'word '.repeat(150)}`));
    const patches = long.flatMap(m => Array.from({ length: 5 }, () => ({ $patch: { updates: [{ id: m.id, content: m.content }] } })));
    const started = performance.now();
    expect((await turns([...live([...early, pasted]), ...patches.slice(0, 5), { $patch: { removeIds: ['m1'] } }, tick(8)])).length).toBe(7);
    expect((await turns([...long, ...patches])).length).toBe(1_000);
    expect(performance.now() - started).toBeLessThan(6_000);
  }, 120_000);

  test('with the turns before it gone from the file, the summary is kept as written by the assistant', async () => {
    expect(await turns([...compressed, tick(20), ...live(next)])).toEqual([[at(20), 'assistant', expect.stringContaining('The roadmap was discussed.')], ...said([...compressed.slice(1), ...next])]);
  });
});

test('whenever the log is read while it grows, a later read has or names every turn the earlier one had', async () => {
  const second = swap(['s1', 'a1', 'c5', 'c6', 'n1', 'n2'], [summary('s2', 40), ack('a2', 40), say('d1', 40, 'user', 'Tell Bob.')], 40);
  const logs = [
    [...live(early), ...compression, ...live(next), ...second, { $rewindTo: 'd1' }, ...live([say('n3', 41, 'user', 'Tell Carol.')])],
    [...early, summary('s1', 20), ack('a1', 20), { $patch: { removeIds: ['m1', 'm2'], orderIds: ['s1', 'a1', 'm3', 'm4', 'm5', 'm6'] } }, tick(20), ...live(next), { $rewindTo: 's1' }, next[0]],
    [...live(early), { $set: { messages: compressed } }, ...live(next), { $set: { messages: [...compressed, ...next] } }],
    [...live(early), ...early.map((m, i) => ({ ...m, id: `c${i}`, timestamp: at(20) })), { $patch: { removeIds: early.map(m => m.id) } }, ...live(next)],
  ];
  for (const log of logs) {
    let had: string[] = [];
    for (let n = 1; n <= log.length; n++) {
      const read = await parse(log.slice(0, n));
      const has = read.messages.map(archiveMessageId);
      expect(had.filter(id => !has.includes(id) && !read.filteredMessageIds?.includes(id))).toEqual([]);
      had = [...new Set([...had, ...has])];
    }
  }
});

describe('a turn that leaves the log', () => {
  const asked = say('m7', 7, 'user', 'Draft the announcement.');

  test('a cancelled request keeps its message', async () => {
    const info = { id: 'i1', timestamp: at(7), type: 'info', content: 'Request cancelled.' };
    const log = [...live([...early, asked]), info, tick(7), { $patch: { updates: [{ id: 'm6', content: [{ text: 'Moved to March.' }] }], removeIds: ['m7', 'i1'] } }, tick(7)];
    expect(await turns([...log, ...live(next)])).toEqual(said([...early, asked, ...next]));
  });

  test('a rewind that may be a cancelled request, or whose next line is torn, keeps the turns and says so', async () => {
    const log = [...live([...early, asked]), { $rewindTo: 'm7' }];
    expect(await turns([...log, tick(8), ...live(next)])).toEqual(said([...early, asked, ...next]));
    expect(await unclear([...log, tick(8)])).toBe(1);
    expect(await turns(log, '{"$set":{"lastUp')).toEqual(said([...early, asked]));
    expect(await unclear([...live(early), { $rewindTo: 'gone' }, ...live(next)])).toBe(1);
  });

  test('the user\'s own rewind still removes what they took back', async () => {
    const back = said(early.slice(0, 4));
    const rewound = [...live(early), { $rewindTo: 'm5' }];
    for (const after of [[], live(next), [{ $patch: { removeIds: ['env'] } }, tick(9), ...live(next)], [{ $set: { messages: early.slice(0, 4), lastUpdated: at(9) } }, ...live(next)]]) {
      expect(await turns([...rewound, ...after])).toEqual([...back, ...(after.length ? said(next) : [])]);
      expect(await unclear([...rewound, ...after])).toBe(0);
    }
  });
});

for (const backend of testBackends()) for (const managed of [false, true]) describe(`[${backend}] ${managed ? 'a writer-claimed' : 'an unclaimed'} brain`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); }, 120_000);
  beforeEach(async () => {
    await stopPersistenceConsumer(engine);
    await disposePersistenceConsumer(engine);
    if (engine instanceof PGLiteEngine) await resetPgliteState(engine);
    else {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await truncateCascade(engine, ['sources', 'op_checkpoints']);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.%'");
    }
    home = mkdtempSync(join(tmpdir(), 'gbrain-gemini-home-'));
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`);
    if (managed) await withEnv({ GBRAIN_HOME: home }, () => registerLocalWriter(engine, 'cli'));
    return () => rmSync(home, { recursive: true, force: true });
  });

  const local = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const fileReaders = () => fileArchiveReaders([{ format: 'gemini-cli', root, extension: '.jsonl', extensions: ['.jsonl', '.json'] }]).filter(r => r.harness === 'gemini-cli');
  const archive = (hour: number, readers: ArchiveReader[] = fileReaders()) => local(() => runTranscriptArchive(engine, {
    mode: 'run', readers, now: new Date(`2026-12-08T${hour}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
  const archived = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/gemini-cli/')).map(p => p.body).join('\n');
  const ingest = () => local(async () => runTranscriptsIngest(engine, { paths: [file], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt', ...(managed ? { context: await makeContext(engine, { source: 'default', dry_run: false }) } : {}) }));
  const imported = async () => (await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE type = 'conversation' AND source_id = 'default' AND deleted_at IS NULL")).map(r => r.body).join('\n');
  const expectTurns = (page: string, messages: Message[]) => expect(page.match(/^\*\*(User|Assistant)\*\*.*$/gm)?.map(l => l.replace(/^\*\*(User|Assistant)\*\*[^:]*:\d\d [AP]M\): /, '$1 '))).toEqual(said(messages).map(([, role, text]) => (role === 'user' ? 'User ' : 'Assistant ') + text));

  test('an archived day and an imported page keep what was said before the compression', async () => {
    write(live(early));
    expect((await archive(13)).write_mode).toBe(managed ? 'coordinator' : 'database');
    await ingest();
    write([...live(early), ...compression, ...live(next)]);
    expect(await archive(14)).toMatchObject({ written: 1, errors: [] });
    expect((await ingest()).pages.imported).toBe(1);
    for (const page of [await archived(), await imported()]) expectTurns(page, [...early, ...next]);
    expect((await archive(15)).unchanged).toBe(1);
  }, 120_000);

  test('a run while Gemini CLI writes the compression does not stop the day from growing', async () => {
    write([...live(early), ...compressed]);
    await archive(13);
    write([...live(early), ...compression, ...live(next)]);
    expect(await archive(14)).toMatchObject({ written: 1, errors: [] });
    expectTurns(await archived(), [...early, ...next]);
  }, 120_000);

  test('a day that already lost turns to a compression gets them back on the next run', async () => {
    write([...live(early), ...compression, ...live(next)]);
    // What the archive saved before #13408: the messages the model was still sent.
    const old = [...compressed, ...next].map(m => [m.type === 'user' ? 'user' : 'assistant', m.timestamp, (m.content as Array<{ text: string }>)[0]!.text] as Turn);
    await archive(13, [staticReader('gemini-cli', [conversation('gemini-cli', SID, old)])]);
    expect(await archived()).not.toContain('Alice owns it.');
    expect(await archive(14)).toMatchObject({ written: 1, errors: [] });
    expectTurns(await archived(), [...early, ...next]);
  }, 120_000);

  test.each(['patch', 'list'])('a day saved with an answer a %s had shortened gets the whole answer and keeps growing', async kind => {
    const short = say('m2', 2, 'gemini', 'Milestone 1 …');
    const shortened = early.map(m => (m.id === 'm2' ? short : m));
    write(live(shortened));
    await archive(13);
    expect(await archived()).toContain('Milestone 1 …');
    write([...live(early), kind === 'patch' ? { $patch: { updates: [{ id: 'm2', content: short.content }] } } : { $set: { messages: shortened } }, ...live(next)]);
    expect(await archive(14)).toMatchObject({ written: 1, errors: [] });
    expectTurns(await archived(), [...early, ...next]);
  }, 120_000);

  test('a cancelled request stays on the saved page and the run says so; the user\'s rewind removes the turns', async () => {
    const asked = say('m7', 7, 'user', 'Draft the announcement.');
    write(live([...early, asked]));
    await archive(13);
    write([...live([...early, asked]), { $rewindTo: 'm7' }, tick(8), ...live(next)]);
    const note = '1 chat(s) dropped turns without showing whether you took them back; gbrain kept those turns';
    expect((await archive(14)).info).toContain(note);
    expect(fmtSummary(await ingest())).toContain(note);
    for (const page of [await archived(), await imported()]) expectTurns(page, [...early, asked, ...next]);
    write([...live([...early, asked]), { $rewindTo: 'm7' }, tick(8), ...live(next), { $rewindTo: 'm5' }]);
    expect((await archive(15)).written).toBe(1);
    await ingest();
    for (const page of [await archived(), await imported()]) expectTurns(page, early.slice(0, 4));
  }, 120_000);

  test('a file rewritten with only the shortened history does not shorten the archived day', async () => {
    write(live(early));
    await archive(13);
    write([...compressed, tick(20), ...live(next), ...swap(['s1', 'a1', 'c5', 'c6', 'n1', 'n2'], [summary('s2', 40), ack('a2', 40)], 40)]);
    await archive(14);
    for (const m of said(early)) expect(await archived()).toContain(m[2]!);
  }, 120_000);
});

test('the copy of a tool call belongs to that call: a rewind to it leaves an earlier call alone, and an answer copied as only its call is shown once', async () => {
  const tool = (id: string, minute: number, call: string, text = '') => ({ ...say(id, minute, 'gemini', text), toolCalls: [{ id: call, name: 'read_file', status: 'success' }] });
  const answer = say('t2', 10, 'gemini', 'The file is empty.');
  const chat = [...early, tool('t0', 7, 'one'), tool('t1', 9, 'two'), answer];
  const history = [summary('s1', 20), ack('a1', 20), tool('d1', 20, 'two'), { ...answer, id: 'd2', timestamp: at(20) }];
  const late = { $patch: { id: 't0', content: [{ text: 'Nothing in there.' }] } };
  const spoken = [tool('m6b', 7, 'three', 'Let me check.')];
  for (const [i, compress] of [swap(chat.map(m => m.id), history, 20), [{ $set: { messages: history } }]].entries()) {
    expect(await turns([...live(chat), ...compress, { $rewindTo: 'd1' }, late, ...live(next)])).toEqual(said([...early, say('t0', 7, 'gemini', 'Nothing in there.'), ...next]));
    const copies = [summary('s1', 20), ack('a1', 20), tool('d3', 20, 'three')];
    const again = i ? [{ $set: { messages: copies } }] : swap([...early, ...spoken].map(m => m.id), copies, 20);
    expect(await turns([...live([...early, ...spoken]), ...again, tool('d3', 20, 'three', 'Let me check.'), tick(21), ...live(next)])).toEqual(said([...early, ...spoken, ...next]));
    // What the copy says later is its own turn, unless it is what the call said.
    for (const other of [tool('d3', 20, 'three', 'No.'), tool('d3', 20, 'three', 'No results in the whole folder.')])
      for (const later of [{ $patch: { id: 'd3', content: other.content } }, { $set: { messages: [...copies.slice(0, 2), other] } }, other]) {
        const session = await parse([...live([...early, ...spoken]), ...again, later, tick(21)]);
        expect(session.messages.map(m => [m.timestamp, m.role, m.text])).toEqual(said([...early, ...spoken, other]));
        expect(session.filteredMessageIds ?? []).not.toContain(archiveMessageId({ role: 'assistant', timestamp: at(20), text: said([other])[0]![2]! }));
      }
  }
});

describe('a spoken tool call that is copied without its text', () => {
  const TEXT = 'Let me check all the files in the folder.';
  const call = (id: string, minute: number, text: string) => ({ ...say(id, minute, 'gemini', text), toolCalls: [{ id: 'three', name: 'read_file', status: 'success' }] });
  const chat = [...early, call('m7', 7, TEXT), say('m8', 8, 'user', 'And?'), say('m9', 9, 'gemini', 'All good.')];
  const copies = [...compressed, call('c7', 20, ''), say('c8', 20, 'user', 'And?'), say('c9', 20, 'gemini', 'All good.')];
  const logs = [swap(chat.map(m => m.id), copies, 20), [{ $set: { messages: copies } }]].map(compress => [...live(chat), ...compress]);

  test('is still that call: a rewind to it, or past it, takes back what the user chose', async () => {
    for (const log of logs)
      for (const [to, kept] of [['s1', 4], ['c5', 4], ['c7', 6], ['c8', 7]] as const) {
        const rewound = [...log, { $rewindTo: to }, ...live(next)];
        expect(await turns(rewound)).toEqual(said([...chat.slice(0, kept), ...next]));
        expect(await unclear(rewound)).toBe(0);
      }
  });

  test('keeps another answer that is written under the copy bit by bit', async () => {
    for (const log of logs)
      for (const [parts, own] of [[['Let me', 'Let me try again.'], [say('c7', 20, 'gemini', 'Let me try again.')]], [['Let me', 'Let me check all'], []], [[TEXT, 'Let me check …'], []]] as const) {
        const session = await parse([...log, ...parts.map(text => ({ $patch: { id: 'c7', content: [{ text }] } })), tick(21)]);
        expect(session.messages.map(m => [m.timestamp, m.role, m.text])).toEqual(said([...chat, ...own]));
        for (const m of own) expect(session.filteredMessageIds ?? []).not.toContain(archiveMessageId({ role: 'assistant', timestamp: m.timestamp, text: 'Let me try again.' }));
      }
  });
});

test('the answer to a copied tool call does not stand for the call, so a rewind past both keeps an earlier turn with the same words', async () => {
  const fn = (key: 'functionCall' | 'functionResponse') => ({ [key]: { id: 't1', name: 'read_file', ...(key === 'functionCall' ? { args: {} } : { response: { output: 'owner: Alice' } }) } });
  const call = { ...say('m4', 4, 'gemini', 'Let me check.'), toolCalls: [{ id: 't1', name: 'read_file', args: {}, result: [fn('functionResponse')] }] };
  for (const [first, joined] of [['Let me check.', true], ['Let me check.', false], ['One moment.', true]] as const) {
    const chat = [say('m1', 1, 'user', 'Check the file.'), say('m2', 2, 'gemini', first), call, say('m5', 5, 'gemini', 'The file is clean.')];
    const middle = joined ? [{ ...say('c4', 30, 'gemini', ''), content: [{ text: 'Let me check.' }, fn('functionCall')] }, { ...say('r4', 30, 'user', ''), content: [fn('functionResponse')] }]
      : [say('c2', 30, 'gemini', 'Let me check.'), { ...say('c4', 30, 'gemini', ''), content: [fn('functionCall')] }, { ...say('r4', 30, 'user', ''), content: [fn('functionResponse')] }];
    const history = [summary('s2', 30), ack('a2', 30), ...middle, say('c5', 30, 'gemini', 'The file is clean.')];
    const kept = joined ? 2 : 1;
    for (const compress of [swap(chat.map(m => m.id), history, 30), [{ $set: { messages: history } }]]) {
      const log = [...live(chat), ...compress];
      expect(await turns(log)).toEqual(said(chat));
      const last = say('n1', 31, 'user', 'What is next?');
      expect(await turns([...log, { $rewindTo: 's2' }, ...live([last])])).toEqual(said([...chat.slice(0, kept), last]));
    }
  }
});
