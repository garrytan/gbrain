/**
 * The maintenance pass archives the forward window (today and the previous transcripts.archive.run_window_days days)
 * and, until it is done, a backfill of older days. Once that first backfill is done, a pass that follows a gap longer
 * than the window (no pass ran from Friday evening to Monday morning) must still finish the days in between: the
 * part of Friday written after the last Friday pass, and any whole day no pass ran on. A pass with no gap runs no
 * backfill. PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, setArchiveEnabled, type ArchiveReader } from '../src/core/transcripts/archive.ts';
import { ARCHIVE_BACKFILL_STATE_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';

const FRIDAY_MORNING: Turn[] = [
  ['user', '2026-11-13T10:00:00.000Z', 'friday morning question'],
  ['assistant', '2026-11-13T10:01:00.000Z', 'friday morning answer'],
];
const FRIDAY_EVENING: Turn[] = [
  ['user', '2026-11-13T20:00:00.000Z', 'friday evening question'],
  ['assistant', '2026-11-13T20:01:00.000Z', 'friday evening answer'],
];
const FRIDAY_NOON = new Date('2026-11-13T12:00:00Z');
const MONDAY_MORNING = new Date('2026-11-16T09:00:00Z');
const MONDAY_AFTERNOON = new Date('2026-11-16T16:00:00Z');

const codex = (turns: Turn[], key = 'codex-catch-up-friday'): ArchiveReader[] => [staticReader('codex', [conversation('codex', key, turns)])];
const pass = (engine: BrainEngine, now: Date, readers: ArchiveReader[], budgetMs?: number) =>
  runArchiveMaintenance(engine, { runner: 'test', now, readers, ...(budgetMs !== undefined ? { budgetMs } : {}) });
const dayPage = async (engine: BrainEngine, day: string) =>
  (await archivedPages(engine)).find(p => p.slug.startsWith('conversations/codex/' + day + '/'));

for (const backend of testBackends()) describe(`[${backend}] archive maintenance catches up after a gap`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;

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
      const version = await pg.getConfig('version');
      engine = pg;
      close = () => pg.disconnect();
      reset = async () => { await resetPgliteState(pg); if (version) await pg.setConfig('version', version); };
    }
  }, 180_000);

  afterAll(async () => { await close?.(); }, 120_000);

  beforeEach(async () => {
    await reset();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  });

  test('a day that left the window half-written (no pass from Friday noon to Monday) is finished by the next pass', async () => {
    const friday = await pass(engine, FRIDAY_NOON, codex(FRIDAY_MORNING));
    expect(friday.record).toMatchObject({ status: 'ok', written: 1, backfill: { done: true } });

    const monday = await pass(engine, MONDAY_MORNING, codex([...FRIDAY_MORNING, ...FRIDAY_EVENING]));
    expect(monday.record?.errors).toEqual([]);
    const page = await dayPage(engine, '2026-11-13');
    expect(page?.body).toContain('friday morning question');
    expect(page?.body).toContain('friday evening question');
    expect(page?.body).toContain('friday evening answer');
    const entry = (await readArchiveLedger(engine, 'conversations')).find(e => e.day === '2026-11-13');
    expect(entry).toMatchObject({ complete: true, messages: 4 });
  }, 120_000);

  test('a day no pass ran on is archived by the first pass after the gap', async () => {
    const tuesday = new Date('2026-11-10T09:00:00Z');
    const sessions = (upTo: string): ArchiveReader[] => [staticReader('codex', [
      conversation('codex', 'codex-catch-up-tue', [['user', '2026-11-10T08:00:00.000Z', 'tuesday session']]),
      conversation('codex', 'codex-catch-up-wed', [['user', '2026-11-11T15:00:00.000Z', 'wednesday session']]),
      conversation('codex', 'codex-catch-up-sat', [['user', '2026-11-14T08:00:00.000Z', 'saturday session']]),
    ].filter(c => c.session.messages[0]!.timestamp <= upTo))];
    expect((await pass(engine, tuesday, sessions('2026-11-10T09:00:00Z'))).record).toMatchObject({ written: 1, backfill: { done: true } });

    // The next pass is Saturday morning: its window is Thursday to Saturday, and Wednesday had a session.
    const saturday = await pass(engine, new Date('2026-11-14T09:00:00Z'), sessions('2026-11-14T09:00:00Z'));
    expect(saturday.record?.errors).toEqual([]);
    expect((await dayPage(engine, '2026-11-11'))?.body).toContain('wednesday session');
    expect((await dayPage(engine, '2026-11-14'))?.body).toContain('saturday session');
  }, 120_000);

  test('passes with no gap between them run no backfill once it is done', async () => {
    await pass(engine, FRIDAY_NOON, codex(FRIDAY_MORNING));
    const later = await pass(engine, new Date('2026-11-13T19:00:00Z'), codex(FRIDAY_MORNING));
    expect(later.record?.backfill).toBeUndefined();
    const saturday = await pass(engine, new Date('2026-11-14T09:00:00Z'), codex([...FRIDAY_MORNING, ...FRIDAY_EVENING]));
    expect(saturday.record?.backfill).toBeUndefined();
    expect((await dayPage(engine, '2026-11-13'))?.body).toContain('friday evening question');
  }, 120_000);

  test('a backfill state written before the catch-up existed starts it on the next pass, with no backfill then', async () => {
    await pass(engine, FRIDAY_NOON, codex(FRIDAY_MORNING));
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: FRIDAY_NOON.toISOString() }));
    const next = await pass(engine, MONDAY_MORNING, codex([...FRIDAY_MORNING, ...FRIDAY_EVENING]));
    expect(next.record?.backfill).toBeUndefined();
    expect(JSON.parse((await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY))!)).toEqual({ done: true, at: FRIDAY_NOON.toISOString(), through: '2026-11-16' });
  }, 120_000);

  test('a pass that stops at its deadline leaves the catch-up to the next pass', async () => {
    await pass(engine, FRIDAY_NOON, codex(FRIDAY_MORNING));
    const cut = await pass(engine, MONDAY_MORNING, codex([...FRIDAY_MORNING, ...FRIDAY_EVENING]), 0);
    expect(cut.record?.stopped_at_deadline).toBe(true);
    expect((await dayPage(engine, '2026-11-13'))?.body).not.toContain('friday evening question');

    const next = await pass(engine, MONDAY_AFTERNOON, codex([...FRIDAY_MORNING, ...FRIDAY_EVENING]));
    expect(next.record?.errors).toEqual([]);
    expect((await dayPage(engine, '2026-11-13'))?.body).toContain('friday evening question');
  }, 120_000);
});
