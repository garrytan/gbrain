/**
 * Two classic sources in one Git repository, each synced from its own folder (`wiki/`, `notes/`), so their slugs are
 * source-relative (#4342 'source-root' mode). A file moved from `wiki/` into `notes/` reaches the notes source as a
 * Git rename whose from-path (`wiki/a.md`) lies outside its scope. That from-path names no page of the notes source,
 * so the move is an add there. Before, the rename lane looked the Git-root path up as a source-relative one: a notes
 * page at `notes/wiki/a.md` (source path `wiki/a.md`) was renamed to the new slug and given the moved file's text,
 * though its own file had not changed, and only a later `sync --full` brought it back, as a new page.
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

let engine: PGLiteEngine;
let repoPath: string;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' });
}

function write(path: string, text: string): void {
  mkdirSync(join(repoPath, path, '..'), { recursive: true });
  writeFileSync(join(repoPath, path), text);
}

const syncSource = (sourceId: string, folder: string) =>
  performSync(engine, { repoPath: join(repoPath, folder), sourceId, noPull: true, noEmbed: true, noExtract: true });

interface PageRow { slug: string; source_path: string; body: string; id: number }

async function livePages(sourceId: string): Promise<PageRow[]> {
  return engine.executeRaw<PageRow>(
    `SELECT slug, source_path, compiled_truth AS body, id FROM pages
      WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug`, [sourceId]);
}

describe('classic sync: a rename into a source from outside its folder is an add there', () => {
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  }, 60_000);

  beforeEach(async () => {
    await resetPgliteState(engine);
    await runSources(engine, ['add', 'wiki-src', '--no-federated']);
    await runSources(engine, ['add', 'notes-src', '--no-federated']);
    repoPath = mkdtempSync(join(tmpdir(), 'gbrain-rename-entering-scope-'));
    git('init', '-q');
    git('config', 'user.email', 'writer@example.invalid');
    git('config', 'user.name', 'Example Writer');
    write('wiki/a.md', '# Wiki A\n\nThe page of the wiki source.\n');
    write('notes/wiki/a.md', '# Notes copy\n\nA notes page that sits in a folder named wiki.\n');
    write('notes/c.md', '# C\n\nAnother notes page.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'two sources');
    expect((await syncSource('wiki-src', 'wiki')).status).toBe('first_sync');
    expect((await syncSource('notes-src', 'notes')).status).toBe('first_sync');
  }, 120_000);

  afterEach(async () => {
    if (repoPath) rmSync(repoPath, { recursive: true, force: true });
  }, 60_000);

  test('a notes page whose source path matches the moved file\'s Git path keeps its slug, text and identity', async () => {
    const [before] = (await livePages('notes-src')).filter(page => page.slug === 'wiki/a');
    expect(before?.source_path).toBe('wiki/a.md');

    git('mv', 'wiki/a.md', 'notes/moved.md');
    git('commit', '-q', '-m', 'move the wiki page into notes');
    const result = await syncSource('notes-src', 'notes');

    expect(result.status).toBe('synced');
    expect(result.added).toBe(1);
    expect(result.renamed).toBe(0);
    const pages = await livePages('notes-src');
    expect(pages.map(page => page.slug)).toEqual(['c', 'moved', 'wiki/a']);
    const kept = pages.find(page => page.slug === 'wiki/a')!;
    expect(kept.id).toBe(before!.id);
    expect(kept.body).toContain('A notes page that sits in a folder named wiki.');
    expect(pages.find(page => page.slug === 'moved')!.body).toContain('The page of the wiki source.');

    // The wiki source retires its page; the notes source keeps both.
    await syncSource('wiki-src', 'wiki');
    expect(await livePages('wiki-src')).toEqual([]);
    expect((await livePages('notes-src')).map(page => page.slug)).toEqual(['c', 'moved', 'wiki/a']);
  }, 120_000);

  test('a move with no such page is an add as well, and a move inside the source stays a rename', async () => {
    git('mv', 'wiki/a.md', 'notes/fresh.md');
    mkdirSync(join(repoPath, 'notes/kept'), { recursive: true });
    git('mv', 'notes/c.md', 'notes/kept/c.md');
    git('commit', '-q', '-m', 'one move in, one inside');
    const [c] = (await livePages('notes-src')).filter(page => page.slug === 'c');

    const result = await syncSource('notes-src', 'notes');

    expect(result.added).toBe(1);
    expect(result.renamed).toBe(1);
    const pages = await livePages('notes-src');
    expect(pages.map(page => page.slug)).toEqual(['fresh', 'kept/c', 'wiki/a']);
    expect(pages.find(page => page.slug === 'kept/c')!.id).toBe(c!.id);
  }, 120_000);
});
