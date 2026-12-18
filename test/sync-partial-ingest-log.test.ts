/**
 * A classic `gbrain sync` stopped before it finished (`--timeout`, Ctrl-C) wrote no ingest_log row, and the sync that
 * resumes it skips the files the stopped run banked, so the pages imported before the stop were never named in the
 * ingest log: 300 notes stopped after 64 left one row, "Sync: +300 ~0 -0 R0", naming 236 pages. The import a full
 * sync runs (`runImport`) did the same: interrupted, it threw before its row. Both stopped runs now log their own row.
 * Hermetic PGLite, temp repo and GBRAIN_HOME. Synthetic data only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: every page a classic sync imports is named by an ingest_log row, also when the sync stops and resumes.
 *  - Regression: the partial-return path logs nothing while the resumed run skips the banked files.
 *  - Why existing coverage misses it: the partial-sync tests check the result and the checkpoint, not the ingest log.
 *  - Seam: none; the sync stops through its own abort signal, aborted from its onProgress callback once the first
 *    checkpoint flush banks files (GBRAIN_SYNC_CHECKPOINT_EVERY=4), as Ctrl-C or the --timeout timer would.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { runImport } from '../src/commands/import.ts';
import { withEnv } from './helpers/with-env.ts';

const GIT_ENV = { GIT_AUTHOR_NAME: 'lab', GIT_AUTHOR_EMAIL: 'lab@example.invalid', GIT_COMMITTER_NAME: 'lab', GIT_COMMITTER_EMAIL: 'lab@example.invalid' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV } });
const NOTES = Array.from({ length: 12 }, (_, i) => `notes/meeting-${String(i + 1).padStart(2, '0')}`);

describe('a classic sync that stops and resumes names every page it imported in the ingest log', () => {
  let engine: PGLiteEngine;
  const repo = mkdtempSync(join(tmpdir(), 'gbrain-sync-partial-log-'));
  const home = mkdtempSync(join(tmpdir(), 'gbrain-home-'));
  const sync = (extra: Record<string, unknown> = {}) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_CHECKPOINT_EVERY: '4' }, () =>
    performSync(engine, { sourceId: 'default', repoPath: repo, noPull: true, noEmbed: true, noExtract: true, ...extra }));
  const syncRows = async () => (await engine.getIngestLog({ limit: 50 })).filter(r => r.source_type === 'git_sync');
  const notesInBrain = async () => (await engine.executeRaw<{ slug: string }>(
    "SELECT slug FROM pages WHERE slug LIKE 'notes/meeting-%' AND deleted_at IS NULL ORDER BY slug")).map(r => r.slug);

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    git(repo, 'init', '-q', '.');
    mkdirSync(join(repo, 'notes'), { recursive: true });
    writeFileSync(join(repo, 'notes', 'readme.md'), '---\ntitle: Readme\n---\n# Readme\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');
    expect((await sync()).status).toBe('first_sync');
    for (const slug of NOTES) writeFileSync(join(repo, `${slug}.md`), `---\ntitle: ${slug}\n---\n# ${slug}\n\nBody.\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'twelve meetings');
  }, 120_000);
  afterAll(async () => {
    if (engine) await engine.disconnect();
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }, 60_000);

  test('the stopped run logs the pages it imported, and the resumed run the rest', async () => {
    const stop = new AbortController();
    const stopped = await sync({
      signal: stop.signal,
      onProgress: (p: { phase: string; bankedFiles?: number }) => { if (p.phase === 'import' && (p.bankedFiles ?? 0) >= 4) stop.abort(); },
    });
    expect(stopped).toMatchObject({ status: 'partial', reason: 'timeout' });
    const before = await notesInBrain();
    expect(before.length).toBeGreaterThanOrEqual(4);
    expect(before.length).toBeLessThan(NOTES.length);

    const afterStop = await syncRows();
    expect(afterStop).toHaveLength(1);
    expect(afterStop[0]!.summary).toBe(`Sync stopped (timeout) after ${before.length} files: +12 ~0 -0 R0 planned, ${before.length} chunks`);
    expect([...afterStop[0]!.pages_updated].sort()).toEqual(before);

    expect((await sync()).status).toBe('synced');
    const rows = await syncRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]!.summary).toStartWith('Sync: +12 ~0 -0 R0');
    const named = rows.flatMap(r => r.pages_updated);
    expect(named.length).toBe(NOTES.length);
    expect([...named].sort()).toEqual(NOTES);
  }, 120_000);
});

describe('an import stopped by its signal names the pages it imported, and the resumed import the rest', () => {
  let engine: PGLiteEngine;
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-import-stopped-'));
  const home = mkdtempSync(join(tmpdir(), 'gbrain-home-'));
  const directoryRows = async () => (await engine.getIngestLog({ limit: 50 })).filter(r => r.source_type === 'directory');

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    mkdirSync(join(dir, 'notes'), { recursive: true });
    for (const slug of NOTES) writeFileSync(join(dir, `${slug}.md`), `---\ntitle: ${slug}\n---\n# ${slug}\n\nBody.\n`);
  }, 120_000);
  afterAll(async () => {
    if (engine) await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }, 60_000);

  test('the stopped import logs its pages before it throws', async () => {
    const stop = new AbortController();
    let seen = 0;
    const err = await withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [dir, '--no-embed'], {
      signal: stop.signal,
      // Abort after the fourth file, as a full sync's --timeout or Ctrl-C would mid-walk.
      onFileResult: async () => { if (++seen === 4) stop.abort(); return undefined; },
    })).then(() => null, (e: unknown) => e as Error);
    expect(err?.name).toBe('ImportAbortError');
    const imported = (await engine.executeRaw<{ slug: string }>(
      "SELECT slug FROM pages WHERE slug LIKE 'notes/meeting-%' AND deleted_at IS NULL ORDER BY slug")).map(r => r.slug);
    expect(imported.length).toBeGreaterThanOrEqual(4);
    expect(imported.length).toBeLessThan(NOTES.length);

    const afterStop = await directoryRows();
    expect(afterStop).toHaveLength(1);
    expect(afterStop[0]!.summary).toBe(`Import stopped (interrupted): Imported ${imported.length} pages, 0 skipped, ${imported.length} chunks`);
    expect([...afterStop[0]!.pages_updated].sort()).toEqual(imported);

    const resumed = await withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [dir, '--no-embed']));
    expect(resumed.imported).toBe(NOTES.length - imported.length);
    const named = (await directoryRows()).flatMap(r => r.pages_updated);
    expect(named.length).toBe(NOTES.length);
    expect([...named].sort()).toEqual(NOTES);
  }, 120_000);
});
