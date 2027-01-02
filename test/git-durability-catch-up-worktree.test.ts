/**
 * The Git setting is recorded once per worktree, so turning it on has to catch up every page that worktree skipped:
 *   - two sources in subfolders of one repository share the setting; the pages of the source that was not named are
 *     committed and pushed too, and asking again for that source never answers "nothing to apply" while pages are left;
 *   - a write that changed several pages (a forget that strikes a claim in two files) has no single path and is caught up;
 *   - a page saved several times counts once and is not offered again after it was committed;
 *   - an owner that starts on a checkout an earlier release left half caught up commits the rest without a command, and
 *     touches nothing where Git was not turned on;
 *   - a source that is archived or a read-only mirror is left out, and an archived one is caught up after its restore;
 *   - a checkout that is being handed over, or belongs to another computer, is left alone;
 *   - a page that the owner was about to skip at the moment Git was turned on is committed too, also when it was off only for a moment;
 *   - a source in another repository keeps its own setting and its own skipped pages.
 * Runs on PGLite and, with DATABASE_URL, on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { restoreSource, softDeleteSource } from '../src/core/destructive-guard.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { catchUpEnabledWorktrees } from '../src/core/persistence/git-durability-policy.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { acquireWorktree, claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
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
/** One write; an answer that it is accepted and still running is asked for again under the same request. */
async function call(ctx: OperationContext, name: string, params: Record<string, unknown>): Promise<Record<string, any>> {
  const request = { request_id: randomUUID(), wait_ms: 30_000, ...params };
  for (;;) {
    try { return await operationsByName[name]!.handler(ctx, request) as Record<string, any>; }
    catch (error) { if ((error as { writeError?: string }).writeError !== 'write_pending') throw error; }
  }
}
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
/** The pages of the newest write that changed several, in the order its Git effect works through them. */
const targets = async (engine: BrainEngine): Promise<string[]> => {
  const [row] = await engine.executeRaw<{ slugs: string[] | string }>(`SELECT (SELECT jsonb_agg(t->>'slug') FROM jsonb_array_elements(data->'targets') t) AS slugs
    FROM persistence_effects WHERE kind='git' AND jsonb_typeof(data->'targets')='array' ORDER BY id DESC LIMIT 1`);
  return typeof row!.slugs === 'string' ? JSON.parse(row!.slugs) : row!.slugs;
};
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

  test('an archived source keeps its skipped pages, and they are caught up after it is restored', () => twoSources(async brain => {
    const { engine, ctx, root } = brain;
    await save(brain, 'default', 'topics/alpha');
    await save(brain, 'work', 'topics/beta');
    await disposePersistenceConsumer(engine); // archiving refuses while one of the source's effects is running
    expect(await softDeleteSource(engine, 'work')).toBeTruthy();
    expect(await setting(engine, 'default', 'enable')).toMatchObject({ queued_catch_up: 1, catch_up: { planned: 1, sources: ['default'] } });
    expect(await catchUpEnabledWorktrees(engine, localHostId())).toBe(0);
    await settleManagedGitEffects(engine, 'default');
    expect(pushed(root)).toEqual(['notes/topics/alpha.md']);

    expect(await restoreSource(engine, 'work')).toBeTruthy();
    expect(await preview(engine, 'work')).toMatchObject({ catch_up: { planned: 1, paths: ['work/topics/beta.md'] } });
    startPersistenceConsumer(engine, ctx.config);
    await waitFor(() => pushed(root).length === 2, { label: 'the restored source to be pushed', timeoutMs: 60_000, intervalMs: 200 });
  }), 180_000);

  test('a source that was made a read-only mirror is not committed, whoever turns Git on', () => twoSources(async brain => {
    const { engine, root } = brain;
    await save(brain, 'default', 'topics/alpha');
    await save(brain, 'work', 'topics/beta');
    await engine.executeRaw(`UPDATE sources SET config=config||'{"mirror_read_only":true}'::jsonb WHERE id='work'`);
    expect(await setting(engine, 'default', 'enable')).toMatchObject({ queued_catch_up: 1, catch_up: { sources: ['default'] } });
    // One that was already queued when the source became a mirror is skipped by the worker.
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw(`UPDATE persistence_effects SET state='queued',outcome=NULL,next_attempt_at=now() WHERE source_id='work' AND kind='git'`);
    });
    await settleManagedGitEffects(engine, 'default'); await settleManagedGitEffects(engine, 'work');
    expect(pushed(root)).toEqual(['notes/topics/alpha.md']);
  }), 180_000);

  for (const [name, change] of [['is being handed over', "state='draining'"], ['belongs to another computer', 'owner_host_id=gen_random_uuid()']] as const)
    test(`a checkout that ${name} by the time its pages are queued is left alone`, () => twoSources(async brain => {
      const { engine } = brain;
      await save(brain, 'work', 'topics/beta');
      await disposePersistenceConsumer(engine);
      await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
      let handedOver = false;
      const racing = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key);
        if (key === 'transaction') return async (...args: unknown[]) => {
          if (!handedOver) { handedOver = true; await target.executeRaw(`UPDATE persistence_worktrees SET ${change}`); }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      expect(await catchUpEnabledWorktrees(racing, localHostId())).toBe(0);
      expect(handedOver).toBe(true);
    }), 180_000);

  test('Git is turned on after the owner read that it was off and before it recorded the page as skipped', () => twoSources(async brain => {
    const { engine, root } = brain;
    let applied: Record<string, any> | undefined;
    installFaultHook(async point => { if (point === 'effect:git:mid' && !applied) { applied = {}; applied = await setting(engine, 'work', 'enable'); } });
    try {
      await save(brain, 'default', 'topics/alpha');
      await waitFor(() => pushed(root).length > 0, { timeoutMs: 20_000, label: 'the page on the remote' });
    } finally { installFaultHook(undefined); }
    expect(applied).toMatchObject({ applied: true, queued_catch_up: 0 });
    expect(pushed(root)).toEqual(['notes/topics/alpha.md']);
  }), 180_000);

  test('the owner records the page as skipped after the command looked what was skipped and before it turned Git on', () => twoSources(async brain => {
    const { engine, root } = brain;
    const skipped = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    installFaultHook(async point => { if (point === 'effect:git:mid') { reached.resolve(); await skipped.promise; } });
    try {
      const saved = save(brain, 'default', 'topics/alpha');
      await reached.promise;
      const racing = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key);
        if (key === 'transaction') return async (...args: unknown[]) => {
          skipped.resolve();
          await saved;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      expect(await setting(racing, 'work', 'enable')).toMatchObject({ applied: true, queued_catch_up: 1, catch_up: { planned: 1, paths: ['notes/topics/alpha.md'] } });
    } finally { installFaultHook(undefined); skipped.resolve(); }
    await settleManagedGitEffects(engine);
    expect(pushed(root)).toEqual(['notes/topics/alpha.md']);
  }), 180_000);

  test('Git is turned off and on again while the owner works through several pages: none of them is left out', () => twoSources(async brain => {
    const { engine, root } = brain, names = ['alpha', 'beta', 'gamma'];
    const of = async (column: string) => (await engine.executeRaw<{ is: string }>(`SELECT ${column} AS is FROM ${column === 'state' ? "persistence_effects WHERE kind='git'" : 'persistence_host_bindings'}`)).map(row => row.is);
    for (const name of names) await save(brain, 'default', `topics/${name}`);
    await disposePersistenceConsumer(engine);
    expect(await setting(engine, 'default', 'enable')).toMatchObject({ queued_catch_up: 3 });
    const lock = (await acquireWorktree((await getWorktreeBinding(engine, 'default', localHostId()))!, 0, undefined, engine))!;
    let recorded = 0, again: Record<string, any> | undefined;
    installFaultHook(async point => { if (point === 'effect:git:mid' && ++recorded === 2) again = await setting(engine, 'default', 'enable'); });
    try {
      const pass = runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
      await waitFor(async () => (await of('state')).every(state => state === 'running'), { timeoutMs: 20_000, label: 'the owner has all three pages' });
      const off = setting(engine, 'default', 'disable');
      await waitFor(async () => (await of('git_durability')).every(is => is === 'disabled'), { timeoutMs: 20_000, label: 'Git is off' });
      await lock.release();
      await pass; await off;
    } finally { installFaultHook(undefined); }
    expect(again).toMatchObject({ applied: true, queued_catch_up: 1 });
    await settleManagedGitEffects(engine);
    expect(pushed(root)).toEqual(names.map(name => `notes/topics/${name}.md`));
  }), 180_000);

  test('Git is turned off and on again between the commit and its push: the commit is pushed', () => twoSources(async brain => {
    const { engine, root } = brain;
    await save(brain, 'default', 'topics/alpha');
    await disposePersistenceConsumer(engine);
    await setting(engine, 'default', 'enable');
    const before = git(root, 'rev-parse', 'HEAD');
    let off: Promise<unknown> | undefined, again: Record<string, any> | undefined;
    const isOff = async () => (await engine.executeRaw<{ is: string }>('SELECT git_durability AS is FROM persistence_host_bindings')).every(row => row.is === 'disabled');
    // The owner asks for the setting once more before it pushes, and by then the page is committed.
    const watched = new Proxy(engine, { get: (target, key) => {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== 'function') return value;
      return key !== 'getWorktreeBinding' ? value.bind(target) : async (...args: unknown[]) => {
        if (!off && git(root, 'rev-parse', 'HEAD') !== before) {
          off = setting(engine, 'default', 'disable');
          await waitFor(isOff, { timeoutMs: 20_000, label: 'Git is off' });
        }
        return value.apply(target, args);
      };
    } });
    installFaultHook(async point => { if (off && !again && point === 'effect:git:mid') again = await setting(engine, 'default', 'enable'); });
    try { await runPersistenceEffects(watched, { engine: engine.kind }, { hostId: localHostId(), limit: 10 }); await off; } finally { installFaultHook(undefined); }
    expect([again, git(root, 'rev-parse', 'HEAD') === before]).toEqual([expect.objectContaining({ applied: true, queued_catch_up: 0 }), false]);
    await settleManagedGitEffects(engine);
    expect(pushed(root)).toEqual(['notes/topics/alpha.md']);
  }), 180_000);

  test('Git is turned off and on again while the owner works through a write of two pages: both are committed', () => twoSources(async brain => {
    const { engine, ctx, root } = brain;
    const files = ['notes/memory/unattributed.md', 'notes/notes/a.md'];
    expect(await call(ctx, 'put_page', { slug: 'notes/a', content: SUPERSEDED })).toMatchObject({ state: 'committed' });
    expect(await call(ctx, 'remember', { fact: CLAIM, provenance: 'test', visibility: 'world', infer_entity: false })).toMatchObject({ state: 'committed' });
    await setting(engine, 'default', 'enable');
    await settleManagedGitEffects(engine);
    await setting(engine, 'default', 'disable');
    const [fact] = await engine.executeRaw<{ id: string }>("SELECT id::text AS id FROM facts WHERE source_id='default' AND entity_slug IS NULL AND fact=$1 AND expired_at IS NULL", [CLAIM]);
    expect(await call(ctx, 'forget', { id: fact!.id })).toMatchObject({ state: 'committed', expired: true });
    await settleManagedGitEffects(engine);
    await disposePersistenceConsumer(engine);
    expect(await setting(engine, 'default', 'enable')).toMatchObject({ queued_catch_up: 1 });
    const is = async (sql: string) => (await engine.executeRaw<{ is: boolean }>(sql))[0]!.is;
    const lock = (await acquireWorktree((await getWorktreeBinding(engine, 'default', localHostId()))!, 0, undefined, engine))!;
    let again: Record<string, any> | undefined;
    installFaultHook(async point => { if (point === 'effect:git:mid' && !again) { again = {}; again = await setting(engine, 'default', 'enable'); } });
    try {
      const pass = runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
      await waitFor(() => is("SELECT count(*)=1 AS is FROM persistence_effects WHERE kind='git' AND state='running'"), { timeoutMs: 20_000, label: 'the owner has the write' });
      const off = setting(engine, 'default', 'disable');
      await waitFor(() => is("SELECT bool_and(git_durability='disabled') AS is FROM persistence_host_bindings"), { timeoutMs: 20_000, label: 'Git is off' });
      await lock.release();
      await pass; await off;
    } finally { installFaultHook(undefined); }
    expect(again).toMatchObject({ applied: true, queued_catch_up: 0 });
    await settleManagedGitEffects(engine);
    for (const file of files) expect(git(root, 'show', `origin/main:${file}`)).toContain('forgotten:');
  }), 180_000);

  test('a file edited by hand since does not hold back the other page of the same write', () => twoSources(async brain => {
    const { engine, ctx, root } = brain;
    await setting(engine, 'default', 'enable');
    expect(await call(ctx, 'put_page', { slug: 'notes/a', content: SUPERSEDED })).toMatchObject({ state: 'committed' });
    expect(await call(ctx, 'remember', { fact: CLAIM, provenance: 'test', visibility: 'world', infer_entity: false })).toMatchObject({ state: 'committed' });
    await settleManagedGitEffects(engine);
    await setting(engine, 'default', 'disable');
    const [fact] = await engine.executeRaw<{ id: string }>(
      `SELECT id::text AS id FROM facts WHERE source_id='default' AND entity_slug IS NULL AND fact=$1 AND expired_at IS NULL`, [CLAIM]);
    expect(await call(ctx, 'forget', { id: fact!.id })).toMatchObject({ state: 'committed', expired: true });
    await settleManagedGitEffects(engine);
    const [first, second] = await targets(engine);
    const edited = join(root, 'notes', `${first}.md`);
    writeFileSync(edited, `${readFileSync(edited, 'utf8')}\nMy own line.\n`);

    await setting(engine, 'default', 'enable');
    await settleManagedGitEffects(engine);
    expect(git(root, 'show', `origin/main:notes/${second}.md`)).toContain('forgotten:');
    expect(git(root, 'show', `origin/main:notes/${first}.md`)).not.toContain('My own line.');
    expect(readFileSync(edited, 'utf8')).toContain('My own line.');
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
