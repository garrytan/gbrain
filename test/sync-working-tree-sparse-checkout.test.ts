/**
 * A managed sync of the working tree (a detached HEAD, `--working-tree` or `sync.include_working_tree`) read every file
 * a sparse checkout keeps off disk as deleted, soft-deleted its page and reported `synced`, although Git still had the
 * file, committed and unchanged. A path the index marks skip-worktree is now read from its commit; a file that was
 * really removed still takes its page with it.
 *
 * Runs on PGLite and, with DATABASE_URL, on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SyncOpts } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { prepareRemoteJob, withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import { hashWorkingLevel, parseWorkingStatCache, readIndexLevel, readTreeLevel, workingChanged } from '../src/core/persistence/sync-git-stream.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { readShadowLevel } from '../src/core/persistence/sync-pass.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string, message: string) => { git(root, 'add', '-A', '--sparse'); git(root, 'commit', '-qm', message); };
const write = (root: string, path: string, body: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), `---\ntype: concept\ntitle: ${path}\n---\n\n${body}\n`); };
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true } as SyncOpts;
const WORKING_TREE = { ...OPTS, workingTree: true } as SyncOpts;
const LONG = Array.from({ length: 12 }, (_, i) => `Line ${i} of a longer note.`).join('\n');
const setup = ({ root }: { root: string }) => {
  git(root, 'init', '-q', '-b', 'main');
  for (const path of ['notes/a.md', 'notes/b.md', 'far/c.md', 'far/d.md']) write(root, path, `The body of ${path}.`);
  commit(root, 'notes');
};
/** `far/` stays committed and leaves the disk. */
const hideFar = (root: string) => { git(root, 'sparse-checkout', 'set', '--no-cone', '/notes/'); expect(existsSync(join(root, 'far/c.md'))).toBe(false); };
const live = async (engine: BrainEngine) => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id='default' AND deleted_at IS NULL ORDER BY slug")).map(row => row.slug);
const idOf = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug=$1 AND deleted_at IS NULL", [slug]))[0]?.id;
const body = async (engine: BrainEngine, slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))?.compiled_truth;
const ALL = ['far/c', 'far/d', 'notes/a', 'notes/b'];

type Entry = { arrange: (brain: { engine: BrainEngine; root: string }) => Promise<void> | void; opts: Partial<SyncOpts> };
const WORKING: Record<string, Entry> = {
  'a detached HEAD': { arrange: ({ root }) => { git(root, 'checkout', '-q', '--detach'); }, opts: {} },
  '--working-tree': { arrange: () => {}, opts: { workingTree: true } },
  'sync.include_working_tree': { arrange: ({ engine }) => engine.setConfig('sync.include_working_tree', 'true'), opts: {} },
};

