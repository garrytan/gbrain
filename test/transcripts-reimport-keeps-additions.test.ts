/**
 * #13821: importing the same chat export again deleted what someone had written on its page: a note, a dated timeline
 * entry. Read back as a saved turn, a note under a message became the message's words. Both now stay and nobody is made to
 * say them: the note stands above the chat, the entry in the timeline. The conversation archive did the same to a day that
 * went on. Synthetic chats only. PGLite, and Postgres with DATABASE_URL; with and without a writer claim.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { materializedPage } from '../src/core/persistence/segmented-apply.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const base = mkdtempSync(join(tmpdir(), 'gbrain-additions-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const chatDir = join(base, 'codex');
mkdirSync(chatDir, { recursive: true });
const file = join(chatDir, 'rollout-2026-12-08T11-00-00-019a0000-0000-7000-8000-000000013821.jsonl');

const at = (minute: number) => `2026-12-08T11:${String(minute).padStart(2, '0')}:00.000Z`;
type Said = readonly [minute: number, role: 'user' | 'assistant', text: string];
const FIRST: Said[] = [[0, 'user', 'What can I still sow in August?'], [1, 'assistant', 'Lettuce and spinach.\n\nBoth like shade.'], [2, 'user', 'And in pots?'], [3, 'assistant', 'Radishes.']];
const MORE: Said[] = [...FIRST, [10, 'user', 'How deep?'], [11, 'assistant', 'One centimeter.']];
const NOTE = 'My own note: ask Alice about the lettuce.';
const SUMMARY = 'Bought the seeds';

function write(turns: readonly Said[]) {
  writeFileSync(file, [
    { timestamp: at(0), type: 'session_meta', payload: { id: '019a0000-0000-7000-8000-000000013821', timestamp: at(0), cwd: '/w', originator: 'codex_cli_rs', cli_version: '1', source: 'cli' } },
    ...turns.map(([minute, role, text]) => (role === 'user' ? { timestamp: at(minute), type: 'event_msg', payload: { type: 'user_message', message: text } }
      : { timestamp: at(minute), type: 'response_item', payload: { type: 'message', role, content: [{ type: 'output_text', text }] } })),
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
}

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
    home = mkdtempSync(join(tmpdir(), 'gbrain-additions-home-'));
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`);
    if (managed) await withEnv({ GBRAIN_HOME: home }, () => registerLocalWriter(engine, 'cli'));
    return () => rmSync(home, { recursive: true, force: true });
  });

  const local = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const context = (source: string) => makeContext(engine, { source, dry_run: false });
  const ingest = (turns: readonly Said[]) => local(async () => {
    write(turns);
    const { pages, sessionsErrored } = await runTranscriptsIngest(engine, { paths: [file], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt', ...(managed ? { context: await context('default') } : {}) });
    expect(sessionsErrored).toBe(0);
    return pages;
  });
  const archive = (hour: number, turns: readonly Said[]) => local(() => runTranscriptArchive(engine, {
    mode: 'run', now: new Date(`2026-12-08T${hour}:00:00Z`), makeContext: context,
    readers: [staticReader('codex', [conversation('codex', 'thread-13821', turns.map(([minute, role, text]): Turn => [role, at(minute), text]))])],
  }));
  const page = async (source: string) => {
    const [row] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = $1 AND type = 'conversation' AND deleted_at IS NULL AND slug NOT LIKE 'conversations/days/%'", [source]);
    const { compiled_truth: text, timeline } = await materializedPage(engine, (await engine.getPage(row!.slug, { sourceId: source }))!);
    return { slug: row!.slug, text: text ?? '', timeline: timeline ?? '' };
  };
  const call = (source: string, name: string, params: Record<string, unknown>) => local(async () => operationsByName[name]!.handler(await context(source), { source_id: source, ...params }));
  const annotate = async (source: string, text = NOTE) => {
    const { slug } = await page(source);
    await call(source, 'append_page', { slug, text: `\n${text}`, region: 'truth', request_id: randomUUID() });
    await call(source, 'add_timeline_entry', { slug, date: '2026-12-09', summary: SUMMARY });
    const now = await page(source);
    expect([now.text.includes(text), now.timeline.includes(SUMMARY)]).toEqual([true, true]);
  };
  /** The page holds the note and the entry once, above the chat and in the timeline, and the chat says exactly `turns`. */
  const holds = async (source: string, turns: readonly Said[], notes = [NOTE]) => {
    const { text, timeline } = await page(source);
    const [above, ...said] = text.split(/^\*\*(?:User|Assistant)\*\* \([^)]*\): /m).map(part => part.trim());
    expect({ above, said }).toEqual({ above: notes.join('\n\n'), said: turns.map(turn => turn[2]) });
    expect(timeline.split(SUMMARY).length - 1).toBe(1);
  };

  test('the same export again keeps a note and a dated entry, and a third time changes nothing', async () => {
    await ingest(FIRST);
    await annotate('default');
    expect(await ingest(FIRST)).toMatchObject({ imported: 1, errored: 0 });
    await holds('default', FIRST);
    const settled = await page('default');
    expect(await ingest(FIRST)).toMatchObject({ imported: 0, skipped: 1 });
    expect(await page('default')).toEqual(settled);
  }, 180_000);

  test('a longer export keeps them too, and a second note joins the first', async () => {
    await ingest(FIRST);
    await annotate('default');
    await ingest(MORE);
    await holds('default', MORE);
    await call('default', 'append_page', { slug: (await page('default')).slug, text: '\nA second note.', region: 'truth', request_id: randomUUID() });
    await ingest([...MORE, [20, 'user', 'Thanks.']]);
    await holds('default', [...MORE, [20, 'user', 'Thanks.']], [NOTE, 'A second note.']);
  }, 180_000);

  test('a note under a message that the chat file no longer holds is not made part of the message', async () => {
    await ingest(FIRST);
    await annotate('default');
    const shorter = MORE.slice(4);
    await ingest(shorter);
    await holds('default', MORE);
    await ingest(shorter);
    await holds('default', MORE);
  }, 180_000);

  test('a chat over 1 MiB keeps them', async () => {
    const long: Said[] = Array.from({ length: 30 }, (_, i): Said => [i, i % 2 ? 'assistant' : 'user', `Part ${i}. ${`word${i} `.repeat(7_000)}`.trim()]);
    await ingest(long);
    await annotate('default');
    await ingest([...long, [40, 'user', 'And then?']]);
    await holds('default', [...long, [40, 'user', 'And then?']]);
  }, 180_000);

  test('the conversation archive keeps them on a day that goes on, also when the chat was shortened', async () => {
    expect(await archive(12, FIRST)).toMatchObject({ written: 1, errors: [] });
    await annotate('conversations');
    expect(await archive(13, FIRST)).toMatchObject({ written: 0, errors: [] });
    expect(await archive(14, MORE)).toMatchObject({ written: 1, errors: [] });
    await holds('conversations', MORE);
    const last: Said[] = [[20, 'user', 'Thanks.']];
    expect(await archive(15, [...MORE.slice(4), ...last])).toMatchObject({ written: 1, errors: [] });
    await holds('conversations', [...MORE, ...last]);
    expect(await archive(16, [...MORE.slice(4), ...last])).toMatchObject({ written: 0, errors: [] });
  }, 180_000);
});
