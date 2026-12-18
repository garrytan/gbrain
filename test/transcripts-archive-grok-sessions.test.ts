/**
 * Grok's chat_history.jsonl records no time per message: every message takes the session's start time from
 * summary.json, the last one its last-active time, and a session with no summary.json yet (still running) takes the
 * log file's mtime. The conversation archive identifies a message by role, time and text, so for Grok those ids moved
 * as the session grew and were shared by messages that repeat a text. Pinned here, with Grok session folders read by
 * the archive's own file reader: a session archived while running or resumed later keeps growing on its day page, a
 * repeated reply is archived each time, a day written before message positions keeps growing too, and a day whose log
 * lost messages is still kept as written. PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';

const SESSION = '0d4f6c1e-1b2a-4c3d-9e8f-0123456789ab';
const line = (o: unknown) => JSON.stringify(o) + '\n';
const user = (text: string) => line({ type: 'user', content: [{ type: 'text', text }] });
const assistant = (text: string) => line({ type: 'assistant', content: text });
const at = (iso: string) => new Date(iso);

for (const backend of testBackends()) describe(`[${backend}] conversation archive of Grok sessions`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let home: string;
  let sessions: string;
  let log: string;
  let dir: string;

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      reset = async () => {
        await truncateCascade(engine, ['sources']);
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
        await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'transcripts.archive.%'`);
      };
    } else {
      const pg = new PGLiteEngine();
      await pg.connect({ engine: 'pglite' } as never);
      await pg.initSchema();
      engine = pg;
      close = () => pg.disconnect();
      reset = () => resetPgliteState(pg);
    }
  }, 180_000);

  afterAll(async () => { await close?.(); }, 120_000);

  beforeEach(async () => {
    await reset();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    home = mkdtempSync(join(tmpdir(), 'gbrain-grok-archive-'));
    sessions = join(home, 'sessions');
    dir = join(sessions, encodeURIComponent('/home/alice-example/project'), SESSION);
    mkdirSync(dir, { recursive: true });
    log = join(dir, 'chat_history.jsonl');
    return () => rmSync(home, { recursive: true, force: true });
  });

  const summary = (createdAt: string, lastActiveAt: string) => writeFileSync(join(dir, 'summary.json'), JSON.stringify({
    info: { id: SESSION, cwd: '/home/alice-example/project' }, created_at: createdAt, last_active_at: lastActiveAt, generated_title: 'grok archive example',
  }));
  const touch = (iso: string) => utimesSync(log, at(iso), at(iso));
  const run = (now: string) => runTranscriptArchive(engine, {
    mode: 'run', now: at(now), readers: fileArchiveReaders([{ format: 'grok', root: sessions, extension: '.jsonl' }]).filter(r => r.harness === 'grok'),
  });
  const grokDay = async (day: string) => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/grok/' + day + '/'));

  test('a session archived while it was still running (no summary.json) keeps growing on its day page', async () => {
    writeFileSync(log, line({ type: 'system', content: 'system prompt' }) + user('first question') + assistant('first answer'));
    touch('2026-11-10T11:00:00Z');
    expect((await run('2026-11-10T12:00:00Z')).days.map(d => d.status)).toEqual(['written']);

    appendFileSync(log, user('second question') + assistant('second answer'));
    touch('2026-11-10T13:00:00Z');
    const second = await run('2026-11-10T14:00:00Z');
    expect(second.errors).toEqual([]);
    expect(second.days.map(d => [d.day, d.status, d.messages])).toEqual([['2026-11-10', 'written', 4]]);
    const [page] = await grokDay('2026-11-10');
    for (const text of ['first question', 'first answer', 'second question', 'second answer']) expect(page?.body).toContain(text);
  }, 120_000);

  test('a finished session resumed the same day keeps growing on its day page', async () => {
    writeFileSync(log, line({ type: 'system', content: 'system prompt' }) + user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    expect((await run('2026-11-10T12:00:00Z')).days.map(d => d.status)).toEqual(['written']);

    appendFileSync(log, user('one more thing') + assistant('here it is'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T13:00:00Z');
    const second = await run('2026-11-10T14:00:00Z');
    expect(second.days.map(d => [d.status, d.messages])).toEqual([['written', 4]]);
    const [page] = await grokDay('2026-11-10');
    expect(page?.body).toContain('one more thing');
    expect(page?.body).toContain('here it is');
  }, 120_000);

  test('a reply the user gives twice is archived twice', async () => {
    writeFileSync(log, line({ type: 'system', content: 'system prompt' }) + user('can you migrate the table') + assistant('Run the migration now?')
      + user('yes') + assistant('Migrated. Deploy as well?') + user('yes') + assistant('Deployed.'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    const result = await run('2026-11-10T12:00:00Z');
    expect(result.days.map(d => d.messages)).toEqual([6]);
    const [page] = await grokDay('2026-11-10');
    expect(page?.body.match(/\*\*User\*\* \([^)]*\): yes$/gm)?.length).toBe(2);
    expect(page?.body.indexOf('Deploy as well?')).toBeLessThan(page!.body.lastIndexOf(': yes'));
  }, 120_000);

  test('a day archived before messages carried positions keeps growing', async () => {
    writeFileSync(log, line({ type: 'system', content: 'system prompt' }) + user('first question') + assistant('first answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    // The ledger row as an earlier release wrote it: ids from role, session-level time and text, no positions flag.
    const key = (await engine.executeRaw<{ key: string; value: string }>("SELECT key, value FROM config WHERE key LIKE 'transcripts.archive.ledger.%'"))[0]!;
    const id = (role: string, ts: string, text: string) => createHash('sha256').update(role + '\u0000' + ts + '\u0000' + text).digest('hex').slice(0, 16);
    const { positions: _positions, ...earlier } = JSON.parse(key.value) as Record<string, unknown>;
    await engine.setConfig(key.key, JSON.stringify({ ...earlier, ids: [id('user', '2026-11-10T10:00:00.000Z', 'first question'), id('assistant', '2026-11-10T11:00:00.000Z', 'first answer')] }));

    appendFileSync(log, user('one more thing') + assistant('here it is'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T13:00:00Z');
    const second = await run('2026-11-10T14:00:00Z');
    expect(second.days.map(d => d.status)).toEqual(['written']);
    expect((await grokDay('2026-11-10'))[0]?.body).toContain('here it is');
    expect((await readArchiveLedger(engine, 'conversations'))[0]).toMatchObject({ positions: true, messages: 4 });
  }, 120_000);

  test('a day whose log lost messages is still kept as it was written', async () => {
    writeFileSync(log, line({ type: 'system', content: 'system prompt' }) + user('first question') + assistant('first answer') + user('second question') + assistant('second answer'));
    summary('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z');
    await run('2026-11-10T12:00:00Z');
    const before = await grokDay('2026-11-10');

    writeFileSync(log, line({ type: 'system', content: 'system prompt' }) + user('a different start') + assistant('a different answer'));
    const second = await run('2026-11-10T14:00:00Z');
    expect(second.days.map(d => d.status)).toEqual(['kept']);
    expect(await grokDay('2026-11-10')).toEqual(before);
  }, 120_000);
});
