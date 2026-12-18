/**
 * `notes/project-plan.md` holds the page `notes/project-plan`; a later `notes/Project Plan.md` maps to the same slug and
 * is skipped as a slug collision ("Rename one file to import both"). No later Git delta names the skipped file, so when
 * the holder was deleted or renamed, classic incremental sync never imported it: the brain had no page for a file in
 * the tree and every later sync answered `up_to_date`, until a `sync --full`. A run that frees a slug now imports the
 * pinned tree's files that map to it, as a full sync and a managed sync do.
 */

import { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';

const SOURCE_ID = 'collision-heir';
let engine: PGLiteEngine;
/** A second brain that imports the same tree with one full sync (reset before each use). */
let fresh: PGLiteEngine;
let repoPath: string;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' });
}

function commit(message: string): void {
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

const sync = (target: PGLiteEngine, extra: Record<string, unknown> = {}) =>
  performSync(target, { repoPath, sourceId: SOURCE_ID, noPull: true, noEmbed: true, noExtract: true, ...extra });

async function pages(target: PGLiteEngine): Promise<Record<string, string>> {
  const rows = await target.executeRaw<{ slug: string; source_path: string; body: string }>(
    'SELECT slug, source_path, compiled_truth AS body FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [SOURCE_ID]);
  return Object.fromEntries(rows.map(row => [row.slug, `${row.source_path}: ${row.body.split('\n').pop()}`]));
}

async function freshPages(): Promise<Record<string, string>> {
  await resetPgliteState(fresh);
  await runSources(fresh, ['add', SOURCE_ID, '--no-federated']);
  await sync(fresh);
  return await pages(fresh);
}

describe('classic sync: a file skipped as a slug collision takes the slug once it is free', () => {
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    fresh = new PGLiteEngine();
    await fresh.connect({});
    await fresh.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
    await fresh.disconnect();
  }, 60_000);

  beforeEach(async () => {
    await resetPgliteState(engine);
    await runSources(engine, ['add', SOURCE_ID, '--no-federated']);
    repoPath = mkdtempSync(join(tmpdir(), 'gbrain-collision-heir-'));
    git('init', '-q');
    git('config', 'user.email', 'writer@example.invalid');
    git('config', 'user.name', 'Example Writer');
    mkdirSync(join(repoPath, 'notes'), { recursive: true });
    writeFileSync(join(repoPath, 'notes/project-plan.md'), '# Project plan\n\nThe first file.\n');
    commit('first');
    expect((await sync(engine)).status).toBe('first_sync');
    writeFileSync(join(repoPath, 'notes/Project Plan.md'), '# Project plan, again\n\nThe second file.\n');
    commit('second');
    await sync(engine);
    expect(await pages(engine)).toEqual({ 'notes/project-plan': 'notes/project-plan.md: The first file.' });
  }, 120_000);

  afterEach(async () => {
    if (repoPath) rmSync(repoPath, { recursive: true, force: true });
  }, 60_000);

  test('the file that held the slug is deleted', async () => {
    git('rm', '-q', 'notes/project-plan.md');
    git('commit', '-q', '-m', 'delete the first');

    expect((await sync(engine)).status).toBe('synced');
    expect(await pages(engine)).toEqual({ 'notes/project-plan': 'notes/Project Plan.md: The second file.' });
    expect(await pages(engine)).toEqual(await freshPages());
    expect((await sync(engine)).status).toBe('up_to_date');
  }, 120_000);

  test('the file that held the slug is renamed', async () => {
    git('mv', 'notes/project-plan.md', 'notes/old-plan.md');
    git('commit', '-q', '-m', 'rename the first');

    await sync(engine);
    expect(await pages(engine)).toEqual({
      'notes/old-plan': 'notes/old-plan.md: The first file.',
      'notes/project-plan': 'notes/Project Plan.md: The second file.',
    });
    expect(await pages(engine)).toEqual(await freshPages());
  }, 120_000);

  test('deleting the skipped file leaves the page that holds the slug as it is', async () => {
    git('rm', '-q', 'notes/Project Plan.md');
    git('commit', '-q', '-m', 'delete the second');

    await sync(engine);
    expect(await pages(engine)).toEqual({ 'notes/project-plan': 'notes/project-plan.md: The first file.' });
    expect((await sync(engine)).status).toBe('up_to_date');
  }, 120_000);
});
