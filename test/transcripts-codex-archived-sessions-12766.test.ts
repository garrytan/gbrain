/**
 * #12766: Codex archives a thread by moving its rollout from `sessions/` to the
 * flat `archived_sessions/` beside it, unchanged. Discovery (status,
 * `ingest --all`, the conversation archive's file reader) must read both
 * folders, and a thread keeps its identity (session_meta.session_id) when it
 * moves, so it never becomes a second page.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { buildStatusRows, discoverTranscriptFiles } from '../src/core/transcripts/discover.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { archivedPages } from './helpers/transcript-archive.ts';
import type { HarnessRoot } from '../src/core/transcripts/detect.ts';

const FIXTURE = readFileSync(join(import.meta.dir, 'fixtures', 'transcripts', 'codex-rollout.jsonl'), 'utf8');

function rollout(sessionId: string, day: string): string {
  return FIXTURE.replaceAll('2026-08-02', day).replaceAll('codex-fixture-session-1', sessionId).replaceAll('"rollout-1"', `"${sessionId}"`);
}

const tmp = mkdtempSync(join(tmpdir(), 'codex-archived-12766-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function codexHome(name: string, seed: { live?: boolean; archived?: boolean }): { home: string; root: HarnessRoot; live: string; archived: string } {
  const home = join(tmp, name);
  const rootDir = join(home, 'sessions');
  const archivedDir = join(home, 'archived_sessions');
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(archivedDir, { recursive: true });
  const live = join(rootDir, '2026', '11', '10', 'rollout-2026-11-10T09-00-00-sess-live.jsonl');
  const archived = join(archivedDir, 'rollout-2026-11-09T09-00-00-sess-arch.jsonl');
  if (seed.live !== false) {
    mkdirSync(join(rootDir, '2026', '11', '10'), { recursive: true });
    writeFileSync(live, rollout('codex-session-live', '2026-11-10'));
  }
  if (seed.archived !== false) writeFileSync(archived, rollout('codex-session-arch', '2026-11-09'));
  return { home, root: { format: 'codex', root: rootDir, extension: '.jsonl' }, live, archived };
}

describe('#12766 discovery reads archived Codex rollouts', () => {
  test('discoverTranscriptFiles and buildStatusRows count the archived rollout beside sessions/', () => {
    const { root, live, archived } = codexHome('discover', {});
    const found = discoverTranscriptFiles([root]);
    expect(found.map(f => f.path).sort()).toEqual([archived, live].sort());
    expect(found.every(f => f.format === 'codex')).toBe(true);
    const rows = buildStatusRows(found, { byHarness: new Map(), pagesScanned: 0 }, [root]);
    expect(rows).toEqual([{ format: 'codex', found: 2, importedSessions: 0, gapFiles: 2 }]);
  });

  test('a home whose threads are all archived is not reported unavailable to the archive', () => {
    const { root, archived } = codexHome('archived-only', { live: false });
    const reader = fileReader(root);
    expect(reader.unavailable).toBeUndefined();
    expect(discoverTranscriptFiles([root]).map(f => f.path)).toEqual([archived]);
  });

  test('a symlinked archived_sessions directory is not followed', () => {
    const { home, root, live } = codexHome('symlinked', {});
    rmSync(join(home, 'archived_sessions'), { recursive: true, force: true });
    symlinkSync(join(tmp, 'discover', 'archived_sessions'), join(home, 'archived_sessions'));
    expect(discoverTranscriptFiles([root]).map(f => f.path)).toEqual([live]);
  });
});

describe('#12766 the archive reads, and keeps one page, across an archive move (pglite)', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  });

  const dayPages = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/codex/')).map(p => p.slug).sort();

  test('live then moved to archived_sessions, then moved back: one page per day throughout', async () => {
    const { root, live, archived } = codexHome('move', { live: true, archived: false });
    const now = new Date('2026-11-10T12:00:00Z');

    const first = await runTranscriptArchive(engine, { mode: 'run', readers: [fileReader(root)], now });
    expect(first.errors).toEqual([]);
    const before = await dayPages();
    expect(before.length).toBe(1);
    expect(before[0]).toContain('conversations/codex/2026-11-10/');

    renameSync(live, archived);
    const afterMove = await runTranscriptArchive(engine, { mode: 'run', readers: [fileReader(root)], now });
    expect(afterMove.errors).toEqual([]);
    expect(await dayPages()).toEqual(before);
    expect(afterMove.written).toBe(0);

    mkdirSync(join(live, '..'), { recursive: true });
    renameSync(archived, live);
    const afterReturn = await runTranscriptArchive(engine, { mode: 'run', readers: [fileReader(root)], now });
    expect(afterReturn.errors).toEqual([]);
    expect(await dayPages()).toEqual(before);
    expect(afterReturn.written).toBe(0);
  }, 60_000);

  test('backfill reads a thread that was archived before gbrain ever saw it', async () => {
    const { root } = codexHome('backfill', { live: false, archived: true });
    const result = await runTranscriptArchive(engine, {
      mode: 'backfill', from: '2026-11-01', to: '2026-11-10', readers: [fileReader(root)], now: new Date('2026-11-10T12:00:00Z'),
    });
    expect(result.errors).toEqual([]);
    const pages = await dayPages();
    expect(pages.length).toBe(1);
    expect(pages[0]).toContain('conversations/codex/2026-11-09/');
  }, 60_000);
});
