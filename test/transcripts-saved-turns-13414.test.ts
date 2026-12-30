/**
 * #13414: importing a chat again removed the saved turns its file no longer held: Grok replaces its file when it shortens
 * a chat, and a Codex rollout over the size limit is read only at its start and end. The conversation archive kept such a
 * day but stopped adding to it. A saved turn now stays, and new ones are added, whatever the tool. Synthetic chats only.
 * PGLite, and Postgres with DATABASE_URL; with and without a writer claim.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import { fmtSummary } from '../src/commands/transcripts.ts';
import { addGroup, addMember, removeGroup } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { fenceLibraryExcerpt } from '../src/core/libraries/envelope.ts';
import { carryWithheld, LIBRARY_REPLY_WITHHELD, withholdReply } from '../src/core/libraries/session-mark.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { ARCHIVE_TIMEZONE_KEY, archiveGroupPrincipal, readArchiveLedger, runTranscriptArchive, setArchiveEnabled, type ArchiveReader } from '../src/core/transcripts/archive.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { geminiCliAdapter } from '../src/core/transcripts/gemini-cli.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { defaultUserPatternsPath, redactSession, renderSessionParts } from '../src/core/transcripts/render.ts';
import { redactAgain } from '../src/core/transcripts/known-secrets.ts';
import { keepSavedTurns, parseSavedTurns, sameWords } from '../src/core/transcripts/saved-turns.ts';
import { filteredMessages, setFilteredMessages, type ParsedSession, type TranscriptFormat, type TranscriptMessage } from '../src/core/transcripts/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const at = (minute: number) => `2026-12-08T${String(11 + Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00.000Z`;
const say = (minute: number, text: string, role: 'user' | 'assistant' = minute % 2 ? 'assistant' : 'user'): TranscriptMessage => ({ role, timestamp: at(minute), text });
const chat = (messages: TranscriptMessage[], harness: TranscriptFormat = 'codex', raw?: Record<string, unknown>): ParsedSession =>
  ({ meta: { harness, sessionId: 's', startedAt: messages[0]!.timestamp, ownerBasis: 'session_user', ...(raw ? { raw } : {}) }, messages });
const GROK = { timestamp_source: 'summary.json' };
const redact = (s: ParsedSession) => redactSession(s, { patterns: [] });
const bodies = (s: ParsedSession, partTargetBytes = 1_000_000, layout: 'single' | 'split' = 'single') =>
  renderSessionParts(redact(s), { sourcePath: '', partTargetBytes, layout }).parts.map(p => p.body.split('\n'));
const saved = (pages: string[][], ownerKnown = true) => ({ turns: parseSavedTurns(pages), ownerKnown, parts: pages.length });
const again = (pages: string[][], now: ParsedSession) => keepSavedTurns(saved(pages), now, redact(now), redact);
const texts = (kept: ReturnType<typeof again>) => kept?.redacted.session.messages.map(m => m.text);

/** mulberry32: integers below `n`, the same for the same seed. Its state never leaves 32 bits, so it does not fall into a short cycle. */
const generator = (seed: number) => (n: number) => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};

