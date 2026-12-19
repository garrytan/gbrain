/**
 * Classic sync with the working tree (`--working-tree`, `sync.include_working_tree`) imports uncommitted edits, deletes
 * and untracked files, and a commit-only sync reads a committed file from the checkout with any uncommitted edits on
 * top. When those changes are discarded (`git checkout --`, `git stash`, removing the untracked file), the next sync
 * brings each page back to the committed file. Before, every later sync diffed commits only and answered
 * `up_to_date`: the page kept the discarded text, a restored file kept its page deleted, and the page of a removed
 * untracked file stayed live. A managed source already converges here.
 */

import { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';

const SOURCE_ID = 'working-tree-revert';
let engine: PGLiteEngine;
let repoPath: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' }).toString();
}

const write = (path: string, text: string) => writeFileSync(join(repoPath, path), text);
const sync = (extra: Record<string, unknown> = {}) =>
  performSync(engine, { repoPath, sourceId: SOURCE_ID, noPull: true, noEmbed: true, noExtract: true, ...extra });

async function pages(): Promise<Record<string, string>> {
  const rows = await engine.executeRaw<{ slug: string; body: string }>(
    'SELECT slug, compiled_truth AS body FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [SOURCE_ID]);
  return Object.fromEntries(rows.map(row => [row.slug, row.body]));
}

/** An uncommitted edit, an uncommitted delete and an untracked file, all imported by a working-tree sync. */
async function importUncommittedChanges(workingTreeSync: Record<string, unknown>): Promise<void> {
  write('notes/edit.md', '# Edit\n\nA draft that will be thrown away.\n');
  unlinkSync(join(repoPath, 'notes/gone.md'));
  write('notes/scratch.md', '# Scratch\n\nAn untracked note.\n');
  const result = await sync(workingTreeSync);
  expect(result.status).toBe('synced');
  expect(await pages()).toEqual({
    'notes/edit': '# Edit\n\nA draft that will be thrown away.',
    'notes/keep': '# Keep\n\nCommitted keep.',
    'notes/scratch': '# Scratch\n\nAn untracked note.',
  });
}

function discardUncommittedChanges(): void {
  git('checkout', '--', 'notes/edit.md', 'notes/gone.md');
  unlinkSync(join(repoPath, 'notes/scratch.md'));
  expect(git('status', '--porcelain')).toBe('');
}

const COMMITTED = {
  'notes/edit': '# Edit\n\nCommitted edit.',
  'notes/gone': '# Gone\n\nCommitted gone.',
  'notes/keep': '# Keep\n\nCommitted keep.',
};

describe('classic sync: working-tree changes that are discarded leave the brain too', () => {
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
    repoPath = mkdtempSync(join(tmpdir(), 'gbrain-working-tree-revert-'));
    git('init', '-q');
    git('config', 'user.email', 'writer@example.invalid');
    git('config', 'user.name', 'Example Writer');
    mkdirSync(join(repoPath, 'notes'), { recursive: true });
    write('notes/edit.md', '# Edit\n\nCommitted edit.\n');
    write('notes/gone.md', '# Gone\n\nCommitted gone.\n');
    write('notes/keep.md', '# Keep\n\nCommitted keep.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'notes');
    expect((await sync()).status).toBe('first_sync');
  }, 120_000);

  afterEach(async () => {
    if (repoPath) rmSync(repoPath, { recursive: true, force: true });
  }, 60_000);

  test('a commit-only sync after a one-off --working-tree sync', async () => {
    await importUncommittedChanges({ workingTree: true });
    discardUncommittedChanges();

    const result = await sync();

    expect(result.status).toBe('synced');
    expect(await pages()).toEqual(COMMITTED);
    expect((await sync()).status).toBe('up_to_date');
    expect(await pages()).toEqual(COMMITTED);
  }, 120_000);

  test('sync.include_working_tree as standing config', async () => {
    await engine.setConfig('sync.include_working_tree', 'true');
    await importUncommittedChanges({});
    discardUncommittedChanges();

    expect((await sync()).status).toBe('synced');
    expect(await pages()).toEqual(COMMITTED);
    expect((await sync()).status).toBe('up_to_date');
  }, 120_000);

  test('a change still uncommitted keeps its page until it is committed or discarded', async () => {
    await importUncommittedChanges({ workingTree: true });
    unlinkSync(join(repoPath, 'notes/scratch.md'));

    // A commit-only sync leaves the pages of the edit and the delete still in the working tree as they are.
    await sync();
    expect(await pages()).toEqual({ 'notes/edit': '# Edit\n\nA draft that will be thrown away.', 'notes/keep': '# Keep\n\nCommitted keep.' });

    git('add', '-A');
    git('commit', '-q', '-m', 'keep the draft, delete gone');
    expect((await sync()).status).toBe('synced');
    expect(await pages()).toEqual({ 'notes/edit': '# Edit\n\nA draft that will be thrown away.', 'notes/keep': '# Keep\n\nCommitted keep.' });
    expect(existsSync(join(repoPath, 'notes/gone.md'))).toBe(false);
    expect((await sync()).status).toBe('up_to_date');
  }, 120_000);

  test('a commit-only sync that read a committed file with uncommitted edits on top', async () => {
    write('notes/edit.md', '# Edit\n\nThe second committed edit.\n');
    git('commit', '-q', '-am', 'second edit');
    write('notes/edit.md', '# Edit\n\nA draft on top of it, thrown away later.\n');
    expect((await sync()).status).toBe('synced');

    git('checkout', '--', 'notes/edit.md');
    expect(git('status', '--porcelain')).toBe('');
    expect((await sync()).status).toBe('synced');
    expect(await pages()).toEqual({ ...COMMITTED, 'notes/edit': '# Edit\n\nThe second committed edit.' });
    expect((await sync()).status).toBe('up_to_date');
    expect(await engine.getConfig(`sync.working_tree_paths.${SOURCE_ID}`)).toBe('[]');
  }, 120_000);

  test('a source that never imports the working tree records nothing', async () => {
    write('notes/keep.md', '# Keep\n\nCommitted keep, edited.\n');
    git('commit', '-q', '-am', 'edit keep');
    write('notes/untracked.md', '# Untracked\n\nNot imported.\n');

    expect((await sync()).status).toBe('synced');
    expect(await engine.getConfig(`sync.working_tree_paths.${SOURCE_ID}`)).toBeNull();
    expect(Object.keys(await pages())).toEqual(['notes/edit', 'notes/gone', 'notes/keep']);
  }, 120_000);
});
