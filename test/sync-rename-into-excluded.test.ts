/**
 * A file moved into an excluded path (`sync.exclude` or `--exclude`) is gone from the place its page came from, so
 * classic incremental sync retires that page, as it does for a rename that leaves the source's scope (#774) or the
 * sync strategy (#1970) and as a full sync's reconcile does. Before, the rename dropped out of the delta whole: the
 * old page stayed live with its old text, the sync answered `up_to_date` (or reported nothing deleted), and only a
 * later `sync --full` removed it.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';

const SOURCE_ID = 'rename-excluded';
let engine: PGLiteEngine;
let repoPath: string;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe' });
}

function move(from: string, to: string, message: string): void {
  mkdirSync(join(repoPath, to, '..'), { recursive: true });
  git('mv', from, to);
  git('commit', '-q', '-m', message);
}

async function live(slug: string): Promise<boolean> {
  const rows = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL', [slug, SOURCE_ID]);
  return Number(rows[0]?.n ?? 0) > 0;
}

async function liveSlugs(): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>(
    'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [SOURCE_ID]);
  return rows.map(row => row.slug);
}

const syncOpts = (extra: Record<string, unknown> = {}) =>
  ({ repoPath, sourceId: SOURCE_ID, noPull: true, noEmbed: true, noExtract: true, ...extra });

describe('classic incremental sync: a rename into an excluded path retires the old page', () => {
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await runSources(engine, ['add', SOURCE_ID, '--no-federated']);

    repoPath = mkdtempSync(join(tmpdir(), 'gbrain-rename-excluded-'));
    git('init', '-q');
    git('config', 'user.email', 'writer@example.invalid');
    git('config', 'user.name', 'Example Writer');
    mkdirSync(join(repoPath, 'notes'), { recursive: true });
    for (const name of ['alpha', 'beta', 'gamma', 'delta']) {
      writeFileSync(join(repoPath, `notes/${name}.md`), `# ${name}\n\nThe ${name} note.\n`);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'notes');

    const first = await performSync(engine, syncOpts());
    expect(first.status).toBe('first_sync');
    expect(await liveSlugs()).toEqual(['notes/alpha', 'notes/beta', 'notes/delta', 'notes/gamma']);
  }, 120_000);

  afterAll(async () => {
    if (engine) await engine.disconnect();
    if (repoPath) rmSync(repoPath, { recursive: true, force: true });
  }, 60_000);

  test('a folder excluded by sync.exclude', async () => {
    await engine.setConfig('sync.exclude', 'archive/');
    move('notes/alpha.md', 'archive/alpha.md', 'archive alpha');

    const result = await performSync(engine, syncOpts());

    expect(result.status).toBe('synced');
    expect(result.deleted).toBe(1);
    expect(await live('notes/alpha')).toBe(false);
    expect(await live('archive/alpha')).toBe(false);

    const again = await performSync(engine, syncOpts());
    expect(again.status).toBe('up_to_date');
    expect(await live('notes/alpha')).toBe(false);
  }, 120_000);

  test('a path excluded by the --exclude flag of this run', async () => {
    move('notes/beta.md', 'drafts/beta.md', 'draft beta');

    const result = await performSync(engine, syncOpts({ exclude: ['drafts/**'] }));

    expect(result.deleted).toBe(1);
    expect(await live('notes/beta')).toBe(false);
    expect(await live('drafts/beta')).toBe(false);
  }, 120_000);

  test('a rename into a path that is not excluded still keeps its page as a rename', async () => {
    move('notes/gamma.md', 'kept/gamma.md', 'move gamma');

    // The previous run's flag again: the incremental runs the last case compares with a full sync share one selection.
    const result = await performSync(engine, syncOpts({ exclude: ['drafts/**'] }));

    expect(result.renamed).toBe(1);
    expect(result.deleted).toBe(0);
    expect(await live('notes/gamma')).toBe(false);
    expect(await live('kept/gamma')).toBe(true);
  }, 120_000);

  test('the pages incremental sync leaves are the pages a full sync of the same tree leaves', async () => {
    const incremental = await liveSlugs();
    expect(incremental).toEqual(['kept/gamma', 'notes/delta']);

    // The same exclusions as the incremental runs: the persisted one and the flag of the two runs before.
    await performSync(engine, syncOpts({ full: true, exclude: ['drafts/**'] }));

    expect(await liveSlugs()).toEqual(incremental);
  }, 120_000);
});
