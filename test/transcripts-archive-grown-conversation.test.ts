/**
 * Finished archive days are checked again when their conversation has grown, after the days that were never archived and
 * without a paid call. Synthetic sessions; PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ARCHIVE_BACKFILL_CAP_KEY, ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { redactSession } from '../src/core/transcripts/render.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';

/** A conversation on one day, and the same one after it went on two days later. */
const talk = (day: number): { first: Turn[]; all: Turn[] } => {
  const first: Turn[] = [['user', `2026-02-${day}T10:00:00.000Z`, 'Order the paper cups.'], ['assistant', `2026-02-${day}T10:01:00.000Z`, 'I ordered 40 paper cups.']];
  return { first, all: [...first, ['user', `2026-02-${day + 2}T10:00:00.000Z`, 'They arrived.'], ['assistant', `2026-02-${day + 2}T10:01:00.000Z`, 'Noted.']] };
};
/** Stands in for text that reads differently once the whole conversation is known. */
const later = (s: ParsedSession) => redactSession(s.messages.length > 2 ? { ...s, messages: s.messages.map(m => ({ ...m, text: m.text.replace('paper', 'glass') })) } : s);

for (const backend of testBackends()) describe(`[${backend}] a conversation that has grown`, () => {
  let engine: BrainEngine;
  let close = async () => {};

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  }, 180_000);
  afterAll(() => close(), 120_000);

  const backfill = (key: string, turns: Turn[], redact = later) => runTranscriptArchive(engine, {
    mode: 'backfill', from: '2026-02-01', readers: [staticReader('claude-code', [conversation('claude-code', key, turns)])], now: new Date('2026-03-01T00:00:00Z'), redact,
  });
  const old = async () => (await engine.executeRaw(
    `SELECT p.slug FROM pages p LEFT JOIN content_chunks c ON c.page_id = p.id WHERE p.deleted_at IS NULL AND (p.compiled_truth LIKE '%paper%' OR c.chunk_text LIKE '%paper%')`)).length;

  test('has its earlier day checked on the next backfill, which then settles', async () => {
    const { first, all } = talk(10);
    expect(await backfill('grows', first)).toMatchObject({ written: 1 });
    expect(await old()).toBeGreaterThan(0);
    expect(await backfill('grows', first)).toMatchObject({ written: 0, unchanged: 1 });

    expect(await backfill('grows', all)).toMatchObject({ written: 2, errors: [] });
    expect(await old()).toBe(0);
    expect(await backfill('grows', all)).toMatchObject({ written: 0, unchanged: 2 });
  }, 120_000);

  test('a day whose text stays the same is checked once and keeps its page', async () => {
    const plain: Turn[] = [['user', '2026-02-14T10:00:00.000Z', 'Order the paper cups.']];
    const more: Turn[] = [...plain, ['user', '2026-02-15T10:00:00.000Z', 'They arrived.']];
    await backfill('plain', plain, redactSession);
    const page = async () => (await archivedPages(engine)).filter(p => p.slug.includes('/2026-02-14'));
    const before = await page();
    expect(await backfill('plain', more, redactSession)).toMatchObject({ written: 1, unchanged: 1 });
    expect(await page()).toEqual(before);
    const again = await backfill('plain', more, redactSession);
    expect(again).toMatchObject({ written: 0, unchanged: 2 });
    expect(again.days).toEqual([]);
  }, 120_000);

  for (const purge of [false, true]) test(`does not bring back an earlier day the user ${purge ? 'purged' : 'deleted'}`, async () => {
    const { first, all } = talk(purge ? 24 : 20);
    const key = purge ? 'purged' : 'deleted';
    const page = async () => (await archivedPages(engine)).map(p => p.slug).filter(slug => slug.startsWith(`conversations/claude-code/${first[0]![1].slice(0, 10)}/`));
    await backfill(key, first);
    const [slug] = await page();
    if (purge) await engine.deletePage(slug!, { sourceId: 'conversations' });
    else await engine.softDeletePage(slug!, { sourceId: 'conversations' });
    expect(await backfill(key, all)).toMatchObject({ written: 1, errors: [] });
    expect(await page()).toEqual([]);
  }, 120_000);

  test('days saved by an earlier release are checked after the days never archived, a capped number per run, with no paid call and no write', async () => {
    await engine.setConfig(ARCHIVE_BACKFILL_CAP_KEY, '3');
    const on = (n: number) => `2026-01-${String(n).padStart(2, '0')}`;
    const chats = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => conversation('codex', `upgraded-${from + i}`, [['user', `${on(from + i)}T09:00:00.000Z`, `Work on ${on(from + i)}.`]]));
    let paid = 0;
    const run = (convs: ReturnType<typeof chats>) => runTranscriptArchive(engine, {
      mode: 'backfill', from: on(1), to: on(31), readers: [staticReader('codex', convs)], now: new Date('2026-03-01T00:00:00Z'), embed: true, embedFn: async texts => { paid++; return texts.map(() => new Float32Array(1)); },
    });
    const days = (result: Awaited<ReturnType<typeof run>>, status: string) => result.days.filter(d => d.status === status).map(d => d.day).sort();
    const rows = () => engine.executeRaw(`SELECT p.slug, p.generation, p.updated_at, c.id, c.embedded_at FROM pages p LEFT JOIN content_chunks c ON c.page_id = p.id WHERE p.slug LIKE 'conversations/codex/%' ORDER BY p.slug, c.id`);
    const jobs = () => engine.executeRaw('SELECT count(*)::int AS n FROM minion_jobs');
    for (let i = 0; i < 2; i++) await run(chats(11, 15));
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'conversation')::text WHERE key LIKE 'transcripts.archive.ledger.%.codex.%'");
    const [before, queued] = [await rows(), await jobs()];

    const first = await run([...chats(1, 4), ...chats(11, 15)]);
    expect(days(first, 'written')).toEqual([2, 3, 4].map(on));
    expect(days(first, 'unchanged')).toEqual([13, 14, 15].map(on));
    expect(first.deferred_days).toEqual([1, 11, 12].map(on));
    const second = await run([...chats(1, 4), ...chats(11, 15)]);
    expect(days(second, 'written')).toEqual([on(1)]);
    expect(days(second, 'unchanged')).toEqual([11, 12].map(on));
    expect(second.deferred_days).toEqual([]);
    expect((await run([...chats(1, 4), ...chats(11, 15)])).days).toEqual([]);

    expect((await rows()).filter(row => before.some(b => b.slug === row.slug))).toEqual(before);
    expect(await jobs()).toEqual(queued);
    expect(paid).toBe(0);
  }, 120_000);

  test('a run past its time limit leaves the days to check for the next run', async () => {
    const at = (n: number) => conversation('codex', `late-${n}`, [['user', `2025-12-0${n}T09:00:00.000Z`, `Work on ${n}.`]]);
    const run = (convs: ReturnType<typeof at>[], deadlineAtMs?: number) => runTranscriptArchive(engine, { mode: 'backfill', from: '2025-12-01', to: '2025-12-09', readers: [staticReader('codex', convs)], now: new Date('2026-03-01T00:00:00Z'), deadlineAtMs });
    await run([at(1), at(2)]);
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'conversation')::text WHERE key LIKE 'transcripts.archive.ledger.%.codex.%'");
    const limited = await run([at(1), at(2), at(3)], 1);
    expect(limited).toMatchObject({ written: 1, stopped_at_deadline: true, deferred_days: ['2025-12-01', '2025-12-02'] });
    expect(await run([at(1), at(2), at(3)], 1)).toMatchObject({ stopped_at_deadline: true });
    await run([at(1), at(2), at(3)]);
    expect((await run([at(1), at(2), at(3)])).days).toEqual([]);
  }, 120_000);
});
