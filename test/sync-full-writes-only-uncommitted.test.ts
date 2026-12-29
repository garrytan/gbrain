// A full sync of a source whose last synced commit is in no branch of the checkout any more keeps the pages whose files are
// gone, names them, and writes nothing into the checkout. PGLite, and Postgres when DATABASE_URL is set.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...a], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
const note = (title: string) => `---\ntitle: ${title}\ntype: note\n---\nThe text of ${title}.\n`;
const commit = (repo: string, files: Record<string, string>, message: string) => {
  for (const [path, title] of Object.entries(files)) { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), note(title)); }
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', message);
};

for (const backend of testBackends()) describe(`[${backend}] full sync without the last synced commit in a branch`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-removed-note-')));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else { engine = new PGLiteEngine(); close = () => engine.disconnect(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => { await close(); rmSync(home, { recursive: true, force: true }); });

  /** A new Git source `id` with notes/plan.md, synced once per later call of `sync`. */
  async function source(id: string) {
    const repo = join(home, id);
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    commit(repo, { 'notes/plan.md': 'Plan' }, 'plan');
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [id, repo]);
    const sync = (extra: Record<string, unknown> = {}, repoPath = repo) => withEnv({ GBRAIN_HOME: home }, () =>
      performSync(engine, { repoPath, sourceId: id, noPull: true, noEmbed: true, concurrency: 1, ...extra } as never));
    const live = async () => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [id])).map(r => r.slug);
    return { repo, sync, live };
  }

  test('a folder purged from the whole history (rewrite, reflog expire, gc) is not written back', async () => {
    const { repo, sync, live } = await source('alpha-example');
    commit(repo, { 'private/journal.md': 'Journal' }, 'journal');
    await sync();
    git(repo, 'checkout', '-q', '--orphan', 'clean');
    git(repo, 'rm', '-r', '-q', '-f', 'private');
    git(repo, 'commit', '-qm', 'history without private/');
    git(repo, 'branch', '-D', 'main'); git(repo, 'branch', '-m', 'main');
    git(repo, 'reflog', 'expire', '--expire=now', '--all'); git(repo, 'gc', '-q', '--prune=now');
    await sync();
    expect(existsSync(join(repo, 'private', 'journal.md'))).toBe(false);
    await sync({ full: true });
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(await live()).toEqual(['notes/plan', 'private/journal']); // the text is still in the brain; deleting it is the owner's call
  }, 60_000);

  test('a commit dropped by a rebase: its note keeps its page and is not written back; a note never committed still is', async () => {
    const { repo, sync, live } = await source('bravo-example');
    commit(repo, { 'notes/idea.md': 'Idea' }, 'idea');
    writeFileSync(join(repo, 'notes', 'draft.md'), note('Draft'));
    await sync();
    await sync({ full: true, includeGitignored: true });
    expect(await live()).toEqual(['notes/draft', 'notes/idea', 'notes/plan']);
    rmSync(join(repo, 'notes', 'draft.md'));
    git(repo, 'rebase', '-q', '--onto', 'HEAD~1', 'HEAD', 'main');
    await sync({ full: true });
    expect(git(repo, 'status', '--porcelain')).toBe('?? notes/draft.md');
    expect(await live()).toEqual(['notes/draft', 'notes/idea', 'notes/plan']);
    await sync({ full: true });
    expect(existsSync(join(repo, 'notes', 'idea.md'))).toBe(false);
    expect(await live()).toContain('notes/idea');
  }, 60_000);

  test('a source pointed at another repository: its notes are not written into that project', async () => {
    const { sync, live } = await source('charlie-example');
    await sync();
    const other = join(home, 'other-project');
    mkdirSync(other);
    git(other, 'init', '-q', '-b', 'main');
    commit(other, { 'docs/readme-example.md': 'Readme' }, 'other project');
    await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'charlie-example'", [other]);
    await sync({}, other);
    expect(git(other, 'status', '--porcelain')).toBe('');
    expect(await live()).toContain('notes/plan');
  }, 60_000);

  test('notes another computer committed and has not pushed: sync --full does not write them here, and the later pull links them again', async () => {
    const { repo: laptop, sync, live } = await source('delta-example');
    const origin = join(home, 'delta-origin.git'), desktop = join(home, 'delta-desktop');
    git(home, 'clone', '-q', '--bare', laptop, origin); git(home, 'clone', '-q', origin, desktop);
    git(laptop, 'remote', 'add', 'origin', origin);
    const journal = async () => (await engine.executeRaw("SELECT source_path, database_only_reason FROM pages WHERE source_id = 'delta-example' AND slug = 'private/journal' AND deleted_at IS NULL"))[0];
    const linked = { source_path: 'private/journal.md', database_only_reason: null };
    commit(laptop, { 'private/journal.md': 'Journal' }, 'journal, not pushed');
    await sync();
    await sync({ full: true }, desktop); // not the source's directory: nothing about the page changes
    expect(await journal()).toEqual(linked);
    await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'delta-example'", [desktop]);
    await sync({ full: true }, desktop);
    expect(git(desktop, 'status', '--porcelain')).toBe('');
    git(laptop, 'push', '-q', 'origin', 'main'); git(desktop, 'pull', '-q', '--ff-only');
    await sync({}, desktop);
    expect(await live()).toEqual(['notes/plan', 'private/journal']);
    expect(await journal()).toEqual(linked);
  }, 60_000);

  test('a page kept without its file can still be edited, tagged and deleted, and no file is written', async () => {
    const { repo, sync, live } = await source('foxtrot-example');
    commit(repo, { 'notes/idea.md': 'Idea', 'notes/tagged.md': 'Tagged', 'notes/gone.md': 'Gone' }, 'three notes');
    await sync();
    git(repo, 'reset', '-q', '--hard', 'HEAD~1');
    await sync({ full: true });
    // PGLite claims the folder with the first write and still syncs it; on Postgres the owner claims it, and classic sync then stops.
    if (backend === 'postgres') await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, 'foxtrot-example', repo));
    const syncs = backend === 'pglite';
    const call = async (op: string, slug: string, params: Record<string, unknown>) => {
      const { revision } = (await engine.readPageSnapshot(slug, { sourceId: 'foxtrot-example' }))!;
      const result = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(engine, op, { slug, expected_revision: revision, request_id: randomUUID(), ...params }, { remote: false, sourceId: 'foxtrot-example' } as never));
      expect({ op, error: result.isError ? result.content.map((c: { text?: string }) => c.text).join('') : null }).toEqual({ op, error: null });
    };
    await call('put_page', 'notes/idea', { content: note('Idea').replace('The text', 'The new text') });
    await call('append_page', 'notes/idea', { text: 'One more line.' });
    await call('add_tag', 'notes/tagged', { tag: 'red' });
    await call('delete_page', 'notes/gone', {});
    if (syncs) await sync({ full: true });
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(await live()).toEqual(['notes/idea', 'notes/plan', 'notes/tagged']);
    const text = (await engine.getPage('notes/idea', { sourceId: 'foxtrot-example' }))!.compiled_truth;
    expect(text).toContain('The new text of Idea.');
    expect(text).toContain('One more line.');
    expect(await engine.getTags('notes/tagged', { sourceId: 'foxtrot-example' })).toEqual(['red']);
    if (!syncs) return;
    commit(repo, { 'notes/idea.md': 'Idea' }, 'the note comes back');
    await sync();
    expect((await engine.getPage('notes/idea', { sourceId: 'foxtrot-example' }))!.source_path).toBe('notes/idea.md');
    expect((await engine.getVersions('notes/idea', { sourceId: 'foxtrot-example' })).some(version => version.compiled_truth.includes('The new text of Idea.'))).toBe(true);
  }, 60_000);

  test('a committed file with a quote mark in its name, or added by a merge commit, is not written back after git rm', async () => {
    const { repo, sync, live } = await source('golf-example');
    commit(repo, { 'notes/a "b" note.md': 'Quoted' }, 'quoted');
    git(repo, 'checkout', '-q', '-b', 'side', 'HEAD~1');
    commit(repo, { 'notes/side.md': 'Side' }, 'side');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--no-commit', 'side');
    commit(repo, { 'notes/merged.md': 'Merged' }, 'merge');
    await sync();
    expect(await live()).toHaveLength(4);
    git(repo, 'rm', '-q', 'notes/a "b" note.md', 'notes/merged.md');
    git(repo, 'commit', '-qm', 'removed');
    await sync({ full: true });
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(await live()).toEqual(['notes/plan', 'notes/side']);
  }, 60_000);

  test('a code file that comes back unchanged is linked to its page again', async () => {
    const { repo, sync } = await source('echo-example');
    const page = async () => (await engine.executeRaw("SELECT source_path, database_only_reason FROM pages WHERE source_id = 'echo-example' AND page_kind = 'code' AND deleted_at IS NULL"))[0];
    commit(repo, { 'src/tool.ts': 'export const tool = 1;' }, 'tool');
    await sync({ strategy: 'auto' });
    const added = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'reset', '-q', '--hard', 'HEAD~1');
    await sync({ strategy: 'auto', full: true });
    expect(await page()).toEqual({ source_path: null, database_only_reason: 'detached' });
    git(repo, 'cherry-pick', added);
    await sync({ strategy: 'auto' });
    expect(await page()).toEqual({ source_path: 'src/tool.ts', database_only_reason: null });
  }, 60_000);
});
