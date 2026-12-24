/**
 * #12639: Grok's chat_history.jsonl records no time per message, so each message takes a session time that moves as
 * the session grows and is shared by repeated replies. The conversation archive told messages apart by role, time and
 * text: the first archived day of a session was then "kept" as if the log had been reset, and a reply given twice was
 * archived once. A Grok message is now told apart by its place in the session, and keeps the day and time it was first
 * archived with; messages written since get the session's latest time. A log that lost messages still keeps its page.
 * PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import * as importFile from '../src/core/import-file.ts';
import { fenceLibraryExcerpt } from '../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD } from '../src/core/libraries/session-mark.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
import { ARCHIVE_TIMEZONE_KEY, type ArchiveRunResult, readArchiveLedger, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { ARCHIVE_BACKFILL_STATE_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, openTranscriptEngine } from './helpers/transcript-archive.ts';

const SESSION = '00000000-0000-4000-8000-000000000001';
const line = (o: unknown) => JSON.stringify(o) + '\n';
const user = (text: string) => line({ type: 'user', content: [{ type: 'text', text }] });
const assistant = (text: string) => line({ type: 'assistant', content: text });
const SYSTEM = line({ type: 'system', content: 'system prompt' });

for (const backend of testBackends()) describe(`[${backend}] conversation archive of a growing Grok session`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let sessions: string;
  let dir: string;
  let log: string;

  beforeAll(async () => { ({ engine, close, reset } = await openTranscriptEngine(backend)); }, 180_000);
  afterAll(async () => { await close?.(); }, 120_000);
  beforeEach(async () => {
    await reset();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const home = mkdtempSync(join(tmpdir(), 'gbrain-grok-archive-'));
    sessions = join(home, 'sessions');
    dir = join(sessions, encodeURIComponent('/home/alice-example/project'), SESSION);
    mkdirSync(dir, { recursive: true });
    log = join(dir, 'chat_history.jsonl');
    return () => rmSync(home, { recursive: true, force: true });
  });

  const touch = (iso: string) => utimesSync(log, new Date(iso), new Date(iso));
  const summary = (createdAt: string, lastActiveAt: string) => {
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ info: { id: SESSION, cwd: '/home/alice-example/project' }, created_at: createdAt, last_active_at: lastActiveAt }));
    touch(lastActiveAt);
  };
  const run = (now: string) => runTranscriptArchive(engine, {
    mode: 'run', now: new Date(now), readers: fileArchiveReaders([{ format: 'grok', root: sessions, extension: '.jsonl' }]).filter(r => r.harness === 'grok'),
  });
  const backfill = (from: string, to: string, now: string, dryRun = false) => runTranscriptArchive(engine, {
    mode: 'backfill', from, to, dryRun, now: new Date(now), readers: fileArchiveReaders([{ format: 'grok', root: sessions, extension: '.jsonl' }]).filter(r => r.harness === 'grok'),
  });
  const statuses = async (now: string) => {
    const result = await run(now);
    expect(result.errors).toEqual([]);
    return result.days.map(d => [d.day, d.status, d.messages]).sort();
  };
  const page = async (day: string) => (await archivedPages(engine)).find(p => p.slug.startsWith('conversations/grok/' + day + '/'))?.body ?? '';
  const archive = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/grok/')).map(p => p.body).join('\n');

  test('a session archived while running (no summary.json) keeps growing', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    touch('2026-11-10T11:00:00Z');
    expect(await statuses('2026-11-10T12:00:00Z')).toEqual([['2026-11-10', 'written', 2]]);
    appendFileSync(log, user('second question') + assistant('second answer'));
    touch('2026-11-10T13:00:00Z');
    expect(await statuses('2026-11-10T14:00:00Z')).toEqual([['2026-11-10', 'written', 4]]);
    expect(await page('2026-11-10')).toContain('second answer');
    expect(await statuses('2026-11-10T15:00:00Z')).toEqual([['2026-11-10', 'unchanged', 4]]);
  }, 120_000);

  test('a finished session resumed the same day keeps growing', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    appendFileSync(log, user('one more thing') + assistant('here it is'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T13:00:00Z');
    expect(await statuses('2026-11-10T14:00:00Z')).toEqual([['2026-11-10', 'written', 4]]);
  }, 120_000);

  test('a reply given twice is archived twice, in order', async () => {
    writeFileSync(log, SYSTEM + user('can you migrate the table') + assistant('Run the migration now?') + user('yes') + assistant('Migrated. Deploy as well?') + user('yes') + assistant('Deployed.'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    expect(await statuses('2026-11-10T12:00:00Z')).toEqual([['2026-11-10', 'written', 6]]);
    const body = await page('2026-11-10');
    expect(body.match(/\): yes$/gm)).toHaveLength(2);
    expect(body.indexOf('Deploy as well?')).toBeLessThan(body.lastIndexOf(': yes'));
  }, 120_000);

  /** Every archived turn's text, in page order: a turn held by two pages shows twice. */
  const turns = async () => [...(await archive()).matchAll(/\((?:\d{4}-\d{2}-\d{2} \d{1,2}:\d{2} [AP]M)\): (.*)$/gm)].map(m => m[1]!).sort();

  test('a session resumed over three days adds each new turn to the day it was written, once', async () => {
    writeFileSync(log, SYSTEM + user('day one question') + assistant('day one answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    appendFileSync(log, user('day two question') + assistant('day two answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T10:00:00Z');
    expect(await statuses('2026-11-11T12:00:00Z')).toEqual([['2026-11-10', 'written', 2], ['2026-11-11', 'written', 2]]); // the first day closed
    appendFileSync(log, user('day two later question') + assistant('day two last answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T14:00:00Z');
    expect(await statuses('2026-11-11T18:00:00Z')).toEqual([['2026-11-10', 'unchanged', 2], ['2026-11-11', 'written', 4]]);
    appendFileSync(log, user('day three question'));
    summary('2026-11-10T10:00:00Z', '2026-11-12T09:00:00Z');
    expect(await statuses('2026-11-12T10:00:00Z')).toEqual([['2026-11-10', 'unchanged', 2], ['2026-11-11', 'written', 4], ['2026-11-12', 'written', 1]]);
    expect(await turns()).toEqual(['day one answer', 'day one question', 'day three question', 'day two answer', 'day two last answer', 'day two later question', 'day two question']);
  }, 120_000);

  test('a session resumed after its first day left the run window gains its new turns', async () => {
    writeFileSync(log, SYSTEM + user('day one question') + assistant('day one answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    appendFileSync(log, user('a week later question') + assistant('a week later answer') + user('thanks') + assistant('you are welcome'));
    summary('2026-11-10T10:00:00Z', '2026-11-17T10:00:00Z');
    expect(await statuses('2026-11-17T12:00:00Z')).toEqual([['2026-11-17', 'written', 4]]);
    expect(await turns()).toEqual(['a week later answer', 'a week later question', 'day one answer', 'day one question', 'thanks', 'you are welcome']);
    expect(await statuses('2026-11-17T18:00:00Z')).toEqual([['2026-11-17', 'unchanged', 4]]);
  }, 120_000);

  test('a running session that passes midnight and then ends loses no turn', async () => {
    writeFileSync(log, SYSTEM + user('late question') + assistant('late answer'));
    touch('2026-11-10T23:30:00Z');
    await run('2026-11-10T23:45:00Z');
    appendFileSync(log, user('past midnight question') + assistant('past midnight answer'));
    touch('2026-11-11T00:30:00Z');
    await run('2026-11-11T01:00:00Z');
    appendFileSync(log, user('closing question') + assistant('closing answer'));
    summary('2026-11-10T23:00:00Z', '2026-11-11T02:00:00Z');
    expect(await statuses('2026-11-11T09:00:00Z')).toEqual([['2026-11-10', 'unchanged', 2], ['2026-11-11', 'written', 4]]);
    expect(await turns()).toEqual(['closing answer', 'closing question', 'late answer', 'late question', 'past midnight answer', 'past midnight question']);
  }, 120_000);

  test('a run leaves a day before its window to backfill, which holds its embedding', async () => {
    writeFileSync(log, SYSTEM + user('friday question') + assistant('friday answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    expect(await statuses('2026-11-13T12:00:00Z')).toEqual([]);
    touch('2026-11-13T11:00:00Z'); // a restored backup resets the log's own time
    expect(await statuses('2026-11-13T12:00:00Z')).toEqual([]);
    expect((await backfill('2026-11-01', '2026-11-11', '2026-11-13T12:00:00Z')).written).toBe(1);
    expect(await engine.executeRaw("SELECT b.state, b.reason FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE p.slug LIKE 'conversations/grok/%'")).toEqual([{ state: 'held', reason: 'archive_backfill' }]);
  }, 120_000);

  test('a repeated one-day backfill adds the new turns and keeps every archived one, one day per run too', async () => {
    await engine.setConfig('transcripts.archive.backfill_days_per_run', '1');
    writeFileSync(log, SYSTEM + user('day one question') + assistant('day one answer') + user('day two question') + assistant('day two answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T10:00:00Z');
    expect((await backfill('2026-11-11', '2026-11-11', '2026-11-11T12:00:00Z')).written).toBe(1);
    appendFileSync(log, user('day two later question') + assistant('day two last answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T14:00:00Z');
    expect((await backfill('2026-11-11', '2026-11-11', '2026-11-12T18:00:00Z')).days.map(d => [d.day, d.status, d.messages])).toEqual([['2026-11-11', 'written', 3]]);
    expect((await backfill('2026-11-10', '2026-11-11', '2026-11-12T18:00:00Z')).days.map(d => [d.day, d.status, d.messages])).toEqual([['2026-11-10', 'written', 3]]);
    expect(await turns()).toEqual(['day one answer', 'day one question', 'day two answer', 'day two last answer', 'day two later question', 'day two question']);
  }, 120_000);

  /** The ledger rows, by day, as an earlier release wrote them: ids from role, session time and text, no times, and no record of the page's words. */
  const asEarlierRelease = async (...days: string[][][]) => {
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.~%'");
    const rows = await engine.executeRaw<{ key: string; value: string }>("SELECT key, value FROM config WHERE key LIKE 'transcripts.archive.ledger.%' ORDER BY key");
    expect(rows).toHaveLength(days.length);
    for (const [i, row] of rows.entries()) {
      const { times: _times, ...value } = JSON.parse(row.value) as Record<string, unknown>;
      const old = days[i]!.map(parts => createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16));
      await engine.setConfig(row.key, JSON.stringify({ ...value, ids: old, source: createHash('sha256').update([...old].sort().join(',')).digest('hex') }));
    }
  };

  test('a day an earlier release archived, and then kept, grows again', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'first question'], ['assistant', '2026-11-10T11:00:00.000Z', 'first answer']]);
    expect(await statuses('2026-11-10T13:00:00Z')).toEqual([['2026-11-10', 'unchanged', 2]]);
    appendFileSync(log, user('one more thing') + assistant('here it is'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T13:30:00Z');
    expect(await statuses('2026-11-10T14:00:00Z')).toEqual([['2026-11-10', 'written', 4]]);
    expect((await readArchiveLedger(engine, 'conversations'))[0]).toMatchObject({ messages: 4, times: ['2026-11-10T10:00:00.000Z', '2026-11-10T11:00:00.000Z', '2026-11-10T13:30:00.000Z', '2026-11-10T13:30:00.000Z'] });
  }, 120_000);

  test('a day an earlier release archived keeps its turns when the log now holds fewer messages', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer') + user('second question'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'first question'], ['assistant', '2026-11-10T10:00:00.000Z', 'first answer'], ['user', '2026-11-10T11:00:00.000Z', 'second question']]);
    writeFileSync(log, SYSTEM + user('after a reset'));
    touch('2026-11-10T13:00:00Z');
    expect(await statuses('2026-11-10T14:00:00Z')).toEqual([['2026-11-10', 'written', 4]]);
    expect(await turns()).toEqual(['after a reset', 'first answer', 'first question', 'second question']);
    expect(await statuses('2026-11-10T15:00:00Z')).toEqual([['2026-11-10', 'kept', 4]]);
  }, 120_000);

  test('a day an earlier release archived keeps its turns when the log was reset and grew to as many messages', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'first question'], ['assistant', '2026-11-10T11:00:00.000Z', 'first answer']]);
    writeFileSync(log, SYSTEM + user('a different question') + assistant('a different answer') + user('and more'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T13:00:00Z');
    expect((await statuses('2026-11-10T14:00:00Z')).map(d => d[1])).toEqual(['written']);
    expect(await turns()).toEqual(['a different answer', 'a different question', 'and more', 'first answer', 'first question']);
  }, 120_000);

  for (const earlier of [true, false]) test(`a note under a message stays, and each turn on its day, when the session goes on later: ${earlier ? 'a day an earlier release archived' : 'a day archived now'}`, async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('yes') + user('second question') + assistant('yes'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    if (earlier) await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'first question'], ['assistant', '2026-11-10T10:00:00.000Z', 'yes'], ['user', '2026-11-10T10:00:00.000Z', 'second question'], ['assistant', '2026-11-10T11:00:00.000Z', 'yes']]);
    await engine.executeRaw("UPDATE pages SET compiled_truth = replace(compiled_truth, 'second question', E'second question\\n\\nMy own note.') || E'\\n\\nA note at the end.', source_kind = NULL, ingested_via = NULL WHERE slug LIKE 'conversations/grok/2026-11-10/%'");
    expect(await page('2026-11-10')).toContain('My own note.');
    appendFileSync(log, user('a later question') + assistant('yes'));
    summary('2026-11-10T10:00:00Z', '2026-11-12T10:00:00Z');
    expect((await statuses('2026-11-12T12:00:00Z')).filter(d => d[0] === '2026-11-12')).toEqual([['2026-11-12', 'written', 2]]);
    expect(await turns()).toEqual(['a later question', 'first question', 'second question', 'yes', 'yes', 'yes']);
    for (const note of ['My own note.', 'A note at the end.']) expect((await archive()).split(note)).toHaveLength(2);
    expect(await page('2026-11-12')).not.toContain('note');
  }, 120_000);

  for (const activity of ['2026-11-10T10:00:00.000Z', '2026-11-10T10:05:00.000Z']) for (const more of ['', ' Use Authorization: Bearer ' + 'abc123DEF456'.repeat(3), ' [Source: calendar]', '\r\n### Timeline']) test(`a note on a page an earlier release archived does not make a restarted chat look like it: last active ${activity}, ${JSON.stringify(more)}`, async () => {
    const first = 'Yes.\nDo not deploy until Friday.' + more;
    writeFileSync(log, SYSTEM + user('Is it ready?') + assistant(first) + user('And the other one?') + assistant('Yes.'));
    summary('2026-11-10T10:00:00.000Z', activity);
    await run('2026-11-10T12:00:00Z');
    const start = '2026-11-10T10:00:00.000Z';
    await asEarlierRelease([['user', start, 'Is it ready?'], ['assistant', start, first], ['user', start, 'And the other one?'], ['assistant', activity, 'Yes.']]);
    await engine.executeRaw("UPDATE pages SET compiled_truth = compiled_truth || E'\\n\\nMy own note.', source_kind = NULL, ingested_via = NULL WHERE slug LIKE 'conversations/grok/2026-11-10/%'");
    const saved = await page('2026-11-10');
    writeFileSync(log, SYSTEM + user('Is it ready?') + assistant('Yes.') + user('And the other one?') + assistant('Yes.'));
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ info: { id: SESSION, cwd: '/home/alice-example/project' }, last_active_at: '2026-11-12T13:00:00.000Z' }));
    for (const hour of ['14', '15']) await run(`2026-11-12T${hour}:00:00Z`);
    expect(await page('2026-11-10')).toBe(saved);
    expect((await page('2026-11-12')).match(/^\*\*/gm)).toHaveLength(4);
  }, 120_000);

  for (const note of ['', '\\n\\nMy own note.']) for (const [asked, other] of [['first question', 'a different question'], ['Deploy?\nProject one only', 'Deploy?']] as const) test(`a shorter answer to "${other}" does not cut the last answer of an earlier release${note && ', with a note under it'}`, async () => {
    const first = 'Yes.\nDo not deploy until Friday.';
    const [start, end] = ['2026-11-10T10:00:00.000Z', '2026-11-10T10:05:00.000Z'];
    writeFileSync(log, SYSTEM + user(asked) + assistant(first));
    summary(start, end);
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', start, asked], ['assistant', end, first]]);
    if (note) await engine.executeRaw(`UPDATE pages SET compiled_truth = compiled_truth || E'${note}', source_kind = NULL, ingested_via = NULL WHERE slug LIKE 'conversations/grok/2026-11-10/%'`);
    writeFileSync(log, SYSTEM + user(asked) + assistant('I will check.') + user(other) + assistant('Yes.'));
    summary(start, '2026-11-10T13:00:00.000Z');
    for (const hour of ['14', '15']) {
      await run(`2026-11-10T${hour}:00:00Z`);
      expect(await archive()).toContain('**Assistant** (2026-11-10 10:05 AM): ' + first);
      expect((await archive()).split('Do not deploy until Friday.')).toHaveLength(2);
    }
  }, 120_000);

  for (const last of ['second answer', 'Next week. [Source: calendar]', 'Two parts:\r\n\r\n## Timeline\r\n- 2026-11-09: soon']) for (const [what, note] of [['a long note', 'My own note.' + '\\npoint'.repeat(300)], ['a note that quotes a redaction', 'My own note. <REDACTED:example>']] as const) test(`${what} on a page an earlier release archived leaves each turn on its day: ${JSON.stringify(last)}`, async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer') + user('second question') + assistant(last));
    const [start, end] = ['2026-11-10T10:00:00.000Z', '2026-11-10T10:05:00.000Z'];
    summary(start, end);
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', start, 'first question'], ['assistant', start, 'first answer'], ['user', start, 'second question'], ['assistant', end, last]]);
    await engine.executeRaw(`UPDATE pages SET compiled_truth = compiled_truth || E'\\n\\n${note}', source_kind = NULL, ingested_via = NULL WHERE slug LIKE 'conversations/grok/2026-11-10/%'`);
    appendFileSync(log, user('later question') + assistant('later answer'));
    summary(start, '2026-11-12T13:00:00.000Z');
    for (const hour of ['14', '15']) {
      await run(`2026-11-12T${hour}:00:00Z`);
      expect((await page('2026-11-10')).match(/^\*\*/gm)).toHaveLength(4);
      expect([...(await page('2026-11-12')).matchAll(/M\): (.*)$/gm)].map(one => one[1]!)).toEqual(['later question', 'later answer']);
      expect((await archive()).split('My own note.')).toHaveLength(2);
    }
  }, 120_000);

  test('a note under a redacted turn of an earlier release leaves each turn on its day', async () => {
    const secret = 'use Authorization: Bearer ' + 'abc123DEF456'.repeat(3);
    writeFileSync(log, SYSTEM + user('first question') + assistant(secret) + user('second question') + assistant('second answer'));
    const [start, end] = ['2026-11-10T10:00:00.000Z', '2026-11-10T11:00:00.000Z'];
    summary(start, end);
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', start, 'first question'], ['assistant', start, secret], ['user', start, 'second question'], ['assistant', end, 'second answer']]);
    expect(await page('2026-11-10')).toContain('<REDACTED:');
    await engine.executeRaw("UPDATE pages SET compiled_truth = regexp_replace(compiled_truth, '(<REDACTED:[^>]+>)', E'\\\\1\\n\\nMy own note.'), source_kind = NULL, ingested_via = NULL WHERE slug LIKE 'conversations/grok/2026-11-10/%'");
    expect(await page('2026-11-10')).toContain('>\n\nMy own note.');
    appendFileSync(log, user('later question') + assistant('later answer'));
    summary(start, '2026-11-12T13:00:00.000Z');
    for (const hour of ['14', '15']) {
      await run(`2026-11-12T${hour}:00:00Z`);
      expect((await page('2026-11-10')).match(/^\*\*/gm)).toHaveLength(4);
      expect([...(await page('2026-11-12')).matchAll(/M\): (.*)$/gm)].map(one => one[1]!)).toEqual(['later question', 'later answer']);
      expect((await archive()).split('My own note.')).toHaveLength(2);
      expect(await archive()).not.toContain('abc123DEF456');
    }
  }, 120_000);

  for (const dropped of [false, true]) test(`a note under the last reply an earlier release archived does not double it when the chat goes on that day${dropped ? ' without its first message' : ''}`, async () => {
    const active = (at: string) => writeFileSync(join(dir, 'summary.json'), JSON.stringify({ info: { id: SESSION, cwd: '/home/alice-example/project' }, last_active_at: at }));
    const rest = assistant('Yes.\nDo not deploy until Friday.') + user('second question') + assistant('second answer');
    const at = '2026-11-10T11:00:00.000Z';
    writeFileSync(log, SYSTEM + user('first question') + rest);
    active(at);
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', at, 'first question'], ['assistant', at, 'Yes.\nDo not deploy until Friday.'], ['user', at, 'second question'], ['assistant', at, 'second answer']]);
    await engine.executeRaw("UPDATE pages SET compiled_truth = compiled_truth || E'\\n\\nMy own note.', source_kind = NULL, ingested_via = NULL WHERE slug LIKE 'conversations/grok/2026-11-10/%'");
    writeFileSync(log, SYSTEM + (dropped ? '' : user('first question')) + rest + user('third question') + assistant('third answer'));
    active('2026-11-10T11:30:00.000Z');
    for (const hour of ['14', '15']) {
      await run(`2026-11-10T${hour}:00:00Z`);
      const body = await page('2026-11-10');
      expect([...body.matchAll(/M\): (.*)$/gm)].map(one => one[1]!)).toEqual(['first question', 'Yes.', 'second question', 'second answer', 'third question', 'third answer']);
      expect(body.indexOf('My own note.')).toBeLessThan(body.indexOf('first question'));
      expect(body).toContain('Yes.\nDo not deploy until Friday.');
    }
  }, 120_000);

  for (const release of ['before ids went by place', 'since']) for (const [note, idle] of [[false, false], [false, true], [true, true]] as const) test(`replies archived in full before library text counted keep their day when the session goes on, archived ${release}${note ? ', with a note' : idle ? '' : ', with no pass in between'}`, async () => {
    const excerpt = fenceLibraryExcerpt({ librarySlug: 'sf-call-1906', citationId: 'cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef', text: 'Synthetic report of tents in the park.' });
    const read = line({ type: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'mcp__gbrain__query', arguments: '{}' }] }) + line({ type: 'tool_result', tool_call_id: 'c1', content: excerpt });
    writeFileSync(log, SYSTEM + user('question one') + read + assistant('answer one') + user('question two') + assistant('answer two'));
    const [start, end] = ['2026-11-10T10:00:00.000Z', '2026-11-10T10:05:00.000Z'];
    summary(start, end);
    await run('2026-11-10T12:00:00Z');
    expect((await turns()).filter(text => text === LIBRARY_REPLY_WITHHELD)).toHaveLength(2);
    const said = [['user', start, 'question one'], ['assistant', start, 'answer one'], ['user', start, 'question two'], ['assistant', end, 'answer two']];
    const times = (await readArchiveLedger(engine, 'conversations'))[0]!.times;
    await asEarlierRelease(said);
    if (release === 'since') {
      const [row] = await engine.executeRaw<{ key: string; value: string }>("SELECT key, value FROM config WHERE key LIKE 'transcripts.archive.ledger.%'");
      const ids = said.map(([role, timestamp, text], position) => archiveMessageId({ role: role!, timestamp: timestamp!, text: text!, position }));
      await engine.setConfig(row!.key, JSON.stringify({ ...JSON.parse(row!.value), ids, times }));
    }
    const [stored] = await engine.executeRaw<{ slug: string; body: string }>("SELECT slug, compiled_truth AS body FROM pages WHERE slug LIKE 'conversations/grok/2026-11-10/%'");
    const full = stored!.body.replace(LIBRARY_REPLY_WITHHELD, 'answer one').replace(LIBRARY_REPLY_WITHHELD, 'answer two');
    await engine.executeRaw(`UPDATE pages SET compiled_truth = $1${note ? ', source_kind = NULL, ingested_via = NULL' : ''} WHERE slug = $2`, [note ? full + '\n\nMy own note.' : full, stored!.slug]);
    if (idle) await run('2026-11-10T13:00:00Z');
    appendFileSync(log, user('question three') + assistant('answer three'));
    summary(start, '2026-11-12T13:00:00.000Z');
    for (const hour of ['14', '15']) {
      await run(`2026-11-12T${hour}:00:00Z`);
      expect([...(await page('2026-11-10')).matchAll(/M\): (.*)$/gm)].map(m => m[1]!)).toEqual(['question one', 'answer one', 'question two', 'answer two']);
      expect([...(await page('2026-11-12')).matchAll(/M\): (.*)$/gm)].map(m => m[1]!)).toEqual(['question three', LIBRARY_REPLY_WITHHELD]);
      if (note) expect((await archive()).split('My own note.')).toHaveLength(2);
    }
  }, 120_000);

  test('a log that lost messages keeps the archived turns', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    unlinkSync(log);
    writeFileSync(log, SYSTEM + user('a different start') + assistant('a different answer') + user('and more'));
    touch('2026-11-10T13:00:00Z');
    expect((await statuses('2026-11-10T14:00:00Z')).map(d => d[1])).toEqual(['written']);
    expect(await turns()).toEqual(['a different answer', 'a different start', 'and more', 'first answer', 'first question']);
  }, 120_000);

  test('a day an earlier release archived keeps its turns when a reset log repeats only the first line of a turn', async () => {
    writeFileSync(log, SYSTEM + user('question') + assistant('Notes:\noriginal details'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'question'], ['assistant', '2026-11-10T11:00:00.000Z', 'Notes:\noriginal details']]);
    writeFileSync(log, SYSTEM + user('question') + assistant('Notes:\ndifferent details'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T13:00:00Z');
    expect((await statuses('2026-11-10T14:00:00Z')).map(d => d[1])).toEqual(['written']);
    for (const text of ['original details', 'different details']) expect(await page('2026-11-10')).toContain(text);
  }, 120_000);

  test('days an earlier release archived keep a repeated reply on each of them, redacted text included', async () => {
    const secret = 'my key is sk-ant-api03-' + 'x'.repeat(80);
    writeFileSync(log, SYSTEM + user(secret) + assistant('yes'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    appendFileSync(log, assistant('yes'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T11:00:00Z');
    await run('2026-11-12T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', secret], ['assistant', '2026-11-10T11:00:00.000Z', 'yes']], [['assistant', '2026-11-11T11:00:00.000Z', 'yes']]);
    appendFileSync(log, user('one more thing'));
    summary('2026-11-10T10:00:00Z', '2026-11-12T13:00:00Z');
    expect(await statuses('2026-11-12T14:00:00Z')).toEqual([['2026-11-10', 'unchanged', 2], ['2026-11-11', 'unchanged', 1], ['2026-11-12', 'written', 1]]);
    expect((await turns()).filter(t => t === 'yes')).toHaveLength(2);
  }, 120_000);

  test('a reply an earlier release archived on its second day stays there when the first day held it twice', async () => {
    writeFileSync(log, SYSTEM + assistant('yes') + user('day one question') + assistant('yes') + assistant('day one answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    appendFileSync(log, assistant('yes'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T11:00:00Z');
    await run('2026-11-11T12:00:00Z');
    await asEarlierRelease([['assistant', '2026-11-10T10:00:00.000Z', 'yes'], ['user', '2026-11-10T10:00:00.000Z', 'day one question'], ['assistant', '2026-11-10T11:00:00.000Z', 'day one answer']], [['assistant', '2026-11-11T11:00:00.000Z', 'yes']]);
    appendFileSync(log, user('day three question'));
    summary('2026-11-10T10:00:00Z', '2026-11-12T13:00:00Z');
    expect((await statuses('2026-11-12T14:00:00Z')).map(([day, , messages]) => [day, messages])).toEqual([['2026-11-10', 4], ['2026-11-11', 1], ['2026-11-12', 1]]);
  }, 120_000);

  test('a reply an earlier release archived twice at the same time is not saved again on the day the session goes on', async () => {
    const createdOnly = (writtenAt: string) => {
      writeFileSync(join(dir, 'summary.json'), JSON.stringify({ info: { id: SESSION, cwd: '/home/alice-example/project' }, created_at: '2026-11-10T10:00:00Z' }));
      touch(writtenAt);
    };
    writeFileSync(log, SYSTEM + user('question one') + assistant('Confirmed the deployment.') + user('question two') + assistant('Confirmed the deployment.'));
    createdOnly('2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'question one'], ['assistant', '2026-11-10T10:00:00.000Z', 'Confirmed the deployment.'], ['user', '2026-11-10T10:00:00.000Z', 'question two']]);
    appendFileSync(log, user('day two question') + assistant('Confirmed the deployment.'));
    summary('2026-11-10T10:00:00Z', '2026-11-12T13:00:00Z');
    expect((await statuses('2026-11-12T14:00:00Z')).map(([day, , messages]) => [day, messages])).toEqual([['2026-11-10', 4], ['2026-11-12', 2]]);
    expect((await turns()).filter(t => t === 'Confirmed the deployment.')).toHaveLength(3);
  }, 120_000);

  test('a new reply after a reset is not taken for the second of two equal ones an earlier release archived', async () => {
    const [Q, A] = [user('Is it deployed?'), assistant('Confirmed the deployment.')];
    writeFileSync(log, SYSTEM + Q + A + Q + A);
    summary('2026-11-10T10:00:00Z', '2026-11-10T10:00:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'Is it deployed?'], ['assistant', '2026-11-10T10:00:00.000Z', 'Confirmed the deployment.']]);
    writeFileSync(log, SYSTEM + Q + A + user('And the other one?') + A);
    summary('2026-11-10T10:00:00Z', '2026-11-12T13:00:00Z');
    await run('2026-11-12T14:00:00Z');
    expect((await page('2026-11-10')).split('Confirmed the deployment.')).toHaveLength(3);
    expect(await page('2026-11-10')).not.toContain('And the other one?');
    for (const text of ['And the other one?', 'Confirmed the deployment.']) expect(await page('2026-11-12')).toContain(text);
  }, 120_000);

  for (const [lost, now, today] of [['an exchange', 'QARBRB', [0, 0, 1, 1, 0]], ['a repeated exchange', 'RBQAQAQA', [1, 1, 0, 0, 0]], ['its first exchanges', 'RBNA', [0, 1, 0, 0, 1]]] as const) test(`exchanges written after a reset that lost ${lost} stay off the day an earlier release archived`, async () => {
    const [stamp, last] = ['2026-11-10T10:00:00.000Z', '2026-11-10T10:05:00.000Z'];
    const said = { Q: ['user', 'Is it deployed?'], A: ['assistant', 'Confirmed the deployment.'], R: ['user', 'And the other one?'], B: ['assistant', 'That one is deployed as well.'], N: ['user', 'What comes next?'] } as const;
    const lines = (turns: string) => [...turns].map(t => (said[t as 'Q'][0] === 'user' ? user : assistant)(said[t as 'Q'][1])).join('');
    const count = (body: string) => Object.values(said).map(([, text]) => body.split(text).length - 1);
    const old = lost === 'a repeated exchange' ? 'RBRBQAQA' : 'QAQARB';
    writeFileSync(log, SYSTEM + lines(old));
    summary(stamp, last);
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([...new Set(old.slice(0, -1))].map(t => [said[t as 'Q'][0], stamp, said[t as 'Q'][1]]).concat([[said[old.at(-1) as 'B'][0], last, said[old.at(-1) as 'B'][1]]]));
    const before = await page('2026-11-10');
    writeFileSync(log, SYSTEM + lines(now));
    summary(stamp, '2026-11-12T13:00:00Z');
    for (const at of ['2026-11-12T14:00:00Z', '2026-11-12T15:00:00Z']) await run(at);
    expect(count(await page('2026-11-10'))).toEqual(count(before));
    expect(count(await page('2026-11-12'))).toEqual([...today]);
  }, 120_000);

  for (const [created, saved] of [['2026-11-12T12:00:00Z', 2], ['2026-11-10T10:00:00Z', 1]] as const) test(`an answer given again in a chat that started over is archived on its own day, session created ${created.slice(0, 10)}`, async () => {
    writeFileSync(log, SYSTEM + user('Should I deploy application one now?') + assistant('Permission granted.'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T10:05:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'Should I deploy application one now?'], ['assistant', '2026-11-10T10:05:00.000Z', 'Permission granted.']]);
    writeFileSync(log, SYSTEM + user('Should I deploy application two now?') + assistant('Permission granted.'));
    summary(created, '2026-11-12T13:00:00Z');
    for (const at of ['2026-11-12T14:00:00Z', '2026-11-12T15:00:00Z']) await run(at);
    expect((await turns()).filter(t => t === 'Permission granted.')).toHaveLength(2);
    expect(await page('2026-11-12')).toContain('Permission granted.');
    expect((await page('2026-11-12')).split('**User**').length - 1).toBe(saved - 1);
  }, 120_000);

  const [FIRST, REPLY, THEN, LAST] = [['user', 'Should I deploy application one now?'], ['assistant', 'Permission granted.'], ['user', 'And application two?'], ['assistant', 'That one is live too.']] as const;
  for (const [what, before, now, times, expected] of [
    ['one message left, created that day', [FIRST, REPLY, THEN], [THEN], { created_at: '2026-11-12T12:00:00Z', last_active_at: '2026-11-12T13:00:00Z' }, 1],
    ['one message left, creation time unchanged', [FIRST, REPLY, THEN], [THEN], { created_at: '2026-11-10T10:00:00Z', last_active_at: '2026-11-12T13:00:00Z' }, 1],
    ['no activity time', [FIRST, REPLY], [FIRST, THEN], { created_at: '2026-11-12T12:00:00Z' }, 2],
    ['created and active at one time', [FIRST, REPLY], [FIRST, THEN], { created_at: '2026-11-12T12:00:00Z', last_active_at: '2026-11-12T12:00:00Z' }, 2],
    ['no creation time', [FIRST, REPLY], [FIRST, THEN], { last_active_at: '2026-11-12T12:00:00Z' }, 2],
    ['no creation time, the same messages in another order', [FIRST, REPLY, THEN, LAST], [THEN, REPLY, FIRST, LAST], { last_active_at: '2026-11-12T13:00:00Z' }, 4],
    ['no creation time, the last message first', [FIRST, REPLY], [REPLY, THEN], { last_active_at: '2026-11-12T13:00:00Z' }, 2],
    ['no creation time, a question that was asked twice', [FIRST, REPLY, FIRST, LAST], [FIRST, REPLY, LAST, FIRST], { last_active_at: '2026-11-12T13:00:00Z' }, 4],
    ['the same words from the other speaker', [['user', 'yes'], ['assistant', 'yes']], [['assistant', 'yes'], ['user', 'yes']], { created_at: '2026-11-10T10:00:00Z', last_active_at: '2026-11-12T13:00:00Z' }, 1],
  ] as const) test(`a chat that started over with an earlier message is archived on its own day: ${what}`, async () => {
    const write = (messages: ReadonlyArray<readonly [string, string]>) => writeFileSync(log, SYSTEM + messages.map(([role, text]) => (role === 'user' ? user(text) : assistant(text))).join(''));
    write(before);
    summary('2026-11-10T10:00:00Z', '2026-11-10T10:05:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease(before.map(([role, text], i) => [role, i === before.length - 1 ? '2026-11-10T10:05:00.000Z' : '2026-11-10T10:00:00.000Z', text]));
    write(now);
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ info: { id: SESSION, cwd: '/home/alice-example/project' }, ...times }));
    for (const at of ['2026-11-12T14:00:00Z', '2026-11-12T15:00:00Z']) await run(at);
    for (const [, text] of before) expect(await page('2026-11-10')).toContain(text);
    for (const [, text] of now) expect(await page('2026-11-12')).toContain(text);
    expect((await turns())).toHaveLength(before.length + expected);
  }, 120_000);

  test('new turns of a session whose summary has no activity time are dated by the log', async () => {
    const createdOnly = (writtenAt: string) => {
      writeFileSync(join(dir, 'summary.json'), JSON.stringify({ info: { id: SESSION, cwd: '/home/alice-example/project' }, created_at: '2026-11-10T10:00:00Z' }));
      touch(writtenAt);
    };
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    createdOnly('2026-11-10T11:00:00Z');
    expect(await statuses('2026-11-10T12:00:00Z')).toEqual([['2026-11-10', 'written', 2]]);
    appendFileSync(log, user('a week later question'));
    createdOnly('2026-11-17T10:00:00Z');
    expect(await statuses('2026-11-17T12:00:00Z')).toEqual([['2026-11-17', 'written', 1]]);
  }, 120_000);

  test('new turns are dated by the log while the summary still has the old activity time', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    appendFileSync(log, user('a week later question'));
    touch('2026-11-17T10:00:00Z');
    expect(await statuses('2026-11-17T12:00:00Z')).toEqual([['2026-11-17', 'written', 1]]);
  }, 120_000);

  /** A maintenance pass: a forward run, then a catch-up. Returns what each did. */
  const maintain = async (now: string) => {
    const runs: ArchiveRunResult[] = [];
    const outcome = await runArchiveMaintenance(engine, {
      runner: 'test', now: new Date(now), readers: fileArchiveReaders([{ format: 'grok', root: sessions, extension: '.jsonl' }]).filter(r => r.harness === 'grok'),
      run: async (...args) => { const result = await runTranscriptArchive(...args); runs.push(result); return result; },
    });
    return { record: outcome.record!, runs };
  };
  const pass = async (now: string) => expect((await maintain(now)).record).toMatchObject({ status: 'ok', errors: [] });

  test('a session created before the last pass and first used now is archived whole', async () => {
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-11-09T09:00:00.000Z', through: '2026-11-09' }));
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer') + user('second question') + assistant('second answer'));
    summary('2026-11-01T10:00:00Z', '2026-11-10T11:00:00Z');
    await pass('2026-11-10T12:00:00Z');
    expect(await turns()).toEqual(['first answer', 'first question', 'second answer', 'second question']);
    expect(await page('2026-11-01')).toContain('second question');
    expect(await page('2026-11-10')).toContain('second answer');
    expect((await backfill('2026-10-01', '2026-11-09', '2026-11-10T12:30:00Z'))).toMatchObject({ days: [], unchanged: 1 });
  }, 120_000);

  test('a session created before the last pass and first used in the gap after it is caught up whole', async () => {
    await pass('2026-11-10T09:00:00Z');
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer') + user('second question') + assistant('second answer'));
    summary('2026-11-08T10:00:00Z', '2026-11-12T11:00:00Z');
    await pass('2026-11-20T09:00:00Z');
    expect(await turns()).toEqual(['first answer', 'first question', 'second answer', 'second question']);
    const caughtUp = await archive();
    await pass('2026-11-20T19:00:00Z');
    expect(await archive()).toBe(caughtUp);
  }, 120_000);

  test('a session used on two days before any pass reached them keeps its first turns on the day it was created', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer') + user('second question'));
    for (const earlier of [false, true]) {
      await reset();
      await setArchiveEnabled(engine, true);
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      rmSync(join(dir, 'summary.json'), { force: true });
      if (earlier) await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-11-09T09:00:00.000Z', through: '2026-11-09' }));
      summary('2026-11-10T10:00:00Z', '2026-11-17T11:00:00Z');
      await pass('2026-11-17T12:00:00Z');
      expect(await page('2026-11-10')).toContain('first answer');
      expect(await page('2026-11-17')).toContain('second question');
      expect(await turns()).toEqual(['first answer', 'first question', 'second question']);
    }
  }, 120_000);

  test('a session partly archived before the gap is caught up with each turn once', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    summary('2026-11-08T10:00:00Z', '2026-11-08T11:00:00Z');
    await pass('2026-11-08T12:00:00Z');
    await pass('2026-11-10T09:00:00Z');
    appendFileSync(log, user('second question') + assistant('second answer'));
    summary('2026-11-08T10:00:00Z', '2026-11-12T11:00:00Z');
    await pass('2026-11-20T09:00:00Z');
    await pass('2026-11-20T19:00:00Z');
    expect(await turns()).toEqual(['first answer', 'first question', 'second answer', 'second question']);
    expect(await page('2026-11-08')).toContain('first answer');
    expect(await page('2026-11-12')).toContain('second question');
  }, 120_000);

  const HELD = "SELECT p.slug, b.reason FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE b.state = 'held' AND p.slug LIKE 'conversations/grok/%' ORDER BY p.slug";
  const FOUR = SYSTEM + user('first question') + assistant('first answer') + user('second question') + assistant('second answer');
  const ALL = ['first answer', 'first question', 'second answer', 'second question'];

  test('a session whose last turn alone was archived is caught up on its first day by the next pass', async () => {
    await pass('2026-11-10T09:00:00Z');
    writeFileSync(log, FOUR);
    summary('2026-11-08T10:00:00Z', '2026-11-12T11:00:00Z');
    await backfill('2026-11-12', '2026-11-12', '2026-11-19T12:00:00Z');
    expect(await turns()).toEqual(['second answer']);
    await pass('2026-11-20T09:00:00Z');
    expect(await turns()).toEqual(ALL);
    expect(await page('2026-11-08')).toContain('second question');
    expect((await maintain('2026-11-20T19:00:00Z')).runs.map(r => [r.mode, r.written])).toEqual([['run', 0]]);
  }, 120_000);

  test('a session whose last turn alone an earlier release archived is caught up once, however old its log', async () => {
    writeFileSync(log, FOUR);
    summary('2026-08-01T10:00:00Z', '2026-09-12T11:00:00Z');
    await backfill('2026-09-12', '2026-09-12', '2026-09-20T12:00:00Z');
    await asEarlierRelease([['assistant', '2026-09-12T11:00:00.000Z', 'second answer']]);
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-11-19T09:00:00.000Z' }));
    await pass('2026-11-20T09:00:00Z');
    expect(await turns()).toEqual(ALL);
    expect(await page('2026-08-01')).toContain('second question');
    expect(await engine.executeRaw(HELD)).toContainEqual({ slug: expect.stringContaining('conversations/grok/2026-08-01/'), reason: 'archive_backfill' });
    const caughtUp = await archive();
    expect((await maintain('2026-11-20T19:00:00Z')).runs.map(r => [r.mode, r.written])).toEqual([['run', 0]]);
    expect(await archive()).toBe(caughtUp);
  }, 120_000);

  test('a session whose summary still has only an old time is archived on that day', async () => {
    await pass('2026-11-10T09:00:00Z');
    writeFileSync(log, FOUR);
    summary('2026-11-01T10:00:00Z', '2026-11-01T11:00:00Z');
    touch('2026-11-10T14:00:00Z');
    expect((await run('2026-11-10T15:00:00Z')).info).toEqual(['1 older day(s) miss Grok turns; the next maintenance pass archives them (transcripts.archive.backfill_days_per_run caps one run)']);
    expect(await turns()).toEqual([]);
    await pass('2026-11-10T16:00:00Z');
    expect(await turns()).toEqual(ALL);
    expect(await page('2026-11-01')).toContain('second answer');
    expect((await maintain('2026-11-10T23:00:00Z')).runs.map(r => [r.mode, r.written])).toEqual([['run', 0]]);
  }, 120_000);

  test('an older day another archive already covers asks for no catch-up', async () => {
    await pass('2026-11-10T09:00:00Z');
    await engine.setConfig('transcripts.archive.legacy.conversations.grok.2026-11-01', '{}');
    writeFileSync(log, FOUR);
    summary('2026-11-01T10:00:00Z', '2026-11-10T14:00:00Z');
    expect((await maintain('2026-11-10T16:00:00Z')).runs.map(r => [r.mode, r.written])).toEqual([['run', 1]]);
    expect(await turns()).toEqual(['second answer']);
  }, 120_000);

  /** A second session next to the first, with its own creation day. */
  const other = (n: number, createdAt: string, lastActiveAt: string, text: string) => {
    const id = SESSION.slice(0, -1) + n;
    const at = join(sessions, encodeURIComponent('/home/alice-example/project'), id);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'chat_history.jsonl'), SYSTEM + user(text) + assistant(text + ' answered'));
    writeFileSync(join(at, 'summary.json'), JSON.stringify({ info: { id, cwd: '/home/alice-example/project' }, created_at: createdAt, last_active_at: lastActiveAt }));
    utimesSync(join(at, 'chat_history.jsonl'), new Date(lastActiveAt), new Date(lastActiveAt));
  };

  test('older days are caught up a few per pass, and so are the new turns of a log that was reset', async () => {
    await engine.setConfig('transcripts.archive.backfill_days_per_run', '1');
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    summary('2026-11-01T10:00:00Z', '2026-11-01T11:00:00Z');
    await pass('2026-11-10T09:00:00Z');
    writeFileSync(log, SYSTEM + user('a different start') + assistant('a different answer') + user('and more'));
    touch('2026-11-10T10:00:00Z');
    expect((await maintain('2026-11-10T15:30:00Z')).runs.map(r => [r.mode, r.written])).toEqual([['run', 0], ['backfill', 1]]);
    other(2, '2026-11-03T10:00:00Z', '2026-11-10T11:00:00Z', 'session two');
    other(3, '2026-11-05T10:00:00Z', '2026-11-10T11:00:00Z', 'session three');
    expect((await maintain('2026-11-10T22:00:00Z')).record.backfill).toEqual({ written: 1, deferred: 1, done: false });
    expect((await maintain('2026-11-11T05:00:00Z')).record.backfill).toEqual({ written: 1, deferred: 0, done: true });
    expect((await maintain('2026-11-11T12:00:00Z')).runs.map(r => [r.mode, r.written])).toEqual([['run', 0]]);
    expect(await turns()).toEqual(['a different answer', 'a different start', 'and more', 'first answer', 'first question', 'session three', 'session three answered', 'session two', 'session two answered']);
  }, 120_000);

  test('a session whose older day is held does not stop other days, and is archived once it can be', async () => {
    await pass('2026-11-10T09:00:00Z');
    other(2, '2026-11-03T10:00:00Z', '2026-11-10T11:00:00Z', 'session two');
    other(3, '2026-11-05T10:00:00Z', '2026-11-10T11:00:00Z', 'session three');
    const redact = (await import('../src/core/transcripts/render.ts')).redactSession;
    const refusing = (now: string, refuse: boolean) => runArchiveMaintenance(engine, {
      runner: 'test', now: new Date(now), readers: fileArchiveReaders([{ format: 'grok', root: sessions, extension: '.jsonl' }]).filter(r => r.harness === 'grok'),
      run: (e, o) => runTranscriptArchive(e, { ...o, redact: s => { if (refuse && s.meta.sessionId.endsWith('3')) throw new Error('synthetic refusal'); return redact(s); } }),
    });
    expect((await refusing('2026-11-10T15:30:00Z', true)).record).toMatchObject({ held: 2, backfill: { written: 1, deferred: 0, done: false } });
    expect(await page('2026-11-03')).toContain('session two');
    expect((await refusing('2026-11-10T22:00:00Z', true)).record).toMatchObject({ written: 0, backfill: { written: 0 } });
    expect((await refusing('2026-11-11T05:00:00Z', false)).record).toMatchObject({ held: 0, errors: [], backfill: { written: 1, done: true } });
    expect(await turns()).toEqual(['session three', 'session three answered', 'session two', 'session two answered']);
  }, 120_000);

  test('a session whose older day cannot be written does not use up the daily cap', async () => {
    await engine.setConfig('transcripts.archive.backfill_days_per_run', '1');
    await pass('2026-11-10T09:00:00Z');
    other(2, '2026-11-03T10:00:00Z', '2026-11-10T11:00:00Z', 'session two');
    other(3, '2026-11-05T10:00:00Z', '2026-11-10T11:00:00Z', 'session three');
    const write = importFile.importFromContent;
    const failing = spyOn(importFile, 'importFromContent').mockImplementation((async (...args: Parameters<typeof write>) =>
      args[1].startsWith('conversations/grok/2026-11-05/') ? { slug: args[1], status: 'error', chunks: 0, error: 'synthetic refusal' } : write(...args)) as typeof write);
    try { expect((await maintain('2026-11-10T15:30:00Z')).record).toMatchObject({ status: 'partial', backfill: { written: 1, deferred: 0, done: false } }); } finally { failing.mockRestore(); }
    expect(await page('2026-11-03')).toContain('session two');
    expect((await maintain('2026-11-10T22:00:00Z')).record).toMatchObject({ status: 'ok', backfill: { written: 1, done: true } });
    expect(await page('2026-11-05')).toContain('session three');
  }, 120_000);

  test('a capped catch-up finishes after the log has left the files a run reads', async () => {
    await pass('2026-11-19T09:00:00Z');
    await engine.setConfig('transcripts.archive.backfill_days_per_run', '1');
    writeFileSync(log, FOUR);
    summary('2026-11-10T10:00:00Z', '2026-11-11T11:00:00Z');
    touch('2026-11-16T12:00:00Z');
    expect((await maintain('2026-11-20T09:00:00Z')).record.backfill).toEqual({ written: 1, deferred: 1, done: false });
    expect((await maintain('2026-11-21T09:00:00Z')).record.backfill).toEqual({ written: 1, deferred: 0, done: true });
    expect(await turns()).toEqual(ALL);
    expect((await maintain('2026-11-22T09:00:00Z')).runs.map(r => r.mode)).toEqual(['run']);
  }, 120_000);

  /** The only archived day as a run leaves it when the coordinator published the page after the run ended. */
  const asPublishedLater = async () => {
    const [row] = await engine.executeRaw<{ key: string; value: string }>("SELECT key, value FROM config WHERE key LIKE 'transcripts.archive.ledger.conversations.%'");
    const { hash, complete, ...accepted } = JSON.parse(row!.value) as Record<string, unknown>;
    const [request] = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, outcome)
      SELECT 'local_cli', 'cli:example', gen_random_uuid(), 'put_page', id, incarnation, $1, 'example', '{"version":1,"remote":false}'::jsonb, '{}'::jsonb, 1, 16384, 'committed', '{}'::jsonb FROM sources WHERE id = 'conversations' RETURNING request_id::text AS id`, [accepted.slug]);
    await engine.setConfig(row!.key, JSON.stringify({ ...accepted, pending: { requests: [request!.id], hash, complete } }));
  };

  test('a last turn an earlier release archived keeps its day when the same reply was given before', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('yes') + user('second question') + assistant('yes'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T11:00:00Z');
    await backfill('2026-11-11', '2026-11-11', '2026-11-19T12:00:00Z');
    await asEarlierRelease([['assistant', '2026-11-11T11:00:00.000Z', 'yes']]);
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-11-19T09:00:00.000Z' }));
    await pass('2026-11-20T09:00:00Z');
    expect(await turns()).toEqual(['first question', 'second question', 'yes', 'yes']);
    expect((await readArchiveLedger(engine, 'conversations')).filter(e => e.harness === 'grok').map(e => [e.day, e.messages])).toEqual([['2026-11-10', 3], ['2026-11-11', 1]]);
  }, 120_000);

  test('a last turn an earlier release archived, published after its run ended, is not archived twice once the session grew', async () => {
    writeFileSync(log, FOUR);
    summary('2026-11-10T10:00:00Z', '2026-11-11T11:00:00Z');
    await backfill('2026-11-11', '2026-11-11', '2026-11-19T12:00:00Z');
    await asEarlierRelease([['assistant', '2026-11-11T11:00:00.000Z', 'second answer']]);
    await asPublishedLater();
    appendFileSync(log, user('third question') + assistant('third answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-12T11:00:00Z');
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-11-10T09:00:00.000Z' }));
    await pass('2026-11-20T09:00:00Z');
    expect(await turns()).toEqual([...ALL, 'third answer', 'third question']);
    expect((await readArchiveLedger(engine, 'conversations')).filter(e => e.harness === 'grok').map(e => [e.day, e.messages])).toEqual([['2026-11-10', 3], ['2026-11-11', 1], ['2026-11-12', 2]]);
  }, 120_000);

  test('an older day published after its run ended is kept when the log was reset, and asks for no further catch-up', async () => {
    await pass('2026-11-10T09:00:00Z');
    writeFileSync(log, FOUR);
    summary('2026-11-01T10:00:00Z', '2026-11-01T11:00:00Z');
    touch('2026-11-10T14:00:00Z');
    await pass('2026-11-10T16:00:00Z');
    await asPublishedLater();
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    touch('2026-11-10T17:00:00Z');
    expect((await maintain('2026-11-10T23:00:00Z')).runs.map(r => [r.mode, r.written])).toEqual([['run', 0]]);
    expect(await turns()).toEqual(ALL);
    expect((await maintain('2026-11-11T06:00:00Z')).runs.map(r => r.mode)).toEqual(['run']);
  }, 120_000);

  for (const [what, row] of [['a stray tool row', line({ type: 'tool_result', tool_call_id: 'unmatched', content: 'result' })], ['a torn line', '{"type":"assistant","tool_calls":[\n']] as const) test(`${what} Grok removes from its log does not move or repeat a turn`, async () => {
    writeFileSync(log, SYSTEM + user('first question') + row + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T10:00:00Z');
    await backfill('2026-11-10', '2026-11-10', '2026-11-14T00:00:00Z');
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer') + user('second question'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T10:00:00Z');
    await backfill('2026-11-10', '2026-11-11', '2026-11-14T00:00:00Z');
    expect(await turns()).toEqual(['first answer', 'first question', 'second question']);
    expect(await page('2026-11-11')).not.toContain('first answer');
  }, 120_000);

  test('a log restored with a newer modified time does not move new turns off the day the session was last used', async () => {
    writeFileSync(log, user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T10:00:00Z');
    await backfill('2026-11-10', '2026-11-10', '2026-11-14T00:00:00Z');
    writeFileSync(log, user('first question') + assistant('first answer') + user('second question'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T10:00:00Z');
    touch('2026-11-13T10:00:00Z');
    await backfill('2026-11-11', '2026-11-11', '2026-11-14T00:00:00Z');
    expect(await page('2026-11-11')).toContain('second question');
  }, 120_000);

  test('a kept day does not use up a one-day backfill', async () => {
    await engine.setConfig('transcripts.archive.backfill_days_per_run', '1');
    writeFileSync(log, SYSTEM + user('day one question') + assistant('day one answer') + assistant('day two answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T10:00:00Z');
    expect((await backfill('2026-11-11', '2026-11-11', '2026-11-13T12:00:00Z')).written).toBe(1);
    appendFileSync(log, user('day two question') + assistant('day two last answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T12:00:00Z');
    expect((await backfill('2026-11-11', '2026-11-11', '2026-11-13T12:00:00Z')).written).toBe(1);
    writeFileSync(log, SYSTEM + user('a different start') + assistant('day two last answer'));
    touch('2026-11-13T10:00:00Z');
    const result = await backfill('2026-11-10', '2026-11-11', '2026-11-13T12:00:00Z');
    expect(result.days.map(d => [d.day, d.status])).toEqual([['2026-11-11', 'kept'], ['2026-11-10', 'written']]);
    expect(result.deferred_days).toEqual([]);
  }, 120_000);

  test('a failed ledger read is reported, never read as a machine with no sessions', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'first question'], ['assistant', '2026-11-10T11:00:00.000Z', 'first answer']]);
    const failing = spyOn(engine, 'getPage').mockRejectedValue(new Error('synthetic page read failure'));
    try { expect((await run('2026-11-10T13:00:00Z')).errors.map(e => e.message)).toEqual(['synthetic page read failure']); } finally { failing.mockRestore(); }
  }, 120_000);
});
