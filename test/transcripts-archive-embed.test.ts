import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import {
  ARCHIVE_OPEN_DAY_HOLD_REASON,
  ARCHIVE_QUIET_MINUTES_KEY,
  ARCHIVE_TIMEZONE_KEY,
  runTranscriptArchive,
  setArchiveEnabled,
} from '../src/core/transcripts/archive.ts';
import { allowDeletedDay } from '../src/core/transcripts/archive-deleted.ts';
import { planPageEmbedding } from '../src/core/page-embedding-budget.ts';
import { conversation, staticReader } from './helpers/transcript-archive.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await setArchiveEnabled(engine, true);
});

const fakeEmbed = async (texts: string[]) => texts.map(() => new Float32Array(1536).fill(0.05));

async function holdStates(sourceId = 'conversations') {
  return engine.executeRaw<{ slug: string; state: string; reason: string | null }>(
    `SELECT p.slug, b.state, b.reason
     FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id
     WHERE p.source_id = $1 ORDER BY p.slug`,
    [sourceId],
  );
}

async function embeddedChunkCount(sourceId = 'conversations'): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n
     FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
     WHERE p.source_id = $1 AND cc.embedding IS NOT NULL`,
    [sourceId],
  );
  return Number(row?.n ?? 0);
}

describe('GST-5928: live-session archive embedding option & quiet_minutes=0', () => {
  test('default archive run preserves keyword-only + archive_open_day hold on active same-day sessions', async () => {
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-1', [
      ['user', '2026-12-08T10:00:00.000Z', 'We should ship widget-co v2 today.'],
      ['assistant', '2026-12-08T10:02:00.000Z', 'Ready to verify widget-co v2.'],
    ])])];

    const res = await runTranscriptArchive(engine, {
      mode: 'run',
      readers,
      now: new Date('2026-12-08T10:05:00.000Z'),
    });
    expect(res.written).toBe(1);
    expect(res.embedded).toBeUndefined();
    expect(await embeddedChunkCount()).toBe(0);
    const holds = await holdStates();
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ state: 'held', reason: ARCHIVE_OPEN_DAY_HOLD_REASON });
  }, 60_000);

  test('quiet_minutes=0 (config or option) immediately releases archive_open_day hold on same-day sessions', async () => {
    await engine.setConfig(ARCHIVE_QUIET_MINUTES_KEY, '0');
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-2', [
      ['user', '2026-12-08T10:00:00.000Z', 'Check acme-example status.'],
      ['assistant', '2026-12-08T10:01:00.000Z', 'acme-example is green.'],
    ])])];

    const res = await runTranscriptArchive(engine, {
      mode: 'run',
      readers,
      now: new Date('2026-12-08T10:02:00.000Z'),
    });
    expect(res.written).toBe(1);
    const holds = await holdStates();
    expect(holds.filter((h) => h.state === 'held')).toEqual([]);
  }, 60_000);

  test('embed: true on archive run releases open-day holds (written & unchanged) and embeds chunks immediately', async () => {
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-3', [
      ['user', '2026-12-08T10:00:00.000Z', 'Discuss fund-a strategy with alice-example.'],
      ['assistant', '2026-12-08T10:01:00.000Z', 'Captured fund-a strategy notes.'],
    ])])];

    // First run without embed leaves page held and unembedded.
    const first = await runTranscriptArchive(engine, {
      mode: 'run',
      readers,
      now: new Date('2026-12-08T10:05:00.000Z'),
    });
    expect(first.written).toBe(1);
    expect(await embeddedChunkCount()).toBe(0);
    expect((await holdStates()).some((h) => h.state === 'held' && h.reason === ARCHIVE_OPEN_DAY_HOLD_REASON)).toBe(true);

    // Second run on unchanged same-day session with embed: true releases the open-day hold and embeds it!
    const second = await runTranscriptArchive(engine, {
      mode: 'run',
      readers,
      now: new Date('2026-12-08T10:06:00.000Z'),
      embed: true,
      embedFn: fakeEmbed,
    });
    expect(second.unchanged).toBe(1);
    expect(second.embedded).toBeDefined();
    expect(second.embedded!.pages).toBeGreaterThanOrEqual(1);
    expect(second.embedded!.chunks).toBeGreaterThanOrEqual(1);
    expect((await holdStates()).filter((h) => h.state === 'held')).toEqual([]);
    expect(await embeddedChunkCount()).toBeGreaterThanOrEqual(1);
  }, 60_000);

  test('embed: true leaves a backfilled day held for approval and unembedded', async () => {
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-held', [
      ['user', '2026-12-08T10:00:00.000Z', 'Backfilled acme-example notes.'],
    ])])];
    await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', readers, now: new Date('2026-12-10T10:00:00.000Z') });
    const live = await runTranscriptArchive(engine, { mode: 'run', readers, now: new Date('2026-12-10T10:05:00.000Z'), embed: true, embedFn: fakeEmbed });
    expect(live.unchanged).toBe(1);
    expect(await holdStates()).toMatchObject([{ slug: 'conversations/days/2026-12-08', state: 'held', reason: 'archive_backfill' }, { state: 'held', reason: 'archive_backfill' }]);
    expect(await embeddedChunkCount()).toBe(0);
  }, 60_000);

  test('the page that lists a backfilled day is not embedded without approval, also when it is published before its hold is recorded', async () => {
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-index', [['user', '2026-12-08T10:00:00.000Z', 'Backfilled acme-example notes.']])])];
    await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', readers, now: new Date('2026-12-10T10:00:00.000Z') });
    await engine.executeRaw('DELETE FROM page_embedding_budget');
    const page = (await engine.getPage('conversations/days/2026-12-08', { sourceId: 'conversations' }))!;
    expect(await planPageEmbedding(engine, page, [{ chunk_index: 0, chunk_text: 'x' }])).toEqual({ kind: 'held', reason: 'archive_backfill' });
  }, 60_000);

  test('a catch-up rewrite of a day already open for embedding stays held when the run stops right after publishing it', async () => {
    const late = 'a turn the pass missed';
    const reader = (more: boolean) => [staticReader('codex', [conversation('codex', 'late', [['user', '2026-12-08T10:00:00.000Z', 'first question'], ...(more ? [['user', '2026-12-08T18:00:00.000Z', late] as ['user', string, string]] : [])], undefined, { origin: 'synthetic' })])];
    const day = async () => (await holdStates()).filter(h => h.slug.startsWith('conversations/codex/'));
    await runTranscriptArchive(engine, { mode: 'run', readers: reader(false), now: new Date('2026-12-08T10:05:00.000Z') });
    await runTranscriptArchive(engine, { mode: 'run', readers: reader(false), now: new Date('2026-12-09T09:00:00.000Z') });
    expect(await day()).toMatchObject([{ state: 'open' }]);
    const putRaw = spyOn(engine, 'putRawData').mockRejectedValue(new Error('synthetic stop'));
    try {
      await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', readers: reader(true), now: new Date('2026-12-20T00:00:00.000Z') }).catch(() => {});
    } finally { putRaw.mockRestore(); }
    expect((await engine.getPage((await day())[0]!.slug, { sourceId: 'conversations' }))!.compiled_truth).toContain(late);
    expect(await day()).toMatchObject([{ state: 'held', reason: 'archive_backfill' }]);
    // The same in a brain repository: the hold is there before the sync publishes the committed file.
    await engine.executeRaw("UPDATE page_embedding_budget SET state = 'open', reason = NULL");
    const root = mkdtempSync(join(tmpdir(), 'gbrain-archive-hold-'));
    try {
      mkdirSync(join(root, '.git'));
      await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'conversations'", [root]);
      let atSync: Awaited<ReturnType<typeof day>> = [];
      await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', now: new Date('2026-12-20T00:00:00.000Z'), commitPaths: async () => {}, syncSource: async () => { atSync = await day(); },
        readers: [staticReader('codex', [conversation('codex', 'late', [['user', '2026-12-08T10:00:00.000Z', 'first question'], ['user', '2026-12-08T18:00:00.000Z', late], ['user', '2026-12-08T19:00:00.000Z', 'and one more']])])] });
      expect(atSync).toMatchObject([{ state: 'held', reason: 'archive_backfill' }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  test('the list page of a backfilled day still waits for approval when a later ordinary run writes it', async () => {
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-index-later', [['user', '2026-12-08T10:00:00.000Z', 'Backfilled acme-example notes.']])])];
    const setConfig = engine.setConfig.bind(engine);
    const stop = spyOn(engine, 'setConfig').mockImplementation(async (key, value) => {
      await setConfig(key, value);
      if (key.startsWith('transcripts.archive.index_pending.')) throw new Error('synthetic stop');
    });
    try { await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', readers, now: new Date('2026-12-14T10:00:00.000Z') }).catch(() => {}); } finally { stop.mockRestore(); }
    expect(await engine.getPage('conversations/days/2026-12-08', { sourceId: 'conversations' })).toBeNull();
    await runTranscriptArchive(engine, { mode: 'run', readers, now: new Date('2026-12-15T10:00:00.000Z') });
    const page = (await engine.getPage('conversations/days/2026-12-08', { sourceId: 'conversations' }))!;
    expect(await planPageEmbedding(engine, page, [{ chunk_index: 0, chunk_text: 'x' }])).toEqual({ kind: 'held', reason: 'archive_backfill' });
    await engine.executeRaw('DELETE FROM page_embedding_budget');
    expect(await planPageEmbedding(engine, page, [{ chunk_index: 0, chunk_text: 'x' }])).toEqual({ kind: 'held', reason: 'archive_backfill' });
  }, 60_000);

  test('the list page of an older day an earlier release left unwritten waits for approval when an ordinary run writes it', async () => {
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-index-old', [['user', '2026-12-08T10:00:00.000Z', 'Backfilled acme-example notes.']])])];
    await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', readers, now: new Date('2026-12-14T10:00:00.000Z') });
    await engine.executeRaw("DELETE FROM pages WHERE slug = 'conversations/days/2026-12-08'");
    await engine.setConfig('transcripts.archive.index_pending.conversations', JSON.stringify(['2026-12-08']));
    await runTranscriptArchive(engine, { mode: 'run', readers, now: new Date('2026-12-15T10:00:00.000Z') });
    const page = (await engine.getPage('conversations/days/2026-12-08', { sourceId: 'conversations' }))!;
    expect(await planPageEmbedding(engine, page, [{ chunk_index: 0, chunk_text: 'x' }])).toEqual({ kind: 'held', reason: 'archive_backfill' });
  }, 60_000);

  for (const [mode, held] of [['backfill', true], ['run', false]] as const) test(`a list page a stopped ${mode} left unwritten ${held ? 'waits for approval' : 'needs no approval'} when the next run, whose window still has that day, writes it`, async () => {
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-index-window', [['user', '2026-12-08T10:00:00.000Z', 'Acme-example notes.']])])];
    const setConfig = engine.setConfig.bind(engine);
    const stop = spyOn(engine, 'setConfig').mockImplementation(async (key, value) => {
      if (!key.startsWith('transcripts.archive.index_pending.')) return setConfig(key, value);
      await setConfig(key, held ? JSON.stringify(['2026-12-08']) : value); // an earlier release stored the day alone
      throw new Error('synthetic stop');
    });
    try { await runTranscriptArchive(engine, { mode, ...(held ? { from: '2026-12-08' } : {}), readers, now: new Date('2026-12-09T10:00:00.000Z') }).catch(() => {}); } finally { stop.mockRestore(); }
    expect(await engine.getPage('conversations/days/2026-12-08', { sourceId: 'conversations' })).toBeNull();
    await runTranscriptArchive(engine, { mode: 'run', readers, now: new Date('2026-12-09T12:00:00.000Z') });
    const page = (await engine.getPage('conversations/days/2026-12-08', { sourceId: 'conversations' }))!;
    expect(await planPageEmbedding(engine, page, [{ chunk_index: 0, chunk_text: 'x' }])).toMatchObject(held ? { kind: 'held', reason: 'archive_backfill' } : { kind: 'unmetered' });
  }, 60_000);

  test('a deleted day already open for embedding stays held when a backfill brings it back', async () => {
    const reader = (more: boolean) => [staticReader('codex', [conversation('codex', 'back', [['user', '2026-12-08T10:00:00.000Z', 'first question'], ...(more ? [['user', '2026-12-08T18:00:00.000Z', 'a turn the pass missed'] as ['user', string, string]] : [])], undefined, { origin: 'synthetic' })])];
    for (const at of ['2026-12-08T10:05:00.000Z', '2026-12-09T09:00:00.000Z']) await runTranscriptArchive(engine, { mode: 'run', readers: reader(false), now: new Date(at) });
    const day = async () => (await holdStates()).filter(h => h.slug.startsWith('conversations/codex/'));
    expect(await day()).toMatchObject([{ state: 'open' }]);
    const { slug } = (await day())[0]!;
    await engine.softDeletePage(slug, { sourceId: 'conversations' });
    await allowDeletedDay(engine, 'conversations', slug);
    const stop = spyOn(engine, 'putRawData').mockRejectedValue(new Error('synthetic stop'));
    try { await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-08', readers: reader(true), now: new Date('2026-12-20T00:00:00.000Z') }).catch(() => {}); } finally { stop.mockRestore(); }
    const page = (await engine.getPage(slug, { sourceId: 'conversations' }))!;
    expect(page.compiled_truth).toContain('a turn the pass missed');
    expect(await planPageEmbedding(engine, page, [{ chunk_index: 0, chunk_text: 'x' }])).toEqual({ kind: 'held', reason: 'archive_backfill' });
  }, 60_000);

  test('embed: true respects embedding_disabled without failing the archive run', async () => {
    await engine.setConfig('embedding_disabled', 'true');
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-4', [
      ['user', '2026-12-08T10:00:00.000Z', 'Keyless brain message.'],
    ])])];

    const res = await runTranscriptArchive(engine, {
      mode: 'run',
      readers,
      now: new Date('2026-12-08T10:05:00.000Z'),
      embed: true,
    });
    expect(res.written).toBe(1);
    expect(res.errors).toEqual([]);
    expect(res.embedded).toEqual({ pages: 0, chunks: 0, skipped: 'embedding_disabled' });
    expect(await embeddedChunkCount()).toBe(0);
  }, 60_000);

  test('embed: true surfaces provider errors and abort in result.embedded and result.errors while preserving written archive pages', async () => {
    const readers = [staticReader('gemini-cli', [conversation('gemini-cli', 'gem-err', [
      ['user', '2026-12-08T10:00:00.000Z', 'Important note that must survive embed failure.'],
    ])])];
    const res = await runTranscriptArchive(engine, {
      mode: 'run',
      readers,
      now: new Date('2026-12-08T10:05:00.000Z'),
      embed: true,
      embedFn: async () => { throw new Error('provider 503'); },
    });
    expect(res.written).toBe(1);
    expect(res.embedded?.failed).toBeGreaterThan(0);
    expect(res.errors.some((e) => e.code === 'archive_embed_failed')).toBe(true);
  }, 60_000);

  test('CLI rejects --embed on backfill and rejects invalid --quiet-minutes', async () => {
    const { runTranscriptsArchive } = await import('../src/commands/transcripts-archive.ts');
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code}`);
    }) as never);
    const stderrSpy = spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    const stdoutSpy = spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    try {
      await expect(
        runTranscriptsArchive(engine, ['backfill', '--from', '2026-12-01', '--embed', '--json'], {}),
      ).rejects.toThrow('EXIT:2');
      await expect(
        runTranscriptsArchive(engine, ['run', '--quiet-minutes', '-5', '--json'], {}),
      ).rejects.toThrow('EXIT:2');
      await expect(
        runTranscriptsArchive(engine, ['run', '--quiet-minutes', '', '--json'], {}),
      ).rejects.toThrow('EXIT:2');
      await expect(
        runTranscriptsArchive(engine, ['run', '--quiet-minutes'], {}),
      ).rejects.toThrow('EXIT:2');
    } finally {
      exitSpy.mockRestore();
      stderrSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
  }, 60_000);
});
