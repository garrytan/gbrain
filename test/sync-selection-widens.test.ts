/**
 * Classic incremental sync imports what its Git delta names. When a source's selection widens (a `sync.exclude`
 * pattern removed, a `sync.include_hidden` folder added, a one-off `--exclude` that the next run does not repeat),
 * the files it now admits were committed earlier, so no later delta names them. Before, every incremental sync
 * answered `up_to_date` and those files had no page until a `sync --full`. Now the selection a sync advances under is
 * recorded with the bookmark, and the next run whose selection is wider imports the files it newly admits, once.
 * Narrowing changes nothing: exclusion still never deletes a page.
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

const SOURCE_ID = 'selection-widens';
let engine: PGLiteEngine;
let repoPath: string;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' });
}

function write(path: string, text: string): void {
  mkdirSync(join(repoPath, path, '..'), { recursive: true });
  writeFileSync(join(repoPath, path), text);
}

const sync = (extra: Record<string, unknown> = {}) =>
  performSync(engine, { repoPath, sourceId: SOURCE_ID, noPull: true, noEmbed: true, noExtract: true, ...extra });

async function slugs(): Promise<string[]> {
  return (await engine.executeRaw<{ slug: string }>(
    'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [SOURCE_ID])).map(row => row.slug);
}

describe('classic sync: files a wider selection admits are imported once', () => {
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
    await runSources(engine, ['add', SOURCE_ID, '--no-federated']);
    repoPath = mkdtempSync(join(tmpdir(), 'gbrain-selection-widens-'));
    git('init', '-q');
    git('config', 'user.email', 'writer@example.invalid');
    git('config', 'user.name', 'Example Writer');
    write('notes/a.md', '# A\n\nA note.\n');
    write('archive/old.md', '# Old\n\nAn archived note.\n');
    write('.journal/day.md', '# Day\n\nA journal entry.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'notes');
  }, 120_000);

  afterEach(async () => {
    if (repoPath) rmSync(repoPath, { recursive: true, force: true });
  }, 60_000);

  test('a sync.exclude pattern removed', async () => {
    await engine.setConfig('sync.exclude', 'archive/');
    await sync();
    expect(await slugs()).toEqual(['notes/a']);

    await engine.setConfig('sync.exclude', '');
    expect((await sync()).status).toBe('synced');
    expect(await slugs()).toEqual(['archive/old', 'notes/a']);
    expect((await sync()).status).toBe('up_to_date');
  }, 120_000);

  test('a sync.include_hidden folder added', async () => {
    await sync();
    expect(await slugs()).toEqual(['archive/old', 'notes/a']);

    await engine.setConfig('sync.include_hidden', '.journal/');
    expect((await sync()).status).toBe('synced');
    expect(await slugs()).toEqual(['.journal/day', 'archive/old', 'notes/a']);
    expect((await sync()).status).toBe('up_to_date');
  }, 120_000);

  test('a one-off --exclude that the next run does not repeat', async () => {
    await sync();
    write('drafts/plan.md', '# Plan\n\nA draft plan.\n');
    write('notes/b.md', '# B\n\nAnother note.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'a draft and a note');
    await sync({ exclude: ['drafts/**'] });
    expect(await slugs()).toEqual(['archive/old', 'notes/a', 'notes/b']);

    expect((await sync()).status).toBe('synced');
    expect(await slugs()).toEqual(['archive/old', 'drafts/plan', 'notes/a', 'notes/b']);
    expect((await sync()).status).toBe('up_to_date');
  }, 120_000);

  test('a narrower selection imports nothing and deletes nothing', async () => {
    await sync();
    await engine.setConfig('sync.exclude', 'archive/');
    expect((await sync()).status).toBe('up_to_date');
    expect(await slugs()).toEqual(['archive/old', 'notes/a']);
  }, 120_000);
});