test('the idle check settles on a hidden file and notices its skip-worktree bit', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-sparse-idle-')));
  try {
    setup({ root });
    hideFar(root);
    const tree = await readTreeLevel(root, 'HEAD', ''), index = await readIndexLevel(root), paths = ['far/c.md', 'far/d.md'];
    const { probes, cache } = await hashWorkingLevel(root, root, paths, tree, { index });
    expect(paths.map(path => probes.get(path)?.dp)).toEqual(['clean', 'clean']);
    expect(workingChanged(cache, paths, index).changed).toEqual([]);
    expect(parseWorkingStatCache(JSON.parse(JSON.stringify(cache)))).toEqual(cache);
    git(root, 'update-index', '--no-skip-worktree', 'far/d.md');
    const cleared = await readIndexLevel(root);
    expect(workingChanged(cache, paths, cleared).changed).toEqual(['far/d.md']);
    expect((await hashWorkingLevel(root, root, paths, tree, { index: cleared })).probes.get('far/d.md')?.dp).toBe('deleted');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const backend of testBackends()) describe(`[${backend}] a working-tree sync of a sparse checkout`, () => {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;

  for (const [name, { arrange, opts }] of Object.entries(WORKING)) test(`${name}: files the checkout hides keep their pages, commits to them included`, () => managedBrain(async brain => {
    const { engine, root } = brain;
    await performManagedSync(engine, OPTS);
    hideFar(root);
    await arrange(brain);
    const sync = (more: Partial<SyncOpts> = {}) => performManagedSync(engine, { ...OPTS, ...opts, ...more });
    expect((await sync()).deleted ?? 0).toBe(0);
    expect(await live(engine)).toEqual(ALL);
    expect((await sync({ full: true })).deleted ?? 0).toBe(0);
    expect(await live(engine)).toEqual(ALL);

    const id = await idOf(engine, 'far/c');
    write(root, 'far/c.md', 'Edited upstream.'); write(root, 'far/e.md', 'New upstream.');
    git(root, 'add', '--sparse', 'far/c.md', 'far/e.md'); git(root, 'rm', '-q', '--sparse', 'far/d.md'); git(root, 'commit', '-qm', 'upstream');
    git(root, 'sparse-checkout', 'reapply');
    expect(existsSync(join(root, 'far'))).toBe(false);
    // Sync never vouches for a file changed less than two seconds before it hashed it, so on a fast machine the last sync would read these again.
    await Bun.sleep(2_500);
    expect(await sync()).toMatchObject({ status: 'synced', deleted: 1 });
    expect(await live(engine)).toEqual(['far/c', 'far/e', 'notes/a', 'notes/b']);
    expect(await idOf(engine, 'far/c')).toBe(id!);
    expect(await body(engine, 'far/e')).toContain('New upstream.');
    expect((await sync()).status).toBe('up_to_date');
  }, { databaseUrl, setup }), 240_000);

  test('a removed file still deletes its page, and clearing the skip-worktree bit alone is noticed', () => managedBrain(async ({ engine, root }) => {
    await performManagedSync(engine, OPTS);
    hideFar(root);
    git(root, 'checkout', '-q', '--detach');
    rmSync(join(root, 'notes/b.md'));
    await performManagedSync(engine, OPTS);
    expect(await live(engine)).toEqual(['far/c', 'far/d', 'notes/a']);
    git(root, 'update-index', '--no-skip-worktree', 'far/d.md');
    await performManagedSync(engine, OPTS);
    expect(await live(engine)).toEqual(['far/c', 'notes/a']);
    git(root, 'update-index', '--skip-worktree', 'far/d.md');
    await performManagedSync(engine, OPTS);
    expect(await live(engine)).toEqual(['far/c', 'far/d', 'notes/a']);
  }, { databaseUrl, setup }), 240_000);

  test('a rename outside the checkout keeps the page until it is committed, then moves it', () => managedBrain(async ({ engine, root }) => {
    await performManagedSync(engine, OPTS);
    const id = await idOf(engine, 'far/c');
    hideFar(root);
    git(root, 'checkout', '-q', '--detach');
    git(root, 'mv', '--sparse', 'far/c.md', 'far/moved.md');
    expect(existsSync(join(root, 'far/moved.md'))).toBe(false);
    await performManagedSync(engine, OPTS);
    expect(await live(engine)).toEqual(ALL);
    git(root, 'commit', '-qm', 'rename');
    await performManagedSync(engine, OPTS);
    expect(await live(engine)).toEqual(['far/d', 'far/moved', 'notes/a', 'notes/b']);
    expect(await idOf(engine, 'far/moved')).toBe(id!);
  }, { databaseUrl, setup }), 240_000);

  test('a renamed file that is on disk moves its page although the index marks it skip-worktree', () => managedBrain(async ({ engine, root }) => {
    await performManagedSync(engine, OPTS);
    const id = await idOf(engine, 'notes/a');
    git(root, 'mv', 'notes/a.md', 'notes/moved.md');
    git(root, 'update-index', '--skip-worktree', 'notes/moved.md');
    expect(existsSync(join(root, 'notes/moved.md'))).toBe(true);
    for (const step of ['uncommitted', 'committed']) {
      if (step === 'committed') git(root, 'commit', '-qm', 'rename');
      await performManagedSync(engine, WORKING_TREE);
      expect({ step, live: await live(engine), id: await idOf(engine, 'notes/moved') }).toEqual({ step, live: ['far/c', 'far/d', 'notes/b', 'notes/moved'], id: id! });
    }
  }, { databaseUrl, setup }), 240_000);

  for (const synced of [true, false]) test(`a staged edit ${synced ? 'a sync already imported' : 'no sync has seen'}, then a rename off the disk: the page is never deleted`, () => managedBrain(async ({ engine, root }) => {
    write(root, 'notes/a.md', LONG);
    commit(root, 'long note');
    await performManagedSync(engine, OPTS);
    const id = await idOf(engine, 'notes/a');
    write(root, 'notes/a.md', synced ? 'Rewritten from the first line to the last.' : `${LONG}\nOne more line.`);
    git(root, 'add', 'notes/a.md');
    if (synced) await performManagedSync(engine, WORKING_TREE);
    git(root, 'mv', 'notes/a.md', 'notes/moved.md');
    git(root, 'update-index', '--skip-worktree', 'notes/moved.md');
    rmSync(join(root, 'notes/moved.md'));
    await performManagedSync(engine, WORKING_TREE);
    expect(await live(engine)).toEqual(ALL);
    git(root, 'commit', '-qm', 'rename');
    await performManagedSync(engine, WORKING_TREE);
    // A commit with an edit no sync has seen is held (the disk has no copy to compare it with); the page waits under its old path.
    const slug = synced ? 'notes/moved' : 'notes/a';
    expect(await live(engine)).toEqual(['far/c', 'far/d', 'notes/b', slug].sort());
    expect(await idOf(engine, slug)).toBe(id!);
    expect(((await readGitSourceHolds(engine, { sourceIds: ['default'] }))[0]?.holds ?? []).map(hold => [hold.path, hold.code])).toEqual(synced ? [] : [['notes/moved.md', 'worktree_dirty']]);
  }, { databaseUrl, setup }), 240_000);

  test('looking for the rename runs no clean filter the repository configures', () => managedBrain(async ({ engine, root }) => {
    write(root, 'notes/a.md', LONG);
    commit(root, 'long note');
    await performManagedSync(engine, OPTS);
    const ran = join(root, '.git/filter-ran');
    write(root, 'notes/a.md', `${LONG}\nOne more line.`);
    git(root, 'add', 'notes/a.md');
    git(root, 'mv', 'notes/a.md', 'notes/moved.md');
    git(root, 'update-index', '--skip-worktree', 'notes/moved.md');
    rmSync(join(root, 'notes/moved.md'));
    writeFileSync(join(root, '.git/info/attributes'), '*.md filter=trap diff=trap\n');
    for (const driver of ['filter.trap.clean', 'diff.trap.textconv']) git(root, 'config', driver, `sh -c 'touch "${ran}"; cat'`);
    write(root, 'notes/b.md', 'Edited on disk.');
    const level = await readShadowLevel(engine, { sourceId: 'default', workingTree: true });
    expect(level!.paths.find(entry => entry.path === 'notes/a.md')!.result.cls).toBe('kept');
    expect(existsSync(ran)).toBe(false);
  }, { databaseUrl, setup }), 240_000);

  test('of two files with the same bytes, one moved off the disk and one removed, only the removed one loses its page', () => managedBrain(async ({ engine, root }) => {
    write(root, 'far/twin.md', 'Twins.');
    copyFileSync(join(root, 'far/twin.md'), join(root, 'far/other.md'));
    commit(root, 'twins');
    await performManagedSync(engine, OPTS);
    const id = await idOf(engine, 'far/twin');
    hideFar(root);
    git(root, 'mv', '--sparse', 'far/twin.md', 'far/kept/twin.md');
    git(root, 'rm', '-q', '--sparse', 'far/other.md');
    await performManagedSync(engine, WORKING_TREE);
    expect(await live(engine)).toEqual(['far/c', 'far/d', 'far/twin', 'notes/a', 'notes/b']);
    git(root, 'commit', '-qm', 'move and remove');
    await performManagedSync(engine, WORKING_TREE);
    expect(await live(engine)).toEqual(['far/c', 'far/d', 'far/kept/twin', 'notes/a', 'notes/b']);
    expect(await idOf(engine, 'far/kept/twin')).toBe(id!);
  }, { databaseUrl, setup }), 240_000);

  test('a staged copy that Git takes for the moved note costs the note moved off the disk no page', () => managedBrain(async ({ engine, root }) => {
    write(root, 'notes/a.md', LONG);
    commit(root, 'long note');
    await performManagedSync(engine, OPTS);
    const id = await idOf(engine, 'notes/a');
    copyFileSync(join(root, 'notes/a.md'), join(root, 'notes/copy.md'));
    git(root, 'mv', 'notes/a.md', 'notes/moved.md');
    writeFileSync(join(root, 'notes/moved.md'), `${readFileSync(join(root, 'notes/moved.md'), 'utf8')}One more line.\n`);
    git(root, 'add', 'notes/copy.md', 'notes/moved.md');
    git(root, 'update-index', '--skip-worktree', 'notes/moved.md');
    for (const path of ['notes/copy.md', 'notes/moved.md']) rmSync(join(root, path));
    git(root, 'rm', '-q', 'notes/b.md');
    expect(git(root, 'diff', '--cached', '--name-status', '-M', '--diff-filter=R')).toBe('R100\tnotes/a.md\tnotes/copy.md');
    await performManagedSync(engine, WORKING_TREE);
    expect(await live(engine)).toEqual(ALL);
    expect(await idOf(engine, 'notes/a')).toBe(id!);
    git(root, 'rm', '-q', '--cached', 'notes/copy.md');
    git(root, 'commit', '-qm', 'move and remove');
    await performManagedSync(engine, WORKING_TREE);
    // The commit names the move, so the other page goes; the moved file's edit waits, as after a staged edit above.
    expect(await live(engine)).toEqual(['far/c', 'far/d', 'notes/a']);
    expect(await idOf(engine, 'notes/a')).toBe(id!);
  }, { databaseUrl, setup }), 240_000);

  test('a hidden symlink or submodule is never read as a note, and a page whose file became one keeps its text', () => managedBrain(async ({ engine, root }) => {
    await performManagedSync(engine, OPTS);
    hideFar(root);
    const target = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: '../notes/a.md', encoding: 'utf8' }).trim();
    git(root, 'update-index', '--add', '--cacheinfo', `120000,${target},far/link.md`, '--cacheinfo', `160000,${git(root, 'rev-parse', 'HEAD')},far/module.md`, '--cacheinfo', `120000,${target},far/c.md`);
    git(root, 'update-index', '--skip-worktree', 'far/link.md', 'far/module.md', 'far/c.md');
    git(root, 'commit', '-qm', 'links');
    for (const full of [false, true]) {
      expect((await performManagedSync(engine, { ...WORKING_TREE, full })).status).not.toBe('blocked_by_failures');
      expect(await live(engine)).toEqual(ALL);
      expect(await body(engine, 'far/c')).toContain('The body of far/c.md.');
    }
  }, { databaseUrl, setup }), 240_000);

  test('a page deleted in GBrain is asked about again whenever its hidden file changes', () => managedBrain(async ({ engine, ctx, root }) => {
    await performManagedSync(engine, OPTS);
    hideFar(root);
    await engine.setConfig('sync.write_through', 'false');
    const page = await engine.readPageSnapshot('far/c', { sourceId: 'default' });
    await submitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'far/c', expected_revision: page!.revision, request_id: randomUUID() } });
    await settleManagedGitEffects(engine);
    const upstream = async (oid: string) => {
      git(root, 'update-index', '--cacheinfo', `100644,${oid},far/c.md`);
      git(root, 'update-index', '--skip-worktree', 'far/c.md');
      git(root, 'commit', '-qm', 'upstream');
      await performManagedSync(engine, WORKING_TREE);
      expect(await live(engine)).toEqual(['far/d', 'notes/a', 'notes/b']);
      return ((await readGitSourceHolds(engine, { sourceIds: ['default'] }))[0]?.holds ?? []).map(hold => [hold.path, hold.meta.blob_oid]);
    };
    const blob = (text: string) => execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: `---\ntitle: far/c.md\n---\n\n${text}\n`, encoding: 'utf8' }).trim();
    for (const oid of [blob('Second.'), blob('Third.')]) expect(await upstream(oid)).toEqual([['far/c.md', oid]]);
  }, { databaseUrl, setup }), 240_000);

  test('a hidden file whose commit was undone but which is still staged keeps its page', () => managedBrain(async ({ engine, root }) => {
    write(root, 'far/e.md', 'Added last.');
    commit(root, 'add e');
    await performManagedSync(engine, OPTS);
    hideFar(root);
    git(root, 'checkout', '-q', '--detach');
    git(root, 'reset', '-q', '--soft', 'HEAD~1');
    await performManagedSync(engine, OPTS);
    expect(await live(engine)).toEqual(['far/c', 'far/d', 'far/e', 'notes/a', 'notes/b']);
  }, { databaseUrl, setup }), 240_000);

  test('a sync that cannot read the index stops and deletes nothing', () => managedBrain(async ({ engine, root }) => {
    await performManagedSync(engine, OPTS);
    hideFar(root);
    git(root, 'checkout', '-q', '--detach');
    writeFileSync(join(root, '.git/index'), 'not an index');
    // Whichever Git read fails first either rejects the sync or ends its pass as blocked.
    expect(await performManagedSync(engine, OPTS).then(result => result.status, () => 'rejected')).toMatch(/^(rejected|blocked_by_failures)$/);
    expect(await live(engine)).toEqual(ALL);
  }, { databaseUrl, setup }), 240_000);

  test('a remote job on a detached HEAD keeps the hidden pages too', () => managedBrain(async ({ engine, root }) => {
    await performManagedSync(engine, OPTS);
    hideFar(root);
    git(root, 'checkout', '-q', '--detach');
    write(root, 'notes/a.md', 'Edited on disk.');
    const clientId = `sparse-client-${randomUUID()}`;
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id,client_name,client_secret_hash,scope,source_id,allowed_operations) VALUES($1,'example-client','test-only','admin','default',ARRAY['submit_job'])`, [clientId]);
    const ctx = { engine, remote: true, sourceId: 'default', auth: { clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['admin'], sourceId: 'default', allowedOperations: ['submit_job'] } } as unknown as OperationContext;
    const accepted = await prepareRemoteJob(ctx, 'sync', { noPull: true });
    await withSubmissionAuthority(accepted.authority, () => performManagedSync(engine, { ...accepted.data, noEmbed: true, noExtract: true } as SyncOpts));
    expect(await body(engine, 'notes/a')).toContain('Edited on disk.');
    expect(await live(engine)).toEqual(ALL);
  }, { databaseUrl, setup }), 240_000);

  test('a source in a folder of its repository keeps the hidden pages', () => managedBrain(async ({ engine, root }) => {
    await performManagedSync(engine, OPTS);
    const before = await live(engine);
    expect(before.length).toBe(2);
    git(root, 'sparse-checkout', 'set', '--no-cone', '/brain/near.md');
    git(root, 'checkout', '-q', '--detach');
    expect(existsSync(join(root, 'brain/far.md'))).toBe(false);
    await performManagedSync(engine, OPTS);
    expect(await live(engine)).toEqual(before);
  }, { databaseUrl, sourceDir: 'brain', setup: ({ root }) => {
    git(root, 'init', '-q', '-b', 'main');
    write(root, 'brain/near.md', 'Near.'); write(root, 'brain/far.md', 'Far.');
    commit(root, 'notes');
  } }), 240_000);

  test('a removed twin outside the source does not claim the rename of a page', () => managedBrain(async ({ engine, root }) => {
    await performManagedSync(engine, OPTS);
    const [page] = await engine.executeRaw<{ id: number; slug: string }>("SELECT id, slug FROM pages WHERE source_id='default' AND source_path LIKE '%old.md' AND deleted_at IS NULL");
    git(root, 'mv', 'brain/old.md', 'brain/moved.md');
    git(root, 'rm', '-q', 'aux/moved.md');
    git(root, 'update-index', '--skip-worktree', 'brain/moved.md');
    rmSync(join(root, 'brain/moved.md'));
    await performManagedSync(engine, WORKING_TREE);
    expect(await idOf(engine, page!.slug)).toBe(page!.id);
    git(root, 'commit', '-qm', 'move');
    await performManagedSync(engine, WORKING_TREE);
    expect(await idOf(engine, page!.slug.replace('old', 'moved'))).toBe(page!.id);
    expect((await live(engine)).length).toBe(1);
  }, { databaseUrl, sourceDir: 'brain', setup: ({ root }) => {
    git(root, 'init', '-q', '-b', 'main');
    write(root, 'brain/old.md', 'Twins.');
    mkdirSync(join(root, 'aux'));
    copyFileSync(join(root, 'brain/old.md'), join(root, 'aux/moved.md'));
    commit(root, 'notes');
  } }), 240_000);
});
