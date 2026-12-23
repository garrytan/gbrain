/**
 * The Git setting is recorded once per worktree, so turning it on has to catch up every page that worktree skipped:
 *   - two sources in subfolders of one repository share the setting; the pages of the source that was not named are
 *     committed and pushed too, and asking again for that source never answers "nothing to apply" while pages are left;
 *   - a write that changed several pages (a forget that strikes a claim in two files) has no single path and is caught up;
 *   - a page saved several times counts once and is not offered again after it was committed;
 *   - an owner that starts on a checkout an earlier release left half caught up commits the rest without a command, and
 *     touches nothing where Git was not turned on;
 *   - a source in another repository keeps its own setting and its own skipped pages.
 * Runs on PGLite and, with DATABASE_URL, on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { catchUpEnabledWorktrees } from '../src/core/persistence/git-durability-policy.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';
import { reviewedWriterIntent } from './helpers/writer-admin-intent.ts';

const CLAIM = 'Keeps a rooftop beehive catchup';
const OTHER = 'Moved the hives indoors catchup';
/** notes/a holds CLAIM as a row superseded by OTHER, so forgetting the copy saved without an entity strikes both files. */
const SUPERSEDED = `---\ntype: note\ntitle: A\n---\n\nNotes.\n\n## Facts\n\n${['<!--- gbrain:facts:begin -->',
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
  `| 1 | ~~${CLAIM}~~ | fact | 1.0 | world | medium | 2026-01-01 | 2026-02-01 | test | superseded by #2 |`,
  `| 2 | ${OTHER} | fact | 1.0 | world | medium | 2026-02-01 |  | test |  |`, '<!--- gbrain:facts:end -->'].join('\n')}\n`;

/**
 * A repository with a bare remote and no brain-durability hook: Git effects are skipped until the setting is on.
 * `folders` are tracked from the first commit, so a source rooted at one is claimed under the whole checkout.
 */
function repository(root: string, folders: string[] = []): void {
  const remote = `${root}-remote.git`;
  mkdirSync(remote); git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Example Writer');
  git(root, 'config', 'user.email', 'writer@example.invalid');
  writeFileSync(join(root, 'README.md'), 'Example\n');
  for (const folder of folders) { mkdirSync(join(root, folder), { recursive: true }); writeFileSync(join(root, folder, '.gitkeep'), ''); }
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Initial');
  git(root, 'remote', 'add', 'origin', remote); git(root, 'push', '-q', '-u', 'origin', 'main');
}
async function addSource(engine: BrainEngine, id: string, path: string): Promise<void> {
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [id, path]);
  await claimWorktree(engine, id, path);
}
const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, any>>;
/** One saved page whose Git effect has run; saving it again replaces the text. */
async function save({ engine, ctx }: ManagedBrain, sourceId: string, slug: string, body = `Body of ${slug}.`, remote = false): Promise<void> {
  const before = await engine.readPageSnapshot(slug, { sourceId });
  expect(await call({ ...ctx, sourceId, remote }, 'put_page', { slug, content: `---\ntype: note\ntitle: ${slug}\n---\n\n${body}\n`,
    ...(before ? { expected_revision: before.revision } : {}) })).toMatchObject({ state: 'committed' });
  await settleManagedGitEffects(engine, sourceId);
}
const setting = async (engine: BrainEngine, sourceId: string, change: 'enable' | 'disable') =>
  await runPersistenceAdministration(engine, 'writer_git_durability', { source_id: sourceId, [change]: true, ...await reviewedWriterIntent(engine, 'writer_git_durability') }) as Record<string, any>;
const preview = (engine: BrainEngine, sourceId: string) =>
  runPersistenceAdministration(engine, 'writer_git_durability', { source_id: sourceId, enable: true, dry_run: true }) as Promise<Record<string, any>>;
/** The pages on the remote's branch. */
const pushed = (root: string) => git(root, 'ls-tree', '-r', '--name-only', 'origin/main').split('\n').filter(path => path.endsWith('.md') && path !== 'README.md').sort();

for (const backend of testBackends()) describe(`[${backend}] turning Git on catches up the whole worktree`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  /** `default` is rooted at notes/, `work` at work/ of the same repository. */
  const twoSources = (run: (brain: ManagedBrain) => Promise<void>) => withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => managedBrain(run, {
    databaseUrl, sourceDir: 'notes', setup: async ({ engine, root }) => {
      repository(root, ['notes', 'work']);
      await addSource(engine, 'work', join(root, 'work'));
    } }));

  test('two sources of one repository: enabling one commits and pushes the skipped pages of both', () => twoSources(async brain => {
    const { engine, root } = brain;
    await save(brain, 'default', 'topics/alpha');
    await save(brain, 'work', 'topics/beta');
    expect(pushed(root)).toEqual([]);

    const applied = await setting(engine, 'default', 'enable');
    await settleManagedGitEffects(engine, 'default'); await settleManagedGitEffects(engine, 'work');
    expect(pushed(root)).toEqual(['notes/topics/alpha.md', 'work/topics/beta.md']);
    expect(applied).toMatchObject({ applied: true, queued_catch_up: 2, catch_up: { planned: 2, sources: ['default', 'work'] } });
  }), 180_000);

  test('the setting is already on and pages are left: the preview offers the apply command, and applying it commits them', () => twoSources(async brain => {
    const { engine, root } = brain;
    await save(brain, 'work', 'topics/beta');
    // What enabling the other source of this repository left behind before. No owner runs here, so only the verb can catch up.
    await disposePersistenceConsumer(engine);
    await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");

    const offered = await preview(engine, 'work');
    expect(offered).toMatchObject({ git_durability: { before: 'enabled', after: 'enabled' }, catch_up: { planned: 1, paths: ['work/topics/beta.md'] } });
    expect(offered.why).not.toContain('nothing to apply');
    expect(offered.fix.argv.join(' ')).toContain('sources writer git-durability work --enable --admin-intent writer_git_durability --expected-state ');
    expect(await setting(engine, 'work', 'enable')).toMatchObject({ applied: true, queued_catch_up: 1 });
    await settleManagedGitEffects(engine, 'work');
    expect(pushed(root)).toEqual(['work/topics/beta.md']);
    expect(await preview(engine, 'work')).toMatchObject({ catch_up: { planned: 0 }, why: expect.stringContaining('nothing to apply') });
  }), 180_000);

  test('a forget that struck two pages while Git was off is committed when it is turned on', () => twoSources(async brain => {
    const { engine, ctx, root } = brain;
    const files = ['notes/memory/unattributed.md', 'notes/notes/a.md'];
    const changed = () => git(root, 'status', '--porcelain', '--untracked-files=all', '--', ...files).split('\n').filter(Boolean).map(line => line.slice(3)).sort();
    await setting(engine, 'default', 'enable');
    expect(await call(ctx, 'put_page', { slug: 'notes/a', content: SUPERSEDED })).toMatchObject({ state: 'committed' });
    expect(await call(ctx, 'remember', { fact: CLAIM, provenance: 'test', visibility: 'world', infer_entity: false })).toMatchObject({ state: 'committed', entity_slug: null });
    await settleManagedGitEffects(engine);
    expect(pushed(root)).toEqual(files);
    expect(changed()).toEqual([]);

    await setting(engine, 'default', 'disable');
    const [fact] = await engine.executeRaw<{ id: string }>(
      `SELECT id::text AS id FROM facts WHERE source_id='default' AND entity_slug IS NULL AND fact=$1 AND expired_at IS NULL`, [CLAIM]);
    expect(await call(ctx, 'forget', { id: fact!.id })).toMatchObject({ state: 'committed', expired: true });
    await settleManagedGitEffects(engine);
    expect(changed()).toEqual(files);

    const applied = await setting(engine, 'default', 'enable');
    await settleManagedGitEffects(engine);
    expect(changed()).toEqual([]);
    for (const file of files) expect(git(root, 'show', `origin/main:${file}`)).toContain('forgotten:');
    expect(applied).toMatchObject({ queued_catch_up: 1 });
  }), 180_000);

  test('a page saved three times while Git was off is one commit, and nothing is left to apply afterwards', () => twoSources(async brain => {
    const { engine, root } = brain;
    for (let i = 0; i < 3; i++) await save(brain, 'work', 'topics/beta', `Draft ${i}`);
    expect(await setting(engine, 'default', 'enable')).toMatchObject({ queued_catch_up: 1 });
    await settleManagedGitEffects(engine, 'work');
    expect(git(root, 'show', 'origin/main:work/topics/beta.md')).toContain('Draft 2');
    expect(await preview(engine, 'work')).toMatchObject({ catch_up: { planned: 0 }, why: expect.stringContaining('nothing to apply') });
  }), 180_000);

  test('an owner that starts on a half caught-up checkout commits the rest by itself', () => twoSources(async brain => {
    const { engine, ctx, root } = brain;
    await save(brain, 'work', 'topics/beta');
    await save(brain, 'work', 'topics/gamma', 'Saved by a remote caller.', true);
    await disposePersistenceConsumer(engine);
    await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    startPersistenceConsumer(engine, ctx.config);
    await waitFor(() => pushed(root).length === 2, { label: 'the pages the earlier release left out to be pushed', timeoutMs: 60_000, intervalMs: 200 });
    expect(pushed(root)).toEqual(['work/topics/beta.md', 'work/topics/gamma.md']);
  }), 180_000);

  for (const recorded of ['disabled', null] as const) test(`an owner that starts where Git is ${recorded ?? 'not recorded'} commits and pushes nothing`, () => twoSources(async brain => {
    const { engine, root } = brain;
    await save(brain, 'work', 'topics/beta');
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_host_bindings SET git_durability=$1', [recorded]);
    const head = git(root, 'rev-parse', 'HEAD');
    expect(await catchUpEnabledWorktrees(engine, localHostId())).toBe(0);
    await settleManagedGitEffects(engine, 'work');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(pushed(root)).toEqual([]);
  }), 180_000);

  test('control: a source in another repository keeps its own setting and its skipped pages', () => withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => {
    let apart = '';
    return managedBrain(async brain => {
      const { engine, root } = brain;
      await save(brain, 'default', 'topics/alpha');
      await save(brain, 'apart', 'topics/gamma');
      expect(await setting(engine, 'default', 'enable')).toMatchObject({ applied: true, queued_catch_up: 1 });
      await settleManagedGitEffects(engine, 'default'); await settleManagedGitEffects(engine, 'apart');
      expect(pushed(root)).toEqual(['topics/alpha.md']);
      expect(pushed(apart)).toEqual([]);
      expect(await preview(engine, 'apart')).toMatchObject({ git_durability: { before: null, after: 'enabled' }, catch_up: { planned: 1 } });
    }, { databaseUrl, setup: async ({ engine, root }) => {
      repository(root);
      apart = join(dirname(root), 'apart'); mkdirSync(apart); repository(apart);
      await addSource(engine, 'apart', apart);
    } });
  }), 180_000);
});