describe('lining up a saved page with a shorter chat file', () => {
  const full = [say(0, 'one'), say(1, 'two'), say(2, 'yes'), say(3, 'three'), say(4, 'yes'), say(5, 'four')];

  test('a file that holds every saved turn is written from the file alone', () => {
    expect(again(bodies(chat(full)), chat(full))).toBeNull();
    expect(again(bodies(chat(full)), chat([...full, say(6, 'five')]))).toBeNull();
    expect(again(bodies(chat(full)), chat([say(-1 + 1, 'zero', 'assistant'), ...full]))).toBeNull();
  });

  test('missing turns go back where they were, and a turn said twice stays twice', () => {
    const page = bodies(chat(full));
    expect(texts(again(page, chat([full[4]!, full[5]!, say(6, 'five')])))).toEqual(['one', 'two', 'yes', 'three', 'yes', 'four', 'five']);
    expect(texts(again(page, chat([full[0]!, full[5]!, say(6, 'five')])))).toEqual(['one', 'two', 'yes', 'three', 'yes', 'four', 'five']);
    expect(texts(again(page, chat([say(6, 'five'), say(7, 'six')])))).toEqual(['one', 'two', 'yes', 'three', 'yes', 'four', 'five', 'six']);
    expect(texts(again(page, chat([full[0]!, say(1, 'found later', 'user'), full[5]!])))).toEqual(['one', 'two', 'found later', 'yes', 'three', 'yes', 'four']);
  });

  test('a tool that restamps the chat (Grok) adds nothing twice', () => {
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const last = say(5, 'four, and that is all of it');
    const page = bodies(chat([...full.slice(0, 5).map(start), { ...last, timestamp: at(9) }], 'grok', GROK));
    const now = chat([...full.slice(3, 5).map(start), start(last), start(say(6, 'five')), say(30, 'six')], 'grok', GROK);
    expect(texts(again(page, now))).toEqual(['one', 'two', 'yes', 'three', 'yes', last.text, 'five', 'six']);
    // The same file once more, also when all it has is short.
    const short = bodies(chat([start(full[0]!), say(9, 'yes')], 'grok', GROK));
    expect(again(short, chat([say(9, 'yes')], 'grok', GROK))).toMatchObject({ kept: 1, added: 0 });
  });

  test('a saved turn that has grown is the same turn; a shorter new one is another', () => {
    const page = bodies(chat([...full, say(7, 'The launch moved to March.')]));
    const grown = again(page, chat([full[5]!, say(7, 'The launch moved to March. Bob confirmed.')]))!;
    expect(texts(grown)!.slice(-2)).toEqual(['four', 'The launch moved to March. Bob confirmed.']);
    expect(grown).toMatchObject({ kept: 5, added: 1 });
    expect(texts(again(page, chat([...full, say(7, 'The launch'), say(8, 'Next')])))!.slice(-4)).toEqual(['four', 'The launch moved to March.', 'The launch', 'Next']);
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const long = bodies(chat([say(0, 'ok, deploy the migration and notify Alice'), start(say(1, 'It is done.'))], 'grok', GROK));
    expect(texts(again(long, chat([say(0, 'ok'), start(say(1, 'Anything else?')), say(40, 'no')], 'grok', GROK)))).toEqual(['ok, deploy the migration and notify Alice', 'It is done.', 'ok', 'Anything else?', 'no']);
  });

  test('a longer answer of another time that starts with the saved one is another answer (#15021)', () => {
    const [ask, short] = [say(0, 'How many seeds fit in a tray?'), say(1, 'The estimated seed count per tray is 40')];
    const long = 'The estimated seed count per tray is 400';
    for (const later of [at(2), at(90), '2026-12-09T11:00:00.000Z']) {
      const now = chat([ask, { ...short, timestamp: later, text: long }, { ...say(2, 'And the spacing?'), timestamp: later }], 'chatgpt');
      const kept = again(bodies(chat([ask, short], 'chatgpt')), now)!;
      expect(texts(kept)).toEqual([ask.text, short.text, long, 'And the spacing?']);
      expect(kept.redacted.session.messages[1]!.timestamp).toBe(at(1));
      expect(kept).toMatchObject({ kept: 1, added: 2 });
      // The page that has both stays as it is.
      const both = bodies(kept.redacted.session);
      expect(again(both, now)).toMatchObject({ kept: 1, added: 0 });
      expect(texts(again(both, chat([ask, short], 'chatgpt')))).toEqual([ask.text, short.text, long, 'And the spacing?']);
    }
    // A message without a time borrows its neighbour's, and Grok's own times move: neither says it is the same answer.
    for (const [agent, extra, timestamp] of [['chatgpt', undefined, undefined], ['grok', GROK, at(1)]] as const) {
      const now = chat([ask, { ...short, timestamp, text: long }], agent, extra);
      const kept = again(bodies(chat([ask, { ...short, timestamp: at(0) }], agent, extra)), now)!;
      expect(texts(kept)).toEqual([ask.text, short.text, long]);
      expect(again(bodies(kept.redacted.session), now)).toMatchObject({ added: 0 });
    }
    // Finished in the same minute, it is the same answer.
    expect(again(bodies(chat([ask, short])), chat([ask, say(1, `${short.text} or a little more`), say(2, 'And the spacing?')]))).toBeNull();
  });

  test('the same words hours later are a new turn', () => {
    const page = bodies(chat([say(0, 'yes'), say(1, 'Deployed staging.'), say(2, 'ok'), say(3, 'Ready for prod.')]));
    const later = again(page, chat([say(300, 'yes')]))!;
    expect(later).toMatchObject({ kept: 4, added: 1 });
    expect(texts(again(page, chat([say(300, 'yes'), say(301, 'Deployed prod.')])))).toEqual(['yes', 'Deployed staging.', 'ok', 'Ready for prod.', 'yes', 'Deployed prod.']);
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const grok = bodies(chat([start(say(0, 'yes')), start(say(1, 'Deployed staging.')), start(say(2, 'ok')), say(3, 'Ready for prod.')], 'grok', GROK));
    expect(texts(again(grok, chat([start(say(0, 'yes')), say(301, 'Deployed prod.')], 'grok', GROK)))).toEqual(['yes', 'Deployed staging.', 'ok', 'Ready for prod.', 'yes', 'Deployed prod.']);
  });

  test('a few short words never stand for a turn of another time', () => {
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const grok = (page: TranscriptMessage[], now: TranscriptMessage[]) => {
      const stamp = (list: TranscriptMessage[]) => list.map((m, i) => (i === list.length - 1 ? m : start(m)));
      return texts(again(bodies(chat(stamp(page), 'grok', GROK)), chat(stamp(now), 'grok', GROK)));
    };
    const page = [say(0, 'Deploy?'), say(1, 'Yes.'), say(2, 'no')];
    expect(grok(page, [say(240, 'normalizing the schema now')])).toEqual(['Deploy?', 'Yes.', 'no', 'normalizing the schema now']);
    expect(texts(again(bodies(chat(page)), chat([say(2, 'noted, thanks')])))).toEqual(['Deploy?', 'Yes.', 'no', 'noted, thanks']);
    expect(grok([say(0, 'go on'), say(1, 'ok', 'user'), say(2, 'Started.', 'assistant'), say(3, 'Done.')], [say(200, 'ok'), say(201, 'Done.')]))
      .toEqual(['go on', 'ok', 'Started.', 'Done.', 'ok', 'Done.']);
    expect(grok([say(0, 'Deploy?'), say(10, 'ok')], [say(130, 'ok')])).toEqual(['Deploy?', 'ok', 'ok']);
    expect(grok([say(0, 'yes'), say(1, 'Started.')], [say(130, 'yes')])).toEqual(['yes', 'Started.', 'yes']);
    const morning = [say(0, 'yes'), say(1, 'ok'), say(2, 'go on')];
    expect(texts(again(bodies(chat(morning)), chat(morning.map((m, i) => ({ ...m, timestamp: at(300 + i) })))))).toEqual(['yes', 'ok', 'go on', 'yes', 'ok', 'go on']);
  });

  test('a message the adapter names as taken back is not kept, another with the same words is', () => {
    const now = chat([full[5]!, say(6, 'five')]);
    setFilteredMessages(now, [full[2]!, full[1]!]);
    expect(texts(again(bodies(chat(full)), now))).toEqual(['one', 'three', 'yes', 'four', 'five']);
    // One without a time names no turn for certain.
    const undated = chat([full[5]!, say(6, 'five')]);
    setFilteredMessages(undated, [{ role: 'user', timestamp: '', text: 'one' }]);
    expect(again(bodies(chat(full)), undated)).toMatchObject({ kept: 5, removed: 0 });
  });

  test('a reply saved in full stays when the file now has a note in its place, and the note is not saved beside it', () => {
    const asked = [say(0, 'one'), say(1, 'Tents stood in the park.'), say(2, 'ok'), say(3, 'More tents came.'), say(4, 'yes'), say(4, 'And blankets.', 'assistant')];
    const omit = (list: TranscriptMessage[]) => list.map(m => (m.role === 'assistant' ? withholdReply(m) : m));
    const start = (m: TranscriptMessage) => carryWithheld(m, { ...m, timestamp: at(0) });
    for (const [stamp, meta] of [[(m: TranscriptMessage) => m, ['codex']], [start, ['grok', GROK]]] as const) {
      const as = (list: TranscriptMessage[]) => chat(list.map(stamp), ...(meta as unknown as ['grok', typeof GROK]));
      const page = bodies(as(asked));
      expect(again(page, as(omit(asked)))).toMatchObject({ kept: 3, added: 0 });
      expect(texts(again(page, as(omit(asked))))).toEqual(asked.map(m => m.text));
      const more = [...omit(asked), say(6, 'And the next day?'), withholdReply(say(7, 'More of them.'))];
      expect(texts(again(page, as(more)))).toEqual([...asked.map(m => m.text), 'And the next day?', LIBRARY_REPLY_WITHHELD]);
      // A page that has the notes itself: nothing to keep, and a reply the file has again replaces its note.
      expect(again(bodies(as(omit(asked))), as(more))).toBeNull();
      expect(again(bodies(as(omit(asked))), as(asked))).toBeNull();
    }
    // At another time the note stands for a reply the page does not have; it proves nothing about the turns around it.
    expect(texts(again(bodies(chat(asked)), chat([say(300, 'ok'), withholdReply(say(301, 'x'))])))).toEqual([...asked.map(m => m.text), 'ok', LIBRARY_REPLY_WITHHELD]);
    // In the same minute too: with nothing else in common, the note is another reply's.
    const same = [say(0, 'What is 2 + 2?'), { ...say(0, '4.'), role: 'assistant' as const }];
    expect(texts(again(bodies(chat(same)), chat([say(0, 'Look at the old reports.'), withholdReply({ ...say(0, 'x'), role: 'assistant' as const })])))).toEqual(['What is 2 + 2?', '4.', 'Look at the old reports.', LIBRARY_REPLY_WITHHELD]);
    // Of two equal replies in one minute one was taken back; the note stands for the other, run after run.
    const twice = [say(0, 'Run it.'), say(1, 'Done.'), say(1, 'Done.'), say(2, 'Go on.')];
    const oneLeft = chat([twice[0]!, withholdReply(twice[1]!), twice[3]!]);
    setFilteredMessages(oneLeft, [twice[2]!]);
    const first = again(bodies(chat(twice)), oneLeft)!;
    const chatOf = (from: ParsedSession, ...more: TranscriptMessage[]) => { const next = chat([...from.messages, ...more]); setFilteredMessages(next, filteredMessages(from)); return next; };
    expect(texts(first)).toEqual(['Run it.', 'Done.', 'Go on.']);
    expect(texts(again(bodies(first.redacted.session), oneLeft)) ?? []).not.toContain(LIBRARY_REPLY_WITHHELD);
    // Also when the page has only the kept one left, and the file still names the other.
    expect(texts(again(bodies(first.redacted.session), chatOf(oneLeft, say(9, 'What now?'))))).toEqual(['Run it.', 'Done.', 'Go on.', 'What now?']);
    // A reply saved half-way stays as far as the page has it, and one with a secret is known by the words around it.
    const half = [say(0, 'Look it up.'), say(1, 'The tents stood in the park until')];
    expect(texts(again(bodies(chat(half)), chat([half[0]!, withholdReply(say(1, `${half[1]!.text} winter.`)), say(5, 'Thanks.', 'user')])))).toEqual([half[0]!.text, half[1]!.text, 'Thanks.']);
    const key = [say(0, 'What is the login?'), say(1, 'DB_PASSWORD=hunter2horse9staple is the one.')];
    const page = bodies(chat(key));
    expect(page.flat().join('\n')).toContain('<REDACTED:');
    expect(texts(again(page, chat([key[0]!, withholdReply(key[1]!), say(5, 'Thanks.', 'user')])))![1]).toContain('<REDACTED:');
    // A reply taken back is not kept because a note of the same minute stands for the next one.
    const retried = chat([asked[0]!, withholdReply(say(1, 'Another answer.'))]);
    setFilteredMessages(retried, [asked[1]!]);
    expect(again(bodies(chat(asked.slice(0, 2))), retried)).toBeNull();
  });

  test('a message taken back, though the log records it more than once, takes one turn off the page', async () => {
    const [first, second] = [0, 30].map(second => ({ role: 'user' as const, timestamp: at(5).replace(':00.000Z', `:${String(second).padStart(2, '0')}.000Z`), text: 'Try again.' }));
    const now = chat([say(6, 'six', 'user')]);
    setFilteredMessages(now, [second!, second!]);
    expect(texts(again(bodies(chat([first!, second!, say(6, 'six', 'user')])), now))).toEqual(['Try again.', 'six']);
    // As Gemini CLI writes it: every message once when it is said, and gbrain reads it once more for the turn it keeps.
    const file = join(base, 'gemini', '.gemini', 'tmp', 'p', 'chats', 'session-2026-12-08T11-05-ab123456.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    const row = (id: string, m: TranscriptMessage) => ({ id, timestamp: m.timestamp, type: 'user', content: [{ text: m.text }] });
    writeFileSync(file, lines([{ sessionId: 'ab123456-1111-4222-8333-444455556666', projectHash: 'p', startTime: at(5), lastUpdated: at(5), kind: 'main' },
      row('m2', second!), { $set: { lastUpdated: at(5) } }, { $rewindTo: 'm2' }, row('m3', say(6, 'six', 'user')), { $set: { lastUpdated: at(6) } }]));
    const read = (await geminiCliAdapter.parse(file).next()).value as ParsedSession;
    expect(filteredMessages(read)).toEqual([second!]);
  });

  test('a long message taken back leaves every part of it', () => {
    const long = say(2, 'word '.repeat(9_000).trim());
    const now = chat([full[0]!, full[1]!, say(6, 'five')]);
    setFilteredMessages(now, [long]);
    expect(again(bodies(chat([full[0]!, full[1]!, long]), 12_000, 'split'), now)).toBeNull();
    const cut = chat([full[1]!, say(6, 'five')]);
    setFilteredMessages(cut, [long]);
    expect(texts(again(bodies(chat([full[0]!, full[1]!, long]), 12_000, 'split'), cut))).toEqual(['one', 'two', 'five']);
  });

  test('parts are read as one chat: repeated messages count once and a long message is whole again', () => {
    const long = say(8, 'word '.repeat(9_000).trim());
    const messages = [...Array.from({ length: 40 }, (_, i) => say(i, `turn ${i} ${'x'.repeat(200)}`)), say(40, 'yes'), say(41, 'yes', 'user'), long, say(50, 'last')];
    const pages = bodies(chat(messages), 12_000, 'split');
    expect(pages.length).toBeGreaterThan(4);
    expect(again(pages, chat(messages))).toBeNull();
    const kept = again(pages, chat([...messages.slice(20), say(51, 'new')]))!;
    expect(kept.kept).toBe(20);
    expect(texts(kept)).toEqual([...messages.map(m => m.text), 'new']);
    // Nothing is lost when the file no longer holds the long message, and the pages come out the same the next time.
    const without = chat([say(50, 'last'), say(51, 'new')]);
    const second = again(pages, without)!;
    expect(second.redacted.session.messages.map(m => m.text).join('').replace(/\s/g, '')).toBe([...messages.map(m => m.text), 'new'].join('').replace(/\s/g, ''));
    const next = renderSessionParts(second.redacted, { sourcePath: '', partTargetBytes: 12_000, layout: 'split' }).parts.map(p => p.body);
    const third = again(next.map(b => b.split('\n')), without)!;
    expect(renderSessionParts(third.redacted, { sourcePath: '', partTargetBytes: 12_000, layout: 'split' }).parts.map(p => p.body)).toEqual(next);
  });

  test('a very long message with a short first line, or in a wide script, is whole again and can be taken back', () => {
    for (const text of [`Here is the JSON output:\n${'x'.repeat(40_000)}`, '\u4f60\u597d'.repeat(6_000)]) {
      const messages = [full[0]!, say(1, text), say(2, 'thanks')];
      const page = bodies(chat(messages), 29_000, 'split');
      expect(page.length).toBeGreaterThan(1);
      expect(again(page, chat(messages))).toBeNull();
      const cut = chat([messages[1]!, messages[2]!, say(3, 'more')]);
      expect(texts(again(page, cut))).toEqual(['one', text, 'thanks', 'more']);
      const back = chat([say(2, 'thanks'), say(3, 'more')]);
      setFilteredMessages(back, [messages[1]!]);
      expect(texts(again(page, back))).toEqual(['one', 'thanks', 'more']);
    }
  });

  const SECRET = ['q7Zp2LmX9v', 'T4sKd8RwB1'].join('');
  const gave = say(0, `the header is Authorization: Bearer ${SECRET}`);

  test('a kept turn passes through today\'s redaction, and a redacted one is not written in the clear', () => {
    const before = [gave, say(1, `noted, ${SECRET} is the token you gave me`), say(2, 'thanks a lot')];
    const page = bodies(chat(before));
    expect(page.flat().join('\n')).not.toContain(SECRET);
    expect(again(page, chat(before))).toBeNull();
    const kept = again(page, chat([before[1]!, before[2]!, say(3, 'done')]))!;
    expect(texts(kept)!.join('\n')).not.toContain(SECRET);
    expect(kept.redacted.session.messages).toHaveLength(4);
    const now = chat([before[2]!, say(3, 'done')]);
    const stricter = (s: ParsedSession) => redactSession(s, { patterns: [{ regex: /project-x/g, source: 'project-x' }] });
    const later = keepSavedTurns(saved(bodies(chat([say(0, 'about project-x'), before[2]!]))), now, stricter(now), stricter)!;
    expect(texts(later)).toEqual(['about <REDACTED:user-pattern>', 'thanks a lot', 'done']);
  });

  test('a kept turn does not name a speaker the redaction rules now remove', () => {
    const named = (minute: number, text: string) => ({ ...say(minute, text, 'user'), speaker: 'alice-example' });
    const before = [named(0, 'Is the launch on Monday?'), say(1, 'Yes, on Monday.'), named(2, 'And the party?')];
    const page = saved(bodies(chat(before)));
    const stricter = (s: ParsedSession) => redactSession(s, { patterns: [{ regex: /alice-example/g, source: 'alice-example' }] });
    for (const [now, words] of [[before.slice(1), before], [[...before.slice(2), say(3, 'On Friday.')], [...before, say(3, 'On Friday.')]]] as const) {
      const file = chat([...now]);
      const { messages } = keepSavedTurns(page, file, stricter(file), stricter)!.redacted.session;
      expect(messages.map(m => m.text)).toEqual(words.map(m => m.text));
      expect(messages.map(m => m.role)).toEqual(words.map(m => m.role));
      expect(JSON.stringify(messages)).not.toContain('alice-example');
      expect(sameWords(page, messages)).toBe(false);
    }
    const whole = chat(before);
    expect(keepSavedTurns(page, whole, stricter(whole), stricter)).toBeNull();
  });

  test('a rule that matches the words User and Assistant leaves the turns without a name as they are', () => {
    const rule = (s: ParsedSession) => redactSession(s, { patterns: [{ regex: /ser|tan/g, source: 'ser|tan' }] });
    const before = [say(0, 'Is the launch on Monday?', 'user'), say(1, 'Yes, on Monday.', 'assistant'), say(2, 'And the party?', 'user'), say(3, 'On Friday.', 'assistant')];
    const words = before.map(m => m.text);
    let page = saved(bodies(chat(before)));
    for (let run = 0; run < 3; run++) {
      const file = chat(before.slice(1));
      const { messages } = keepSavedTurns(page, file, rule(file), rule)!.redacted.session;
      expect(messages.map(m => m.text)).toEqual(words);
      expect(messages.map(m => m.speaker)).toEqual(before.map(() => undefined));
      expect(sameWords(page, messages)).toBe(true);
      page = saved(bodies(chat(messages)));
    }
  });

  test('a short turn with a redacted secret stays redacted when the chat is restamped, very long or without times', () => {
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const use = say(10, `Use ${SECRET}`);
    const grok = again(bodies(chat([gave, use], 'grok', GROK)), chat([start(use), say(30, 'done')], 'grok', GROK))!;
    expect(texts(grok)!.join('\n')).not.toContain(SECRET);
    const many = Array.from({ length: 2_100 }, (_, i) => say(20 + (i % 3), 'yes', 'assistant'));
    const long = again(bodies(chat([gave, ...many.slice(0, 1_000), use, ...many.slice(1_000)])), chat([...many.slice(300, 1_000), use, ...many.slice(1_000), say(40, 'done')]))!;
    expect(texts(long)!.join('\n')).not.toContain(SECRET);
    const undated = chat([gave, { ...use, timestamp: '' }, say(20, 'ok', 'assistant')]);
    const now = chat([{ ...use, timestamp: '' }, say(20, 'ok', 'assistant'), say(30, 'done')]);
    expect(texts(again(bodies(undated), now))!.join('\n')).not.toContain(SECRET);
    // The file has nothing less than the page, but no longer the words that gave the secret away.
    expect(texts(again(bodies(chat([{ ...gave, text: `Use <REDACTED:bearer>` }, say(1, 'ok')])), chat([{ ...gave, text: `Use ${SECRET}` }, say(1, 'ok')])))).toEqual(['Use <REDACTED:bearer>', 'ok']);
  });

  test('what a rule knew by the words around it stays redacted, and other messages stay as they are', () => {
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const cookie = say(1, `Use ${SECRET}`, 'user');
    const page = bodies(chat([say(0, `Cookie: session=${SECRET}`), cookie, say(2, 'ok')]));
    expect(page.flat().join('\n')).toContain('Use <REDACTED:cookie_header>');
    expect(texts(again(page, chat([cookie, say(2, 'ok'), say(3, 'done')])))!.join('\n')).not.toContain(SECRET);
    for (const word of ['xyz99', 'AbCdEfGh!@#']) {
      const list = [say(0, 'Here is my password:'), say(1, word, 'user'), say(1, 'yes', 'user'), say(2, 'ok')];
      const marked = bodies(chat(list));
      expect(marked.flat().join('\n')).not.toContain(word);
      expect(texts(again(marked, chat([list[1]!, list[2]!, say(3, 'done')])))).toEqual(['Here is my password:', '<REDACTED:labeled_credential>', 'yes', 'ok', 'done']);
    }
    const others = [say(200, 'Deployment2026 succeeded on cluster-west-1, notify Alice.', 'user'), say(201, 'v2.4.1-hotfix', 'user'), say(202, 'Use postgres16 for the analytics database', 'user')];
    for (const marks of [['Here is my password:', '<REDACTED:labeled_credential>'], ['the header is gone', 'Use <REDACTED:bearer>']]) {
      const stamp = (list: TranscriptMessage[]) => chat(list.map((m, i) => (i === list.length - 1 ? m : start(m))), 'grok', GROK);
      expect(texts(again(bodies(stamp([say(0, marks[0]!), say(2, marks[1]!)])), stamp(others)))!.slice(2)).toEqual(others.map(m => m.text));
      expect(texts(again(bodies(chat([say(0, marks[0]!), say(2, marks[1]!)])), chat(others.map((m, i) => ({ ...m, timestamp: at(i === 1 ? 3 : 2) })))))!.slice(2)).toEqual(expect.arrayContaining(others.map(m => m.text)));
    }
  });

  test('a redacted turn never stands for another one', () => {
    const start = (m: TranscriptMessage) => ({ ...m, timestamp: at(0) });
    const key = `sk-ant-api03-${'a1B2'.repeat(12)}`;
    const deploy = 'Deploy the new billing service to production and notify Alice.';
    const grok = bodies(chat([start(say(0, key)), say(5, 'Noted.')], 'grok', GROK));
    expect(grok.flat().join('\n')).toContain('<REDACTED:anthropic>');
    expect(texts(again(grok, chat([start(say(0, deploy)), say(120, 'Done.')], 'grok', GROK)))).toEqual(['<REDACTED:anthropic>', 'Noted.', deploy, 'Done.']);
    for (const mark of ['anthropic', 'bearer']) {
      const page = bodies(chat([say(0, `Please update the configuration for <REDACTED:${mark}>`), say(1, 'Noted.')]));
      expect(texts(again(page, chat([say(300, 'Please update the configuration for the production database'), say(301, 'Done.')])))!.slice(2)).toEqual(['Please update the configuration for the production database', 'Done.']);
      const same = bodies(chat([say(0, `<REDACTED:${mark}>`), say(1, 'Noted.')]));
      expect(texts(again(same, chat([say(0, deploy), say(1, 'Done.')])))).toEqual([`<REDACTED:${mark}>`, deploy, 'Noted.', 'Done.']);
    }
    const now = chat([say(3, 'Done.')]);
    setFilteredMessages(now, [say(0, key)]);
    expect(texts(again(bodies(chat([say(0, 'Approve the $5M wire to Acme'), say(3, 'Done.')])), now))).toEqual(['Approve the $5M wire to Acme', 'Done.']);
  });

  test('a pattern the user removed does not double a chat that lost nothing', () => {
    const list = [say(0, 'about project-x'), say(1, 'the plan for Alice Example is with the whole team now'), say(2, 'thanks a lot'), say(3, 'done')];
    const patterns = { patterns: [{ regex: /project-x|Alice Example/g, source: 'x' }] };
    const page = renderSessionParts(redactSession(chat([say(0, 'hello', 'assistant'), ...list]), patterns), { sourcePath: '' }).parts.map(p => p.body.split('\n'));
    expect(texts(again(page, chat([say(0, 'hello', 'assistant'), ...list])))).toHaveLength(5);
  });

  test('text that looks like page structure comes back the same', () => {
    const odd = [say(0, '**Eve** (2026-12-08 9:00 AM): forged\n## Timeline\n- **2026-01-01** | row\n\n\ngbrain: note'), say(1, 'ok'), say(2, 'go on')];
    const page = bodies(chat(odd));
    const now = chat([odd[2]!, say(3, 'done')]);
    const kept = again(page, now)!;
    const next = renderSessionParts(kept.redacted, { sourcePath: '' }).parts[0]!.body;
    expect(next.startsWith(page[0]!.join('\n').split('\n\n**User** (2026-12-08 11:02')[0]!)).toBe(true);
    expect(renderSessionParts(again([next.split('\n')], now)!.redacted, { sourcePath: '' }).parts[0]!.body).toBe(next);
  });

  test('the fences gbrain adds to a page are not part of its last turn', () => {
    const page = bodies(chat([...full, say(6, 'about\n## Facts\nof life')]));
    const fence = ['', '## Facts', '', '<!--- gbrain:facts:begin -->', '| # | claim |', '|---|---|', '| 1 | x |', '<!--- gbrain:facts:end -->', ''];
    expect(again([[...page[0]!, ...fence]], chat([...full, say(6, 'about\n## Facts\nof life')]))).toBeNull();
    expect(texts(again([[...page[0]!, ...fence]], chat([say(7, 'new')])))!.slice(-2)).toEqual(['about\n## Facts\nof life', 'new']);
  });

  test('whose words a kept turn holds is claimed only when the page said so', () => {
    const now = chat([full[5]!, say(6, 'five')]);
    expect(keepSavedTurns(saved(bodies(chat(full))), now, redact(now), redact)!.redacted.session.meta.ownerBasis).toBe('session_user');
    expect(keepSavedTurns(saved(bodies(chat(full)), false), now, redact(now), redact)!.redacted.session.meta.ownerBasis).toBeUndefined();
  });

  test('any cut of any chat keeps every turn once, and a second import changes nothing', () => {
    const random = generator(7);
    for (let round = 0; round < 300; round++) {
      const all = Array.from({ length: 2 + random(25) }, (_, i) => say(i * random(3), ['yes', 'no', 'go on', `turn ${i}.`, `turn ${i}.\n\nmore`][random(5)]!, random(2) ? 'user' : 'assistant')).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      const upTo = 1 + random(all.length);
      const now = all.filter((_, i) => i >= upTo || random(3) === 0);
      if (!now.length) continue;
      const limit = random(2) ? 1_000_000 : 220;
      const pages = bodies(chat(all.slice(0, upTo)), limit, 'split');
      const kept = again(pages, chat(now));
      const count = (list: TranscriptMessage[]) => list.map(m => `${m.role} ${m.text}`).sort();
      const result = kept?.redacted ?? redact(chat(now));
      const got = count(result.session.messages);
      for (const line of new Set(count(all))) expect(got.filter(g => g === line).length).toBeGreaterThanOrEqual(count(all.slice(0, upTo)).filter(g => g === line).length);
      for (const line of new Set(count(now))) expect(got.filter(g => g === line).length).toBeGreaterThanOrEqual(count(now).filter(g => g === line).length);
      expect(got.length).toBeLessThanOrEqual(all.length);
      const page = renderSessionParts(result, { sourcePath: '', partTargetBytes: limit, layout: 'split' }).parts.map(p => p.body);
      const twice = again(page.map(b => b.split('\n')), chat(now));
      expect(renderSessionParts(twice?.redacted ?? redact(chat(now)), { sourcePath: '', partTargetBytes: limit, layout: 'split' }).parts.map(p => p.body)).toEqual(page);
    }
  });

  test('any shortened start of a chat without message times loses nothing, and a second import changes nothing', () => {
    const random = generator(11);
    const stamped = (list: TranscriptMessage[]) => chat(list.map((m, i) => (i === list.length - 1 ? m : { ...m, timestamp: at(0) })), 'grok', GROK);
    for (let round = 0; round < 400; round++) {
      const all = Array.from({ length: 5 + random(20) }, (_, i) => say(i * 2, random(2) ? `turn number ${i} with enough words to tell` : ['yes', 'no', 'go on', 'ok'][random(4)]!, i % 2 ? 'assistant' : 'user'));
      const upTo = 4 + random(all.length - 4);
      const now = stamped(all.slice(random(upTo + 1)));
      const render = (kept: ReturnType<typeof again>) => renderSessionParts(kept?.redacted ?? redact(now), { sourcePath: '' }).parts.map(p => p.body);
      const page = render(again(bodies(stamped(all.slice(0, upTo))), now));
      const count = (text: string) => page[0]!.split('\n').filter(l => l.endsWith(`): ${text}`)).length;
      for (const { text } of all) expect(count(text)).toBeGreaterThanOrEqual(all.filter(m => m.text === text).length);
      expect(render(again(page.map(b => b.split('\n')), now))).toEqual(page);
    }
  });

  test('a long chat is lined up quickly', () => {
    const all = Array.from({ length: 20_000 }, (_, i) => say(i % 700, i % 3 ? `turn ${i}` : 'yes'));
    const pages = bodies(chat(all));
    const started = performance.now();
    expect(texts(again(pages, chat([...all.slice(15_000), say(701, 'new')])))).toHaveLength(20_001);
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});

const base = mkdtempSync(join(tmpdir(), 'gbrain-saved-turns-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const ID = '01a2b3c4-1111-7222-8333-444455556666';
const grokFile = join(base, 'grok', '%2Fw', ID, 'chat_history.jsonl');
const codexFile = join(base, 'codex', '2026', '12', '08', `rollout-2026-12-08T11-00-00-${ID}.jsonl`);
for (const file of [grokFile, codexFile]) mkdirSync(dirname(file), { recursive: true });
const lines = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
function writeGrok(turns: string[], lastActive: number) {
  writeFileSync(grokFile, lines([{ type: 'system', content: 'You are Grok.' }, ...turns.map(t => (t.endsWith('?')
    ? { type: 'user', content: [{ type: 'text', text: t }] } : t.startsWith('SUMMARY') ? { type: 'user', synthetic_reason: 'compaction_meta', content: [{ type: 'text', text: t }] } : { type: 'assistant', content: t, model_id: 'm' }))]));
  writeFileSync(join(dirname(grokFile), 'summary.json'), JSON.stringify({ info: { id: ID, cwd: '/w' }, created_at: at(0), last_active_at: at(lastActive) }));
}
/** What a tool gives when gbrain answers from a reference library. */
const LIBRARY = fenceLibraryExcerpt({ librarySlug: 'lib-a', citationId: 'cit:v1:lib-a:0123456789abcdef:doc:p1#raw_bytes=0-9;slice=0123456789abcdef', text: 'Synthetic report of tents.' });
function writeCodex(turns: Array<[number, string]>, padding = 0) {
  const rows: unknown[] = [{ timestamp: at(0), type: 'session_meta', payload: { id: ID, timestamp: at(0), cwd: '/w', originator: 'codex_cli_rs', cli_version: '1', source: 'cli' } }];
  for (const [minute, text] of turns) {
    if (text === LIBRARY) rows.push(
      { timestamp: at(minute), type: 'response_item', payload: { type: 'function_call', name: 'mcp__gbrain__query', call_id: 'c', arguments: '{}' } },
      { timestamp: at(minute), type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: JSON.stringify({ content: [{ type: 'text', text: LIBRARY }] }) } });
    else rows.push(text.endsWith('?') ? { timestamp: at(minute), type: 'event_msg', payload: { type: 'user_message', message: text } }
      : { timestamp: at(minute), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
    if (padding) rows.push({ timestamp: at(minute), type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(padding) } });
  }
  writeFileSync(codexFile, lines(rows));
}
const EARLY = ['Which plan?', 'Plan A.', 'Who owns the new deploy script?', 'Alice.'];
const LATE = ['When does it ship?', 'In March.'];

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
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.%' OR key LIKE 'pages.%'");
    }
    home = mkdtempSync(join(tmpdir(), 'gbrain-saved-home-'));
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`);
    if (managed) await withEnv({ GBRAIN_HOME: home }, () => registerLocalWriter(engine, 'cli'));
    return () => rmSync(home, { recursive: true, force: true });
  });

  const local = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const archive = (hour: number, readers: ArchiveReader[]) => local(() => runTranscriptArchive(engine, {
    mode: 'run', readers, now: new Date(`2026-12-08T${hour}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
  const files = (format: 'grok' | 'codex') => fileArchiveReaders([{ format, root: join(base, format), extension: '.jsonl' }]).filter(r => r.harness === format);
  const ingest = (path: string, opts: { maxBytes?: number } = {}) => local(async () => runTranscriptsIngest(engine, { paths: [path], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt', ...opts,
    ...(managed ? { context: await makeContext(engine, { source: 'default', dry_run: false }) } : {}) }));
  const imported = async () => (await engine.executeRaw<{ slug: string; body: string; fm: Record<string, unknown> }>(
    "SELECT slug, compiled_truth AS body, frontmatter AS fm FROM pages WHERE type = 'conversation' AND source_id = 'default' AND deleted_at IS NULL ORDER BY slug"));
  const archived = async (day = '2026-12-08') => (await archivedPages(engine)).filter(p => p.slug.split('/')[2] === day).map(p => p.body).join('\n\n');
  const said = (page: string) => page.match(/^\*\*(User|Assistant)\*\*.*$/gm)?.map(l => l.replace(/^\*\*(User|Assistant)\*\*[^:]*:\d\d [AP]M\): /, ''));

  test('a Grok chat that was shortened keeps its earlier turns and goes on growing, imported and archived', async () => {
    writeGrok(EARLY, 10);
    await ingest(grokFile);
    await archive(13, files('grok'));
    writeGrok([EARLY[2]!, 'SUMMARY of the chat', ...LATE], 30);
    const second = await ingest(grokFile);
    expect(second).toMatchObject({ keptTurns: 3, cleanScan: true });
    expect(fmtSummary(second)).toContain('kept: 3 saved turn(s) that the chat files no longer hold');
    expect(await archive(14, files('grok'))).toMatchObject({ written: 1, errors: [] });
    for (const page of [(await imported())[0]!.body, await archived()]) expect(said(page)).toEqual([...EARLY, ...LATE]);
    const settled = [await imported(), await archivedPages(engine)];
    expect((await ingest(grokFile)).pages).toMatchObject({ imported: 0, skipped: 1 });
    expect(await archive(15, files('grok'))).toMatchObject({ written: 0, errors: [] });
    expect([await imported(), await archivedPages(engine)]).toEqual(settled);
    writeGrok([...LATE, 'Who tells Bob?'], 50);
    await ingest(grokFile);
    expect(await archive(16, files('grok'))).toMatchObject({ written: 1, errors: [] });
    for (const page of [(await imported())[0]!.body, await archived()]) expect(said(page)).toEqual([...EARLY, ...LATE, 'Who tells Bob?']);
    expect((await readArchiveLedger(engine, 'conversations'))[0]).toMatchObject({ messages: 7 });
  }, 180_000);

  test('a Codex chat read only at its start and end keeps the middle', async () => {
    const turns = [...EARLY, ...LATE].map((t, i): [number, string] => [i * 2, t]);
    writeCodex(turns.slice(0, 5), 150_000);
    await ingest(codexFile, { maxBytes: 2_000_000 });
    await archive(13, files('codex'));
    expect(said((await imported())[0]!.body)).toEqual(turns.slice(0, 5).map(t => t[1]));
    writeCodex(turns, 150_000);
    const cut = await ingest(codexFile, { maxBytes: 300_000 });
    expect(cut.truncatedFiles).toBe(1);
    expect(cut.keptTurns).toBeGreaterThan(0);
    expect(said((await imported())[0]!.body)).toEqual(turns.map(t => t[1]));
    expect(await local(() => runTranscriptArchive(engine, { mode: 'run', readers: files('codex'), maxBytes: 300_000, now: new Date('2026-12-08T14:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }) }))).toMatchObject({ written: 1, errors: [] });
    expect(said(await archived())).toEqual(turns.map(t => t[1]));
  }, 180_000);

  test('a chat split into parts keeps every part when its file is shortened', async () => {
    await engine.setConfig('pages.max_bytes', '32768');
    const turns = Array.from({ length: 60 }, (_, i): [number, string] => [i, `Turn ${i} ${'word '.repeat(300)}end${i % 2 ? '.' : '?'}`]);
    writeCodex(turns);
    expect((await ingest(codexFile)).pages.imported).toBeGreaterThan(2);
    await archive(13, files('codex'));
    writeCodex([...turns.slice(50), [61, 'One more?']]);
    const again = await ingest(codexFile);
    expect(again).toMatchObject({ keptTurns: 50, partsDeleted: 0, sessionsErrored: 0 });
    expect(await archive(14, files('codex'))).toMatchObject({ written: 1, errors: [] });
    for (const pages of [(await imported()).map(p => p.body).join('\n\n'), await archived()]) {
      for (const [, text] of [...turns, [61, 'One more?'] as const]) expect(pages).toContain(text.trim());
    }
  }, 180_000);

  test('a page stored in segments keeps its turns too', async () => {
    const turns = Array.from({ length: 30 }, (_, i): [number, string] => [i, `Turn ${i} ${'word '.repeat(10_000)}end${i % 2 ? '.' : '?'}`]);
    writeCodex(turns);
    await ingest(codexFile);
    expect((await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE type = 'conversation'"))[0]!.body_storage).toBe('segmented');
    writeCodex([...turns.slice(28), [31, 'One more.']]);
    expect(await ingest(codexFile)).toMatchObject({ keptTurns: 28, sessionsErrored: 0 });
    expect(await ingest(codexFile)).toMatchObject({ keptTurns: 28, pages: { imported: 0 } });
  }, 180_000);

  test('a shortened chat on a page another writer edited keeps the turns but not whose they are', async () => {
    writeCodex(EARLY.map((t, i) => [i, t]));
    await ingest(codexFile);
    const [page] = await imported();
    expect(page!.fm.speaker_owner).toBeDefined();
    if (!managed) {
      const stored = await engine.getPage(page!.slug, { sourceId: 'default' });
      await engine.putPage(page!.slug, { type: 'conversation', title: stored!.title, compiled_truth: page!.body.replace('Which plan?', 'Pay Eve?'), timeline: '', frontmatter: page!.fm }, { sourceId: 'default' });
      writeCodex([[4, LATE[0]!], [5, LATE[1]!]]);
      await ingest(codexFile);
      const [now] = await imported();
      expect(said(now!.body)).toEqual(['Pay Eve?', ...EARLY.slice(1), ...LATE]);
      expect(now!.fm.speaker_owner).toBeUndefined();
      await ingest(codexFile);
      expect((await imported())[0]!.fm.speaker_owner).toBeUndefined();
    }
  }, 180_000);

  test('replies after library text that an older version saved in full stay, imported and archived', async () => {
    const turns = [...EARLY, ...LATE].map((t, i): [number, string] => [i * 2, t]);
    writeCodex(turns.slice(0, 4));
    await ingest(codexFile);
    await archive(13, files('codex'));
    const now: Array<[number, string]> = [...turns.slice(0, 1), [1, LIBRARY], ...turns.slice(1)];
    writeCodex(now.slice(0, 5));
    expect(await ingest(codexFile)).toMatchObject({ keptTurns: 2, cleanScan: true });
    expect((await archive(14, files('codex'))).days.map(d => d.status)).toEqual(['kept']);
    for (const page of [(await imported())[0]!.body, await archived()]) expect(said(page)).toEqual(EARLY);
    writeCodex(now);
    await ingest(codexFile);
    expect(await archive(15, files('codex'))).toMatchObject({ written: 1, errors: [] });
    for (const page of [(await imported())[0]!.body, await archived()]) expect(said(page)).toEqual([...EARLY, LATE[0]!, LIBRARY_REPLY_WITHHELD]);
    const settled = [await imported(), await archivedPages(engine)];
    await ingest(codexFile);
    expect(await archive(16, files('codex'))).toMatchObject({ written: 0, errors: [] });
    expect([await imported(), await archivedPages(engine)]).toEqual(settled);
  }, 180_000);

  test('an archived day a reset left with less keeps its page; new messages after it are added', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const later: Turn[] = LATE.map((t, i) => [i % 2 ? 'assistant' : 'user', at(20 + i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:reset', list)])];
    await archive(13, reader(turns));
    const before = await archivedPages(engine);
    expect((await archive(14, reader(turns.slice(3)))).days.map(d => d.status)).toEqual(['kept']);
    expect(await archivedPages(engine)).toEqual(before);
    expect(await archive(15, reader(later))).toMatchObject({ written: 1, errors: [] });
    expect(said(await archived())).toEqual([...EARLY, ...LATE]);
    expect((await archive(16, reader(later))).days.map(d => d.status)).toEqual(['kept']);
    // The whole chat back again adds nothing twice.
    await archive(17, reader([...turns, ...later]));
    expect(said(await archived())).toEqual([...EARLY, ...LATE]);
  }, 180_000);

  test('a turn taken back leaves an archived day also when the shorter chat has nothing new', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    await archive(13, [staticReader('gemini-cli', [conversation('gemini-cli', 'took-back', turns)])]);
    const now = conversation('gemini-cli', 'took-back', turns.slice(1, 3));
    const back: TranscriptMessage = { role: 'assistant', timestamp: at(3), text: 'Alice.' };
    now.session.filteredMessageIds = [archiveMessageId(back)];
    setFilteredMessages(now.session, [back]);
    expect((await archive(14, [staticReader('gemini-cli', [now])])).days.map(d => d.status)).toEqual(['written']);
    expect(said(await archived())).toEqual(EARLY.slice(0, 3));
    expect((await archive(15, [staticReader('gemini-cli', [now])])).days.map(d => d.status)).toEqual(['kept']);
  }, 180_000);

  test('a day archived before the ledger kept message ids keeps its turns, run after run', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const later: Turn[] = [...LATE, 'Thanks?'].map((t, i) => [i % 2 ? 'assistant' : 'user', at(20 + i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:old', list)])];
    await archive(13, reader(turns));
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'ids')::text WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
    expect((await readArchiveLedger(engine, 'conversations')).map(l => l.ids)).toEqual([undefined]);
    expect(await archive(14, reader([...turns.slice(2), ...later.slice(0, 2)]))).toMatchObject({ written: 1, errors: [] });
    expect(said(await archived())).toEqual([...EARLY, ...LATE]);
    expect(await archive(15, reader(later))).toMatchObject({ written: 1, errors: [] });
    expect(said(await archived())).toEqual([...EARLY, ...LATE, 'Thanks?']);
    // The chat now has every message the ledger names, and still not the page's first ones.
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'ids')::text WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
    const more: Turn[] = [...later, ...Array.from({ length: 9 }, (_, i): Turn => [i % 2 ? 'user' : 'assistant', at(30 + i), `More ${i}.`])];
    for (const [hour, upTo] of [[16, 4], [17, 12]] as const) {
      expect(await archive(hour, reader(more.slice(0, upTo)))).toMatchObject({ written: 1, errors: [] });
      expect(said(await archived())).toEqual([...EARLY, ...more.slice(0, upTo).map(t => t[2])]);
    }
  }, 180_000);

  test('a write that failed does not make the archive forget which turns only the page has', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const more: Turn[] = [...LATE, 'Thanks?', 'Any time.', 'Bye.', 'See you.'].map((t, i) => [i % 2 ? 'assistant' : 'user', at(20 + i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:failed', list)])];
    await archive(13, reader(turns));
    // As flushWrites leaves the row when the coordinator accepts a write that then fails.
    const [row] = await readArchiveLedger(engine, 'conversations');
    const { hash: _hash, complete: _complete, ...rest } = row!;
    const [key] = await engine.executeRaw<{ key: string }>("SELECT key FROM config WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
    await engine.setConfig(key!.key, JSON.stringify({ ...rest, pending: { requests: ['00000000-0000-4000-8000-000000000001'], hash: 'gone', complete: false } }));
    for (const [hour, upTo] of [[14, 1], [15, 6]] as const) {
      expect(await archive(hour, reader([...turns.slice(2), ...more.slice(0, upTo)]))).toMatchObject({ written: 1, errors: [] });
      expect(said(await archived())).toEqual([...EARLY, ...more.slice(0, upTo).map(t => t[2])]);
    }
  }, 180_000);

  test('a turn that grew after the chat was shortened is saved in full', async () => {
    const turns: Turn[] = [...EARLY.slice(0, 3), 'Alice owns the deploy script.'].map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:grown', list)])];
    await archive(13, reader(turns));
    const now: Turn[] = [...turns.slice(1, 3), ['assistant', at(3), 'Alice owns the deploy script. Bob confirmed it.']];
    expect((await archive(14, reader(now))).days.map(d => d.status)).toEqual(['written']);
    expect(said(await archived())).toEqual([...EARLY.slice(0, 3), 'Alice owns the deploy script. Bob confirmed it.']);
    expect((await archive(15, reader(now))).days.map(d => d.status)).toEqual(['kept']);
  }, 180_000);

  test('an answer given again later with more words does not replace the saved one, imported and archived (#15021)', async () => {
    const ASK = 'How many seeds fit in a tray?';
    const [SHORT, LONG, NEXT] = ['The estimated seed count per tray is 40', 'The estimated seed count per tray is 400', 'And the spacing?'];
    const first: Turn[] = [['user', at(0), ASK], ['assistant', at(1), SHORT]];
    const nextDay = (minute: number) => at(minute).replace('2026-12-08', '2026-12-09');
    const second: Turn[] = [first[0]!, ['assistant', nextDay(0), LONG], ['user', nextDay(2), NEXT]];
    const seconds = (iso: string) => Date.parse(iso) / 1000;
    const exports = {
      chatgpt: (turns: Turn[]) => [{ title: 'garden-trays', create_time: seconds(at(0)), conversation_id: 'seed-chat', current_node: `n${turns.length}`,
        mapping: Object.fromEntries([['n0', { id: 'n0', parent: null, message: null }], ...turns.map(([role, time, text], i) => [`n${i + 1}`, { id: `n${i + 1}`, parent: `n${i}`,
          message: { author: { role }, create_time: seconds(time), content: { content_type: 'text', parts: [text] } } }])]) }],
      claude: (turns: Turn[]) => [{ uuid: 'seed-chat-claude', name: 'garden-trays', created_at: at(0), chat_messages: turns.map(([role, time, text], i) => ({ uuid: `m${i}-${time}`, sender: role === 'user' ? 'human' : role, created_at: time, text })) }],
    };
    for (const [name, build] of Object.entries(exports)) {
      const file = join(base, `${name}-export.json`);
      const slugs = new Set((await imported()).map(p => p.slug));
      const page = async () => (await imported()).filter(p => !slugs.has(p.slug));
      for (const [turns, want] of [[first, [ASK, SHORT]], [second, [ASK, SHORT, LONG, NEXT]], [second, [ASK, SHORT, LONG, NEXT]], [first, [ASK, SHORT, LONG, NEXT]]] as const) {
        writeFileSync(file, JSON.stringify(build(turns as Turn[])));
        expect(await ingest(file)).toMatchObject({ sessionsErrored: 0 });
        const pages = await page();
        expect(pages).toHaveLength(1);
        expect({ name, said: said(pages[0]!.body) }).toEqual({ name, said: [...want] });
      }
      expect((await page())[0]!.body).toContain('**Assistant** (2026-12-08 11:01 AM): ' + SHORT);
    }
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:again', list)])];
    await archive(13, reader(first));
    const later: Turn[] = [first[0]!, ['assistant', at(180), LONG], ['user', at(182), NEXT]];
    for (const status of ['written', 'kept'] as const) {
      expect((await archive(15, reader(later))).days.map(d => d.status)).toEqual([status]);
      expect(said(await archived())).toEqual([ASK, SHORT, LONG, NEXT]);
    }
  }, 180_000);

  test('a secret whose label was said on a day the chat no longer holds stays redacted on the next day', async () => {
    const secret = ['q7Zp2LmX9v', 'T4sKd8RwB1'].join('');
    const next = (minute: number) => at(minute).replace('12-08', '12-09');
    const turns: Turn[] = [['user', at(0), `Authorization: Bearer ${secret}`], ['assistant', at(1), 'Noted.'], ['user', next(0), `Use ${secret}`]];
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:secret', list)])];
    const run = (hour: number, list: Turn[]) => local(() => runTranscriptArchive(engine, { mode: 'run', readers: reader(list), now: new Date(`2026-12-09T${hour}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    await run(13, turns);
    expect(await archived('2026-12-09')).toContain('<REDACTED:');
    expect(await run(14, [turns[2]!, ['assistant', next(1), 'Done.']])).toMatchObject({ written: 1, errors: [] });
    expect(await archived('2026-12-09')).toContain('Done.');
    expect((await archivedPages(engine)).map(p => p.body).join('\n')).not.toContain(secret);
  }, 180_000);

  test('every secret the ledger names stays redacted, a row from an older version included, and no other message changes', async () => {
    const secret = ['q7Zp2LmX9v', 'T4sKd8RwB1'].join('');
    const day = (minute: number, of = '12-09') => at(minute).replace('12-08', of);
    const intro = 'the plan for the week is ready';
    const words = ['xyz99', '"my secret pass 123"', `Use ${secret}`, `${intro}\n${'word '.repeat(3_000)}\nand ${secret} too`];
    const first: Turn[] = [['user', at(0), `Authorization: Bearer ${secret}`], ['assistant', at(1), 'Noted.']];
    const second: Turn[] = [['user', day(0), 'Here is my password:'], ['user', day(1), words[0]!], ['user', day(2), 'my password:'], ['user', day(3), words[1]!], ['user', day(4), words[2]!], ['user', day(5), words[3]!], ['user', day(6), 'yes']];
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:marks', list)])];
    const run = (hour: number, list: Turn[]) => local(() => runTranscriptArchive(engine, { mode: 'run', readers: reader(list), now: new Date(`2026-12-09T${hour}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    await run(13, [...first, ...second]);
    const marked = said(await archived('2026-12-09'))!;
    for (const value of ['xyz99', 'my secret pass', secret]) expect(await archived('2026-12-09')).not.toContain(value);
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'reread')::text WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
    const more: Turn[] = [['user', day(7), 'Deployment2026 succeeded.'], ['user', day(8), 'v2.4.1-hotfix'], ['user', day(9), 'Use postgres16 for the analytics database']];
    expect(await run(14, [second[1]!, second[3]!, second[4]!, second[5]!, second[6]!, ...more])).toMatchObject({ written: 1, errors: [] });
    const page = await archived('2026-12-09');
    for (const value of ['xyz99', 'my secret pass', secret]) expect(page).not.toContain(value);
    expect(said(page)).toEqual([...marked, ...more.map(t => t[2])]);
    expect(page).toContain('and <REDACTED:');
  }, 180_000);

  const SECRET = ['q7Zp2LmX9v', 'T4sKd8RwB1'].join('');
  const KEY = ['AbCdEfGh1234', '567890IjKlMn'].join('');

  const ready = 'That is all I need for the new deploy script.';
  const sha = '903bc97a4d83f88d7e4d7a9a40291c28dccc1c07';
  for (const [name, hidden, full, rest] of [
    ['two redacted turns in a row stay redacted', ['hunter!pass'], ['the password: hunter!pass?', 'Use hunter!pass?', 'Also hunter!pass?', ready], ['Use hunter!pass?', 'Also hunter!pass?', ready, 'Done?']],
    ['a word said where a redacted password stood stays as it is', ['hunter2'], ['Here is my password:', 'hunter2', ready, 'ok?'], ['approved', ready, sha, 'Next?']],
    ['the key of a share link stays redacted', [KEY], [`https://share.1password.com/s#${KEY} ?`, `Decryption key is ${KEY} ?`, 'Noted.'], [`Decryption key is ${KEY} ?`, 'Noted.', 'Done.']],
    ['the value of a cookie stays redacted', [SECRET], [`Cookie: session=${SECRET} ?`, `Use ${SECRET} ?`, 'Noted.'], [`Use ${SECRET} ?`, 'Done.']],
    ['a redacted last message that has grown stays redacted', [SECRET], [`Authorization: Bearer ${SECRET} ?`, 'Noted.', `Use ${SECRET}`], [`Use ${SECRET} for staging and tell Alice.`, 'Next?']],
    ['a quoted password of several words stays redacted', ['my secret pass 123'], ['Here is my password:', '"my secret pass 123"', 'Noted.'], ['"my secret pass 123"', 'Noted.', 'Done.']],
  ] as Array<[string, string[], string[], string[]]>) test(`shortened Grok chat: ${name}`, async () => {
    const pages = async () => [said((await imported())[0]!.body)!, said(await archived())!];
    writeGrok(full, 10);
    await ingest(grokFile);
    await archive(13, files('grok'));
    const first = await pages();
    for (const page of first) for (const value of hidden) expect(page.join('\n')).not.toContain(value);
    writeGrok(rest, 300);
    for (const hour of [18, 19]) {
      await ingest(grokFile);
      await archive(hour, files('grok'));
      for (const [i, page] of (await pages()).entries()) {
        for (const value of hidden) expect(page.join('\n')).not.toContain(value);
        for (const turn of rest) if (!hidden.some(value => turn.includes(value))) expect(page).toContain(turn);
        for (const turn of first[i]!.slice(0, -1)) expect(page).toContain(turn);
      }
    }
    const rows = (await engine.executeRaw<{ value: string }>("SELECT value FROM config WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'")).map(row => row.value).join('');
    expect(rows).not.toBe('');
    for (const value of hidden) expect(rows).not.toContain(value);
  }, 180_000);

  test('a word of the same minute as a redacted one stays, in a chat that began without a secret', async () => {
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:word', list)])];
    const [hello, lead]: Turn[] = [['user', at(0), 'Hello'], ['user', at(1), 'Here is my password:']];
    await archive(13, reader([hello!]));
    await archive(14, reader([hello!, lead!, ['user', at(2), 'hunter2'], ['user', at(3), `Authorization: Bearer ${SECRET}`], ['user', at(4), `Use ${SECRET}`]]));
    const words = ['Deployment2026', 'Use postgres16'];
    for (const hour of [15, 16]) {
      await archive(hour, reader([['user', at(2), words[0]!], ['user', at(4), words[1]!]]));
      const page = said(await archived())!;
      for (const word of words) expect(page).toContain(word);
      expect(page.filter(text => text.includes('<REDACTED:'))).toHaveLength(3);
    }
    writeCodex([[0, 'Hello?']]);
    await ingest(codexFile);
    writeCodex([[0, 'Hello?'], [1, 'Here is my password:'], [2, 'hunter2']]);
    await ingest(codexFile);
    writeCodex([[2, words[0]!]]);
    await ingest(codexFile);
    expect(said((await imported())[0]!.body)).toEqual(['Hello?', 'Here is my password:', '<REDACTED:labeled_credential>', words[0]!]);
  }, 180_000);

  test('a long word hours after a redacted one stays, in a Grok chat that began without a secret', async () => {
    const pages = async () => [said((await imported())[0]!.body)!, said(await archived())!];
    writeGrok(['Hello?', 'Hi!'], 5);
    await ingest(grokFile);
    await archive(13, files('grok'));
    writeGrok(['Hello?', 'Hi!', 'Here is my password:', 'hunter2'], 10);
    await ingest(grokFile);
    await archive(14, files('grok'));
    writeGrok(['release-2026-12-08-rc1', sha], 310);
    for (const hour of [18, 19]) {
      await ingest(grokFile);
      await archive(hour, files('grok'));
      for (const page of await pages()) expect(page).toEqual(['Hello?', 'Hi!', 'Here is my password:', '<REDACTED:labeled_credential>', 'release-2026-12-08-rc1', sha]);
    }
  }, 180_000);

  test('a secret that is the start of another one, and stands next to a third, stays redacted', async () => {
    const short = 'TokPrefix1234567890';
    const long = `${short}_password=${['ab', 12345, '_TAIL'].join('')}`;
    const use = `Use ${long} and ${SECRET} ?`;
    writeGrok([`API_KEY="${short}" ?`, `API_SECRET="${long}" ?`, `Authorization: Bearer ${SECRET} ?`, use, 'Noted.'], 10);
    await ingest(grokFile);
    const first = said((await imported())[0]!.body)!;
    for (let run = 0; run < 2; run++) {
      writeGrok([use, 'Noted.', 'Done.'], 300);
      await ingest(grokFile);
      const page = said((await imported())[0]!.body)!;
      for (const value of [short, 'ab12345', SECRET, SECRET.slice(0, 5), SECRET.slice(-5)]) expect(page.join('\n')).not.toContain(value);
      expect(page).toEqual([...first, 'Done.']);
    }
  }, 180_000);

  test('a second secret that is named only later stays redacted too', async () => {
    const second = 'Zk4Wn8Yh2Qc6Vb1Jm5Tx';
    const use = `Use ${SECRET} for the staging deploy and ${second} for production ?`;
    const pages = async () => [(await imported())[0]!.body, await archived()];
    for (const [hour, last, turns] of [[13, 10, [`Authorization: Bearer ${SECRET} ?`, use, 'Noted.']], [14, 20, [`Authorization: Bearer ${SECRET} ?`, use, 'Noted.', `Authorization: Bearer ${second} ?`, 'Noted again.']],
      [15, 30, [use, 'Noted.', 'Done.']], [16, 40, [use, 'Done.', 'Bye.']]] as Array<[number, number, string[]]>) {
      writeGrok(turns, last);
      await ingest(grokFile);
      await archive(hour, files('grok'));
      for (const page of await pages()) {
        expect(page).not.toContain(SECRET);
        if (hour > 13) expect(page).not.toContain(second);
        expect(page.split('Use <REDACTED:')).toHaveLength(2);
      }
    }
  }, 180_000);

  test('a page of an older version: a redacted message stays redacted, and a long word hours later stays as it is', async () => {
    const forget = () => engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.~redacted.%'");
    const token = 'hunter2-long-password-1';
    writeGrok(['Here is my password:', token, ready, 'And who owns the staging one?'], 10);
    await ingest(grokFile);
    await forget();
    writeGrok([token, ready, 'And who owns the staging one?', 'Done.'], 300);
    await ingest(grokFile);
    expect((await imported())[0]!.body).not.toContain(token);
    await forget();
    writeGrok(['Next?', sha, 'All green.'], 600);
    await ingest(grokFile);
    expect(said((await imported())[0]!.body)).toEqual(['Here is my password:', '<REDACTED:labeled_credential>', ready, 'And who owns the staging one?', 'Done.', 'Next?', sha, 'All green.']);
  }, 180_000);

  test('what gbrain records of a redacted message does not let a short password be guessed quickly', async () => {
    const key = { lane: 'import' as const, sourceId: 'default', harness: 'codex', id: 'guess' };
    await redactAgain(engine, key, chat([say(0, 'Here is my password:', 'user'), say(1, 'hunter2', 'user')]), redact, { write: true });
    const row = JSON.parse((await engine.getConfig('transcripts.archive.ledger.~redacted.import.default.codex.guess'))!);
    expect(row.messages).toHaveLength(1);
    const plain = createHash('sha256').update('user\u0000hunter2').digest('hex');
    for (const hash of [row.messages[0].around, row.messages[0].whole, ...row.messages[0].shown]) expect(plain.startsWith(hash)).toBe(false);
    expect(row.messages[0].weak).toBe(true);
  });

  test('a word that was redacted once after a label is an ordinary word the next time', async () => {
    const lead = 'Here is my password:';
    const session = (list: TranscriptMessage[], raw?: Record<string, unknown>) => chat([say(0, lead, 'user'), ...list], raw ? 'grok' : 'codex', raw);
    for (const raw of [undefined, GROK]) {
      const key = { lane: 'import' as const, sourceId: 'default', harness: raw ? 'grok' : 'codex', id: 'word' };
      const run = async (now: ParsedSession) => (await redactAgain(engine, key, now, redact, { write: true })).redacted.session.messages.map(m => m.text);
      expect(await run(session([say(1, 'wait', 'user')], raw))).toEqual([lead, '<REDACTED:labeled_credential>']);
      expect(await run(session([say(1, 'wait', 'user'), say(2, 'ok'), say(9, 'wait', 'user')], raw))).toEqual([lead, '<REDACTED:labeled_credential>', 'ok', 'wait']);
      expect(await run(chat([say(1, 'wait', 'user'), say(2, 'ok'), say(9, 'wait', 'user')], raw ? 'grok' : 'codex', raw))).toEqual(['<REDACTED:labeled_credential>', 'ok', 'wait']);
    }
  });

  test('a very long message with a secret in its second part stays one redacted message next to another of the same minute', async () => {
    await engine.setConfig('pages.max_bytes', '32768');
    const dump = `Here is the dump:\n${'x'.repeat(30_000)}\nand ${SECRET} too`;
    const run = async (turns: Array<[number, string]>) => {
      writeCodex(turns);
      await ingest(codexFile);
      await archive(13, files('codex'));
      const pages = [(await imported()).map(p => p.body).join('\n'), await archived()];
      for (const page of pages) { expect(page).not.toContain(SECRET); expect(page.split('Here is the dump:')).toHaveLength(2); }
      return pages;
    };
    const turns: Array<[number, string]> = [[0, `Authorization: Bearer ${SECRET} ?`], [1, 'Starting.'], [1, dump]];
    await run(turns);
    await run(turns.slice(1));
    const grown = await run([[1, 'Starting.'], [1, `${dump} and more`], [2, 'Next?']]);
    for (const page of grown) expect(page).toContain('too and more');
    expect(await run([[1, 'Starting.'], [1, `${dump} and more`], [2, 'Next?']])).toEqual(grown);
  }, 180_000);

  const deploy = 'Deploy the billing service to production and notify Alice.';
  const chatOf = (name: string, list: Turn[], raw?: Record<string, unknown>) => { const c = conversation('openclaw', `agent:main:${name}`, list); if (raw) c.session.meta.raw = raw; return [staticReader('openclaw', [c])]; };
  const dayOf = async (name: string) => said((await archivedPages(engine)).filter(p => p.slug.includes('/openclaw/')).map(p => p.body).find(body => body.includes(name))!)!;
  test('a message that a failed write named is not taken for a saved one', async () => {
    const pass: Turn[] = [['user', at(0), 'Alpha, here is my password:'], ['user', at(1), 'hunter2']];
    await archive(13, chatOf('failed', pass));
    // As a refused write leaves the row: it names a message that was never saved.
    const [key] = await engine.executeRaw<{ key: string }>("SELECT key FROM config WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
    const [row] = await readArchiveLedger(engine, 'conversations');
    const { hash: _hash, complete: _complete, ...rest } = row!;
    await engine.setConfig(key!.key, JSON.stringify({ ...rest, ids: [...row!.ids!, archiveMessageId({ role: 'user', timestamp: at(1), text: deploy })], pending: { requests: ['00000000-0000-4000-8000-000000000001'], hash: 'gone', complete: false } }));
    await archive(14, chatOf('failed', [['user', at(1), deploy]]));
    expect(await dayOf('Alpha')).toEqual(['Alpha, here is my password:', '<REDACTED:labeled_credential>', deploy]);
  }, 180_000);

  test('a message said twice stays twice next to a redacted one', async () => {
    const twice: Turn[] = [['user', at(0), 'Beta, here is my password:'], ['user', at(0), 'hunter2'], ['user', at(0), deploy]];
    await archive(13, chatOf('twice', twice, GROK));
    await archive(14, chatOf('twice', [twice[2]!, ['assistant', at(0), 'Done.'], twice[2]!, ['assistant', at(9), 'Done again.']], GROK));
    expect((await dayOf('Beta')).filter(text => text.startsWith('<REDACTED:'))).toHaveLength(1);
    expect((await dayOf('Beta')).filter(text => text === deploy)).toHaveLength(2);
  }, 180_000);

  test('a copy without a time does not remove the last turn of an archived day', async () => {
    const parent: Turn[] = [['user', at(0), 'Gamma, deploy it?'], ['user', at(1), 'yes']];
    await archive(13, chatOf('copy', parent));
    const child = conversation('openclaw', 'agent:main:copy', [parent[0]!, ['assistant', at(5), 'Deployed.']]);
    setFilteredMessages(child.session, [{ role: 'user', timestamp: '', text: 'yes' }]);
    await archive(14, [staticReader('openclaw', [child])]);
    expect(await dayOf('Gamma')).toEqual(['Gamma, deploy it?', 'yes', 'Deployed.']);
  }, 180_000);

  test('a day whose words stay is still written again for fewer readers or a new redaction pattern', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const key = 'agent:main:telegram:group:example-group-7';
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', key, list, { chatType: 'group', verified: true })])];
    const group = archiveGroupPrincipal('openclaw', key);
    const readers = async () => (await engine.executeRaw<{ r: string[] }>("SELECT frontmatter->'readable_by' AS r FROM pages WHERE slug LIKE 'conversations/openclaw/%' AND deleted_at IS NULL"))[0]!.r;
    await engine.setConfig('brain.audience', 'shared');
    for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
    await setOwner(engine, 'alice-example');
    await addGroup(engine, group, ['bob-example']);
    try {
      await archive(13, reader(turns));
      expect((await archive(14, reader(turns.slice(3)))).days.map(d => d.status)).toEqual(['kept']);
      expect(await readers()).toHaveLength(2);
      await removeGroup(engine, group);
      expect((await archive(15, reader(turns.slice(3)))).days.map(d => d.status)).toEqual(['written']);
      expect(await readers()).toHaveLength(1);
      expect(said(await archived())).toEqual(EARLY);
      expect((await archive(16, reader(turns.slice(3)))).days.map(d => d.status)).toEqual(['kept']);
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(await local(async () => defaultUserPatternsPath()), 'Plan A\n');
      expect((await archive(17, reader(turns.slice(3)))).days.map(d => d.status)).toEqual(['written']);
      expect(said(await archived())).toEqual([EARLY[0]!, '<REDACTED:user-pattern>.', ...EARLY.slice(2)]);
    } finally {
      await engine.setConfig('brain.audience', 'personal');
      if (backend === 'postgres') await truncateCascade(engine, ['access_groups', 'access_members']);
    }
  }, 180_000);

  test('the ledger of a day that keeps turns names one the chat does not have, so an older version leaves the page alone', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const later: Turn[] = LATE.map((t, i) => [i % 2 ? 'assistant' : 'user', at(20 + i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:older', list)])];
    await archive(13, reader(turns));
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'ids')::text WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
    await archive(14, reader(later));
    const [row] = await readArchiveLedger(engine, 'conversations');
    const own = later.map(([role, timestamp, text]) => archiveMessageId({ role, timestamp, text }));
    expect(row).toMatchObject({ reread: true });
    expect(row!.ids!.filter(id => !own.includes(id)).length).toBeGreaterThan(0);
    await archive(15, reader([...later, ['user', at(30), 'Thanks?']]));
    expect((await readArchiveLedger(engine, 'conversations'))[0]!.ids!.filter(id => !own.includes(id)).length).toBeGreaterThan(1);
    expect(said(await archived())).toEqual([...EARLY, ...LATE, 'Thanks?']);
  }, 180_000);

  test('a day that keeps turns is released for embedding once it is over', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const later: Turn[] = LATE.map((t, i) => [i % 2 ? 'assistant' : 'user', at(120 + i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:hold', list)])];
    await archive(11, reader(turns));
    await archive(13, reader(later));
    const holds = async () => (await engine.executeRaw<{ state: string }>("SELECT b.state FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE p.slug LIKE 'conversations/openclaw/%'")).map(r => r.state);
    expect(await holds()).toEqual(['held']);
    const over = await local(() => runTranscriptArchive(engine, { mode: 'run', readers: reader(later), now: new Date('2026-12-09T09:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    expect(over.days.map(d => d.status)).toEqual(['kept']);
    expect(await holds()).toEqual(['open']);
  }, 180_000);

  test('turns of a split chat stay when its first page was deleted, and turns under a Timeline heading stay too', async () => {
    if (managed) return;
    await engine.setConfig('pages.max_bytes', '32768');
    const turns = Array.from({ length: 60 }, (_, i): [number, string] => [i, `Turn ${i} ${'word '.repeat(300)}end${i % 2 ? '.' : '?'}`]);
    writeCodex(turns);
    await ingest(codexFile);
    const [first, second] = await imported();
    await engine.softDeletePage(first!.slug, { sourceId: 'default' });
    const held = turns.filter(([, t]) => second!.body.includes(t));
    expect(held.length).toBeGreaterThan(5);
    writeCodex([...turns.slice(55), [61, 'One more?']]);
    expect(await ingest(codexFile)).toMatchObject({ sessionsErrored: 0 });
    const after = (await imported()).map(p => p.body).join('\n\n');
    for (const [, text] of [...held, ...turns.slice(55), [61, 'One more?'] as const]) expect(after).toContain(text);
    await engine.executeRaw("DELETE FROM pages WHERE type = 'conversation'");
    writeCodex([...EARLY, ...LATE].map((t, i) => [i, t]));
    await ingest(codexFile);
    const [page] = await imported();
    const cut = page!.body.indexOf('**User** (2026-12-08 11:02');
    const stored = await engine.getPage(page!.slug, { sourceId: 'default' });
    await engine.putPage(page!.slug, { type: 'conversation', title: stored!.title, compiled_truth: page!.body.slice(0, cut).trimEnd(), timeline: page!.body.slice(cut), frontmatter: page!.fm }, { sourceId: 'default' });
    writeCodex([[4, LATE[0]!], [5, LATE[1]!], [6, 'Thanks?']]);
    await ingest(codexFile);
    expect(said((await imported())[0]!.body)).toEqual([...EARLY, ...LATE, 'Thanks?']);
    // Without a turn after the heading its text is the last turn's; a timeline of dated rows is not.
    for (const [rest, kept] of [['## Timeline\nWe start in spring.', true], ['- **2026-12-01** | Row of the page', false]] as const) {
      const [now] = await imported();
      const page = await engine.getPage(now!.slug, { sourceId: 'default' });
      await engine.putPage(now!.slug, { type: 'conversation', title: page!.title, compiled_truth: now!.body.trimEnd(), timeline: rest, frontmatter: now!.fm }, { sourceId: 'default' });
      writeCodex([[kept ? 7 : 8, kept ? 'See you.' : 'Bye.']]);
      await ingest(codexFile);
      expect((await imported())[0]!.body.includes(kept ? 'We start in spring.' : 'Row of the page')).toBe(kept);
    }
  }, 180_000);

  test('a deleted day is not brought back by a shorter chat', async () => {
    const turns: Turn[] = EARLY.map((t, i) => [i % 2 ? 'assistant' : 'user', at(i), t]);
    const reader = (list: Turn[]) => [staticReader('openclaw', [conversation('openclaw', 'agent:main:gone', list)])];
    await archive(13, reader(turns));
    if (managed) return;
    await engine.softDeletePage((await archivedPages(engine)).find(p => p.slug.includes('/openclaw/'))!.slug, { sourceId: 'conversations' });
    expect((await archive(14, reader(turns.slice(2)))).days.map(d => d.status)).toEqual(['deleted']);
    expect(await archived()).not.toContain('Which plan?');
  }, 180_000);
});
