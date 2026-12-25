/**
 * A session file the conversation archive cannot read, or can read only in part, does not stop a run, but the run, the
 * archive status and doctor say how many there are: a harness deletes its own session files after a while. Claude Code
 * and Codex files have a limit only when transcripts.archive.max_bytes sets one below 50 MiB. Synthetic sessions in
 * sparse files, so nothing large is written. PGLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTranscriptArchiveFreshness } from '../src/commands/doctor/checks/transcript-archive.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ARCHIVE_MAINTENANCE_KEY } from '../src/core/transcripts/archive-maintenance.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { ARCHIVE_MAX_BYTES_KEY, ARCHIVE_TIMEZONE_KEY, archiveStatus, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import type { TranscriptFormat } from '../src/core/transcripts/types.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const OVER = 51 * 1024 * 1024;
let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await engine.setConfig('brain.audience', 'personal');
  await engine.setConfig(ARCHIVE_MAINTENANCE_KEY, JSON.stringify({ at: NOW.toISOString(), runner: 'serve', status: 'ok', written: 0, held: 0, errors: [] }));
  await engine.setConfig(ARCHIVE_MAX_BYTES_KEY, '40mb');
  await setArchiveEnabled(engine, true);
  dir = mkdtempSync(join(tmpdir(), 'archive-unread-'));
  return () => rmSync(dir, { recursive: true, force: true });
});

const LINES: Partial<Record<TranscriptFormat, (id: string, text: string) => unknown[]>> = {
  'claude-code': (id, text) => [{ type: 'user', sessionId: id, timestamp: '2026-11-10T08:00:00.000Z', message: { role: 'user', content: text } }],
  codex: (id, text) => [
    { timestamp: '2026-11-10T08:00:00.000Z', type: 'session_meta', payload: { id, timestamp: '2026-11-10T08:00:00.000Z', cwd: '/repo', cli_version: '0.154.0' } },
    { timestamp: '2026-11-10T08:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: text } },
  ],
};

/** A session file of `harness`; `bytes` makes it that large with a hole after its first lines. */
function session(harness: 'claude-code' | 'codex', id: string, opts: { bytes?: number; mtime?: string } = {}): void {
  mkdirSync(join(dir, harness), { recursive: true });
  const path = join(dir, harness, `rollout-${id}.jsonl`);
  writeFileSync(path, LINES[harness]!(id, `synthetic question of ${id}`).map(l => JSON.stringify(l) + '\n').join(''));
  if (opts.bytes) { truncateSync(path, opts.bytes); appendFileSync(path, '\n'); }
  utimesSync(path, new Date(), new Date(opts.mtime ?? NOW));
}
const reader = (harness: 'claude-code' | 'codex') => fileReader({ format: harness, root: join(dir, harness), extension: '.jsonl' });
const readers = () => [reader('claude-code'), reader('codex')];
const doctor = () => checkTranscriptArchiveFreshness(engine, { readers: readers(), nowMs: NOW.getTime() });

describe('session files the archive does not read completely', () => {
  test('are counted by the run, the status and doctor, also when they are older than the run looks back', async () => {
    session('claude-code', 'small');
    session('claude-code', 'long', { bytes: OVER });
    session('claude-code', 'long-and-old', { bytes: OVER, mtime: '2026-09-01T00:00:00Z' });
    session('codex', 'rollout-long', { bytes: OVER });

    const run = await runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: readers() });
    expect(run.written).toBe(2);
    expect(run.errors).toEqual([]);
    expect(run.unread).toEqual({ 'claude-code': { skipped: 2, cut: 0 }, codex: { skipped: 0, cut: 1 } });

    const status = await archiveStatus(engine, { readers: readers() });
    expect(status.harnesses.map(h => h.unread)).toEqual([{ skipped: 2, cut: 0 }, { skipped: 0, cut: 1 }]);

    const check = await doctor();
    expect(check.status).toBe('warn');
    expect(check.message).not.toContain('up to date');
    expect(check.message).toContain('claude-code: 2 sessions are missing or incomplete in the archive (2 could not be read;');
    expect(check.message).toContain('cleanupPeriodDays');
    expect(check.message).toContain('codex: 1 session is missing or incomplete in the archive (1 could be read only in part;');
  }, 60_000);

  test('are reported when they are all there is', async () => {
    session('claude-code', 'long', { bytes: OVER });
    const run = await runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: [reader('claude-code')] });
    expect(run.info).toEqual([]);
    const check = await checkTranscriptArchiveFreshness(engine, { readers: [reader('claude-code')], nowMs: NOW.getTime() });
    expect(check.status).toBe('warn');
    expect(check.message).toContain('claude-code: 1 session is missing or incomplete');
  }, 60_000);

  test('stop being reported once a run finds none', async () => {
    session('claude-code', 'small');
    session('claude-code', 'long', { bytes: OVER });
    await runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: [reader('claude-code')] });
    rmSync(join(dir, 'claude-code', 'rollout-long.jsonl'));
    const run = await runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: [reader('claude-code')] });
    expect(run.unread).toBeUndefined();
    const check = await checkTranscriptArchiveFreshness(engine, { readers: [reader('claude-code')], nowMs: NOW.getTime() });
    expect(check.status).toBe('ok');
    expect(check.message).toContain('up to date');
  }, 60_000);

  test('are reported for a harness whose files are read whole, over 50 MiB without any setting', async () => {
    await engine.executeRaw('DELETE FROM config WHERE key = $1', [ARCHIVE_MAX_BYTES_KEY]);
    mkdirSync(join(dir, 'openclaw'));
    const path = join(dir, 'openclaw', 'long.jsonl');
    writeFileSync(path, JSON.stringify({ type: 'session', version: 3, id: 'long', timestamp: '2026-11-10T08:00:00.000Z', cwd: '/repo' }) + '\n');
    truncateSync(path, OVER);
    const openclaw = [fileReader({ format: 'openclaw', root: join(dir, 'openclaw'), extension: '.jsonl' })];
    const run = await runTranscriptArchive(engine, { mode: 'run', now: new Date(), readers: openclaw });
    expect(run.unread).toEqual({ openclaw: { skipped: 1, cut: 0 } });
    const check = await checkTranscriptArchiveFreshness(engine, { readers: openclaw, nowMs: Date.now() });
    expect(check.message).toContain('openclaw: 1 session is missing or incomplete in the archive (1 could not be read; a session file over 50 MiB is not read completely)');
  }, 60_000);
});
