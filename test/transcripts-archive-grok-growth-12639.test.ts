/**
 * #12639: Grok's chat_history.jsonl records no time per message, so each message takes a session time that moves as
 * the session grows and is shared by repeated replies. The conversation archive told messages apart by role, time and
 * text: the first archived day of a session was then "kept" as if the log had been reset, and a reply given twice was
 * archived once. A Grok message is now told apart by its place in the session. The day a message is dated can still
 * move, so a message found on another day of the session is not lost, and a day behind the run window that gained
 * messages is rewritten. A log that really lost messages still keeps its page. PGLite, and Postgres with DATABASE_URL;
 * synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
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

  test('a session resumed over several days loses no turn: the last message moves back to the first day as it grows', async () => {
    writeFileSync(log, SYSTEM + user('day one question') + assistant('day one answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    appendFileSync(log, user('day two question') + assistant('day two answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T10:00:00Z');
    await run('2026-11-11T12:00:00Z');
    appendFileSync(log, user('day two later question') + assistant('day two last answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T14:00:00Z');
    expect(await statuses('2026-11-11T18:00:00Z')).toEqual([['2026-11-10', 'written', 5], ['2026-11-11', 'written', 1]]);
    expect(await page('2026-11-11')).toContain('day two last answer');
    expect((await archive()).match(/day two answer/g)).toHaveLength(1);
  }, 120_000);

  test('a session resumed after its first day left the run window still gains its new turns', async () => {
    writeFileSync(log, SYSTEM + user('day one question') + assistant('day one answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    appendFileSync(log, user('a week later question') + assistant('a week later answer') + user('thanks') + assistant('you are welcome'));
    summary('2026-11-10T10:00:00Z', '2026-11-17T10:00:00Z');
    expect(await statuses('2026-11-17T12:00:00Z')).toEqual([['2026-11-10', 'written', 5], ['2026-11-17', 'written', 1]]);
    const all = await archive();
    for (const text of ['day one answer', 'a week later question', 'a week later answer', 'thanks', 'you are welcome']) expect(all).toContain(text);
    expect(await statuses('2026-11-17T18:00:00Z')).toEqual([['2026-11-17', 'unchanged', 1]]);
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
    expect(await statuses('2026-11-11T09:00:00Z')).toEqual([['2026-11-10', 'written', 5], ['2026-11-11', 'written', 1]]);
    const all = await archive();
    for (const text of ['late answer', 'past midnight answer', 'closing question', 'closing answer']) expect(all).toContain(text);
  }, 120_000);

  /** One archived day of a two-day session, then more turns: its last reply is dated back to the first day, never archived. */
  const resumedAfterScopedBackfill = async () => {
    writeFileSync(log, SYSTEM + user('day one question') + assistant('day one answer') + user('day two question') + assistant('day two answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T10:00:00Z');
    expect((await backfill('2026-11-11', '2026-11-11', '2026-11-11T12:00:00Z')).written).toBe(1);
    appendFileSync(log, user('day two later question') + assistant('day two last answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-11T14:00:00Z');
  };

  test('a repeated one-day backfill keeps a reply that moved to a day it leaves out', async () => {
    await resumedAfterScopedBackfill();
    for (const now of ['2026-11-11T18:00:00Z', '2026-11-12T18:00:00Z']) {
      const again = await backfill('2026-11-11', '2026-11-11', now);
      expect(again.days.map(d => [d.day, d.status])).toEqual([['2026-11-11', 'kept']]);
      expect(again.days[0]!.message).toContain('not archived yet');
      expect(await page('2026-11-11')).toContain('day two answer');
    }
    const plan = await backfill('2026-11-10', '2026-11-11', '2026-11-12T18:30:00Z', true);
    expect(plan.days.map(d => [d.day, d.status]).sort()).toEqual([['2026-11-10', 'planned'], ['2026-11-11', 'planned']]);
    expect(await statuses('2026-11-12T19:00:00Z')).toEqual([['2026-11-10', 'written', 5], ['2026-11-11', 'written', 1]]);
    const all = await archive();
    for (const text of ['day one answer', 'day two answer', 'day two later question', 'day two last answer']) expect(all).toContain(text);
  }, 120_000);

  test('a day keeps a moved reply while the write of the day it moved to fails', async () => {
    await resumedAfterScopedBackfill();
    await engine.executeRaw("CREATE OR REPLACE FUNCTION refuse_day_one() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.slug LIKE 'conversations/grok/2026-11-10/%' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$");
    await engine.executeRaw('CREATE TRIGGER refuse_day_one BEFORE INSERT ON pages FOR EACH ROW EXECUTE FUNCTION refuse_day_one()');
    try {
      expect((await run('2026-11-11T18:00:00Z')).days.map(d => [d.day, d.status]).sort()).toEqual([['2026-11-10', 'error'], ['2026-11-11', 'kept']]);
      expect(await page('2026-11-11')).toContain('day two answer');
    } finally {
      await engine.executeRaw('DROP TRIGGER refuse_day_one ON pages');
      await engine.executeRaw('DROP FUNCTION refuse_day_one()');
    }
    expect(await statuses('2026-11-11T19:00:00Z')).toEqual([['2026-11-10', 'written', 5], ['2026-11-11', 'written', 1]]);
  }, 120_000);

  /** The ledger rows as an earlier release wrote them: ids from role, session time and text, and no positions flag. */
  const asEarlierRelease = async (ids: string[][]) => {
    const [row] = await engine.executeRaw<{ key: string; value: string }>("SELECT key, value FROM config WHERE key LIKE 'transcripts.archive.ledger.%'");
    const { positions: _positions, ...value } = JSON.parse(row!.value) as Record<string, unknown>;
    const old = ids.map(parts => createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16));
    await engine.setConfig(row!.key, JSON.stringify({ ...value, ids: old, source: createHash('sha256').update([...old].sort().join(',')).digest('hex') }));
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
    expect((await readArchiveLedger(engine, 'conversations'))[0]).toMatchObject({ positions: true, messages: 4 });
  }, 120_000);

  test('a day an earlier release archived is kept when the log now holds fewer messages', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer') + user('second question'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    await asEarlierRelease([['user', '2026-11-10T10:00:00.000Z', 'first question'], ['assistant', '2026-11-10T10:00:00.000Z', 'first answer'], ['user', '2026-11-10T11:00:00.000Z', 'second question']]);
    writeFileSync(log, SYSTEM + user('after a reset'));
    touch('2026-11-10T13:00:00Z');
    expect(await statuses('2026-11-10T14:00:00Z')).toEqual([['2026-11-10', 'kept', 1]]);
    expect(await page('2026-11-10')).toContain('second question');
  }, 120_000);

  test('a log that lost messages keeps the archived page', async () => {
    writeFileSync(log, SYSTEM + user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    unlinkSync(log);
    writeFileSync(log, SYSTEM + user('a different start') + assistant('a different answer') + user('and more'));
    touch('2026-11-10T13:00:00Z');
    expect((await statuses('2026-11-10T14:00:00Z')).map(d => d[1])).toEqual(['kept']);
    expect(await page('2026-11-10')).toContain('first answer');
  }, 120_000);
});
