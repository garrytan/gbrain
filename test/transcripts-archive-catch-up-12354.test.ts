/**
 * #12354: once its first backfill was done, a maintenance pass archived only its forward window (today and the previous
 * transcripts.archive.run_window_days days). When passes were further apart than that, the days between them stayed
 * half-written or unwritten for good, while doctor reported the archive up to date. The backfill state now records how
 * far complete passes reached and the next pass catches up from there; a brain with the earlier state catches up once
 * from the day its backfill finished. PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { hostname } from 'node:os';
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { checkTranscriptArchiveFreshness } from '../src/commands/doctor/checks/transcript-archive.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { ARCHIVE_TIMEZONE_KEY, ARCHIVE_BACKFILL_CAP_KEY, readArchiveLedger, setArchiveEnabled, type ArchiveReader } from '../src/core/transcripts/archive.ts';
import { ARCHIVE_BACKFILL_STATE_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, openTranscriptEngine, staticReader, type Turn } from './helpers/transcript-archive.ts';

const MORNING: Turn[] = [['user', '2026-11-13T10:00:00.000Z', 'friday morning question'], ['assistant', '2026-11-13T10:01:00.000Z', 'friday morning answer']];
const EVENING: Turn[] = [['user', '2026-11-13T20:00:00.000Z', 'friday evening question'], ['assistant', '2026-11-13T20:01:00.000Z', 'friday evening answer']];
const FRIDAY = new Date('2026-11-13T12:00:00Z');
const MONDAY = new Date('2026-11-16T09:00:00Z');
const MONDAY_LATER = new Date('2026-11-16T16:00:00Z');
const friday = (turns: Turn[]): ArchiveReader[] => [staticReader('codex', [conversation('codex', 'codex-friday', turns)])];
const daily = (days: string[]): ArchiveReader[] => [staticReader('codex', days.map(d => conversation('codex', 'codex-' + d, [['user', d + 'T08:00:00.000Z', 'session of ' + d]])))];

for (const backend of testBackends()) describe(`[${backend}] archive maintenance after a gap between passes`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;

  beforeAll(async () => { ({ engine, close, reset } = await openTranscriptEngine(backend)); }, 180_000);
  afterAll(async () => { await close?.(); }, 120_000);
  beforeEach(async () => {
    await reset();
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  });

  const pass = async (now: Date | string, readers: ArchiveReader[], budgetMs?: number) =>
    (await runArchiveMaintenance(engine, { runner: 'test', now: new Date(now), readers, ...(budgetMs !== undefined ? { budgetMs } : {}) })).record!;
  const archivedDays = async () => (await readArchiveLedger(engine, 'conversations')).filter(e => e.hash).map(e => e.day).sort();
  const fridayPage = async () => (await archivedPages(engine)).find(p => p.slug.startsWith('conversations/codex/2026-11-13/'))?.body ?? '';
  const state = async () => JSON.parse((await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY))!) as Record<string, unknown>;

  test('a day an earlier pass left half-written is finished by the first pass after the gap', async () => {
    expect(await pass(FRIDAY, friday(MORNING))).toMatchObject({ status: 'ok', written: 1, backfill: { done: true } });
    expect(await pass(MONDAY, friday([...MORNING, ...EVENING]))).toMatchObject({ status: 'ok', errors: [] });
    expect(await fridayPage()).toContain('friday evening answer');
    expect((await readArchiveLedger(engine, 'conversations'))[0]).toMatchObject({ day: '2026-11-13', complete: true, messages: 4 });
    expect((await checkTranscriptArchiveFreshness(engine, { readers: friday([...MORNING, ...EVENING]), nowMs: MONDAY.getTime() })).status).toBe('ok');
  }, 120_000);

  test('late turns wait for the embedding approval even when the run stops right after it publishes them', async () => {
    await pass(FRIDAY, friday(MORNING));
    const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug LIKE 'conversations/codex/2026-11-13/%'");
    const budget = async () => (await engine.executeRaw<{ state: string; reason: string | null }>('SELECT state, reason FROM page_embedding_budget WHERE page_id = $1', [page!.id]))[0];
    await engine.executeRaw("UPDATE page_embedding_budget SET state = 'open', reason = NULL WHERE page_id = $1", [page!.id]);
    const late = conversation('codex', 'codex-friday', [...MORNING, ...EVENING], undefined, { cwd: '/w' });
    const failing = spyOn(engine, 'putRawData').mockRejectedValueOnce(new Error('connection lost'));
    try { await pass(MONDAY, [staticReader('codex', [late])]); } finally { failing.mockRestore(); }
    expect(await fridayPage()).toContain('friday evening answer');
    expect(await budget()).toEqual({ state: 'held', reason: 'archive_backfill' });
  }, 120_000);

  test('a day no pass ran on is archived by the first pass after the gap', async () => {
    await pass('2026-11-10T09:00:00Z', daily(['2026-11-10']));
    await pass('2026-11-14T09:00:00Z', daily(['2026-11-10', '2026-11-11', '2026-11-14']));
    expect(await archivedDays()).toEqual(['2026-11-10', '2026-11-11', '2026-11-14']);
  }, 120_000);

  test('a brain whose backfill finished before this fix catches up once, from the day it finished', async () => {
    await pass('2026-11-02T09:00:00Z', daily(['2026-11-02']));
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-11-02T09:00:00.000Z' }));
    const sessions = daily(['2026-11-02', '2026-11-05', '2026-11-08', '2026-11-16']);
    // November 2 was still open when it was archived, so it is finished too.
    expect((await pass(MONDAY, sessions)).backfill).toMatchObject({ written: 3, done: true });
    expect(await archivedDays()).toEqual(['2026-11-02', '2026-11-05', '2026-11-08', '2026-11-16']);
    expect(await state()).toEqual({ done: true, at: '2026-11-02T09:00:00.000Z', through: '2026-11-16', long_files: [hostname()], long_messages: [hostname()] });
    expect((await pass(MONDAY_LATER, sessions)).backfill).toBeUndefined();
  }, 120_000);

  test('passes closer together than the window run no backfill', async () => {
    await pass(FRIDAY, friday(MORNING));
    expect((await pass('2026-11-15T12:00:00Z', friday([...MORNING, ...EVENING]))).backfill).toBeUndefined();
    expect(await fridayPage()).toContain('friday evening answer');
  }, 120_000);

  test('a catch-up larger than one capped run goes on over the next passes', async () => {
    await engine.setConfig(ARCHIVE_BACKFILL_CAP_KEY, '2');
    await pass('2026-11-02T09:00:00Z', daily(['2026-11-02']));
    const days = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'];
    expect((await pass(MONDAY, daily(days))).backfill).toMatchObject({ written: 2, done: false });
    expect((await state()).through).toBe('2026-11-02');
    expect((await checkTranscriptArchiveFreshness(engine, { nowMs: MONDAY.getTime() })).message).toContain('4 older day(s) still to archive');
    expect((await pass(MONDAY_LATER, daily(days))).backfill).toMatchObject({ written: 2, done: false });
    expect((await pass('2026-11-17T09:00:00Z', daily(days))).backfill).toMatchObject({ written: 2, done: true });
    expect(await archivedDays()).toEqual(days);
  }, 120_000);

  test('a pass that stops at its deadline leaves the catch-up to the next pass', async () => {
    await pass(FRIDAY, friday(MORNING));
    expect((await pass(MONDAY, friday([...MORNING, ...EVENING]), 0)).stopped_at_deadline).toBe(true);
    expect((await state()).through).toBe('2026-11-13');
    await pass(MONDAY_LATER, friday([...MORNING, ...EVENING]));
    expect(await fridayPage()).toContain('friday evening answer');
  }, 120_000);

  test('days a failing reader left out of the window are archived once it reads again', async () => {
    await pass('2026-11-10T09:00:00Z', daily(['2026-11-10']));
    const broken: ArchiveReader[] = [{ harness: 'codex', name: 'codex', list: async () => { throw new Error('store is locked'); } }];
    expect((await pass('2026-11-12T09:00:00Z', broken)).errors).toHaveLength(1);
    expect((await state()).through).toBe('2026-11-10');
    await pass('2026-11-16T09:00:00Z', daily(['2026-11-10', '2026-11-12', '2026-11-16']));
    expect(await archivedDays()).toEqual(['2026-11-10', '2026-11-12', '2026-11-16']);
  }, 120_000);

  test('a reader that fails only during the first forward run leaves its whole window to a later pass', async () => {
    let calls = 0;
    const flaky: ArchiveReader[] = [{ harness: 'codex', name: 'codex', list: async () => {
      if (calls++ === 0) throw new Error('store is locked');
      return [];
    } }];
    await pass('2026-11-10T09:00:00Z', flaky);
    expect((await state()).through).toBe('2026-11-08');
    await pass(MONDAY, daily(['2026-11-08', '2026-11-16']));
    expect(await archivedDays()).toEqual(['2026-11-08', '2026-11-16']);
  }, 120_000);

  test('a reach recorded by a clock that was ahead does not hide a gap', async () => {
    await pass('2026-11-02T09:00:00Z', daily(['2026-11-02']));
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-11-02T09:00:00.000Z', through: '2027-11-02' }));
    await pass(MONDAY, daily(['2026-11-02', '2026-11-05']));
    expect(await archivedDays()).toEqual(['2026-11-02', '2026-11-05']);
    expect((await state()).through).toBe('2026-11-16');
  }, 120_000);

  test('an archive switched off between the two runs of a pass leaves the gap to a later pass', async () => {
    await pass('2026-11-02T09:00:00Z', daily(['2026-11-02']));
    const { runTranscriptArchive } = await import('../src/core/transcripts/archive.ts');
    for (const off of ['run', 'backfill']) {
      const record = (await runArchiveMaintenance(engine, { runner: 'test', now: off === 'run' ? new Date('2026-11-15T09:00:00Z') : MONDAY, readers: daily(['2026-11-02', '2026-11-05']), run: async (e, opts) => {
        if (opts.mode !== off) return runTranscriptArchive(e, opts);
        await setArchiveEnabled(e, false);
        try { return await runTranscriptArchive(e, opts); } finally { await setArchiveEnabled(e, true); }
      } })).record!;
      expect(record.errors).toEqual([]);
      expect((await state()).through).toBe('2026-11-02');
    }
    await pass(MONDAY_LATER, daily(['2026-11-02', '2026-11-05']));
    expect(await archivedDays()).toEqual(['2026-11-02', '2026-11-05']);
  }, 120_000);

  test('a first backfill finished by a clock that was ahead does not hide a gap', async () => {
    await pass('2026-11-02T09:00:00Z', daily(['2026-11-02']));
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2027-11-02T09:00:00.000Z', through: '2027-11-02' }));
    await pass(MONDAY, daily(['2026-11-02', '2026-11-05']));
    expect(await archivedDays()).toEqual(['2026-11-02', '2026-11-05']);
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-11-17T09:00:00.000Z', through: '2026-11-17' }));
    await pass(MONDAY_LATER, daily(['2026-11-02', '2026-11-05', '2026-11-08']));
    expect(await archivedDays()).toEqual(['2026-11-02', '2026-11-05', '2026-11-08']);
  }, 120_000);
});
