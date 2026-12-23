/**
 * #13737: `gbrain sources reclone` deletes the old checkout, but its manifest covers only the files Git tracks. The command
 * refuses and names what a fresh clone would not have: files not in Git, staged content, stashes, branches and tags the remote
 * doesn't have now, linked working copies, and work added while the clone runs. Real Git repositories; the two replaced steps
 * are the download, a `git clone` of a local repository, and reading that repository's branches and tags.
 * PGLite always; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runManagedSourceClone, type CloneLifecycleHooks } from '../src/core/persistence/topology-clone.ts';
import { readRemoteTips } from '../src/core/persistence/checkout-local-work.ts';
import { recoverSourceTopologies } from '../src/core/persistence/topology-recovery.ts';
import { topologyPrincipal } from '../src/core/persistence/topology-locks.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const T = 60_000;
const databaseUrl = process.env.DATABASE_URL;

for (const flavor of ['pglite', ...(databaseUrl ? ['postgres'] : [])]) describe(`sources reclone keeps what only the checkout holds (${flavor})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (flavor === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(databaseUrl!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); if (close) await close(); else await engine.disconnect(); });

  interface Fixture { checkout: string; remote: string; reclone(hooks?: CloneLifecycleHooks, dryRun?: boolean): Promise<Record<string, unknown>> }
  async function fixture(run: (f: Fixture) => Promise<void>): Promise<void> {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-reclone-')));
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        await resetPgliteState(engine as PGLiteEngine);
        await registerLocalWriter(engine, 'cli');
        const remote = join(home, 'remote.git'), checkout = join(home, '.gbrain', 'clones', 'team');
        mkdirSync(dirname(checkout), { recursive: true });
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
        execFileSync('git', ['clone', '-q', remote, checkout], { stdio: 'ignore' });
        git(checkout, 'checkout', '-qB', 'main');
        writeFileSync(join(checkout, 'alpha.md'), '# Alpha\n');
        writeFileSync(join(checkout, '.gitignore'), 'cache/\n');
        git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'pushed'); git(checkout, 'push', '-q', '-u', 'origin', 'main');
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          ['team', checkout, JSON.stringify({ managed_clone: true, remote_url: 'https://example.invalid/team.git' })]);
        await claimWorktree(engine, 'team', checkout);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await run({ checkout, remote, reclone: async (hooks = {}, dryRun = false) => {
          const requestId = randomUUID(), input = { operation: 'reclone' as const, sourceId: 'team', requestId, ...(dryRun ? { dryRun } : {}) };
          return runManagedSourceClone(engine, input, await topologyPrincipal(engine), requestId, { operation: 'reclone', sourceId: 'team' }, {
            clone: async (_url, stage) => { execFileSync('git', ['clone', '-q', remote, stage], { stdio: 'ignore' }); },
            remoteTips: () => new Set(git(remote, 'for-each-ref', '--format=%(objectname)').split('\n')), ...hooks });
        } });
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  const beside = (checkout: string) => readdirSync(dirname(checkout)).filter(name => name.startsWith('.gbrain-clone-') || name.includes('.gbrain-old-'));

  const save = (checkout: string, name: string, text = `${name}\n`) => { mkdirSync(dirname(join(checkout, name)), { recursive: true }); writeFileSync(join(checkout, name), text); };
  const commit = (checkout: string, name: string) => { save(checkout, name); git(checkout, 'add', name); git(checkout, 'commit', '-qm', name); };
  /** A commit on `branch` alone; `main` stays checked out. */
  const onBranch = (checkout: string, branch: string) => { git(checkout, 'checkout', '-qb', branch); commit(checkout, `${branch}.md`); git(checkout, 'checkout', '-q', 'main'); };
  const stash = (checkout: string, text: string) => { save(checkout, 'alpha.md', text); git(checkout, 'stash', 'push', '-q'); };
  const only: Array<[string, string, (checkout: string, remote: string) => void]> = [
    ['a page gbrain saved and nobody committed', 'notes/beta.md', c => save(c, 'notes/beta.md')],
    ['a file in a folder named like a gbrain marker', 'notes/.gbrain-managed/note.md', c => save(c, 'notes/.gbrain-managed/note.md')],
    ['the same file after git add', 'notes/.gbrain-managed/note.md', c => { save(c, 'notes/.gbrain-managed/note.md'); git(c, 'add', '.'); }],
    ['an edit of such a file that was pushed before', 'notes/.gbrain-managed/note.md', c => { commit(c, 'notes/.gbrain-managed/note.md'); git(c, 'push', '-q'); save(c, 'notes/.gbrain-managed/note.md', 'edited\n'); }],
    ['a staged edit that is no longer on disk', 'the staged version of alpha.md', c => { save(c, 'alpha.md', '# Alpha\ndraft\n'); git(c, 'add', 'alpha.md'); save(c, 'alpha.md', '# Alpha\n'); }],
    ['a staged new file that is no longer on disk', 'the staged version of new.md', c => { save(c, 'new.md'); git(c, 'add', 'new.md'); rmSync(join(c, 'new.md')); }],
    ['a stash', 'a Git stash', c => stash(c, 'stashed\n')],
    ['an older stash behind one that was pushed', 'a Git stash', c => { stash(c, 'first\n'); stash(c, 'second\n'); git(c, 'push', '-q', 'origin', 'refs/stash:refs/heads/saved'); }],
    ['a commit on another branch', 'commits on branch draft', c => onBranch(c, 'draft')],
    ['a branch the remote has deleted since', 'commits on branch draft', (c, remote) => { onBranch(c, 'draft'); git(c, 'push', '-q', 'origin', 'draft'); git(remote, 'branch', '-qD', 'draft'); }],
    ['a branch the checked-out branch follows', 'commits on branch draft', c => { onBranch(c, 'draft'); git(c, 'branch', '-q', '--set-upstream-to=draft', 'main'); }],
    ['a branch only fetched, which the remote has deleted since', 'commits of origin/draft', (c, remote) => {
      onBranch(c, 'draft'); git(c, 'push', '-q', 'origin', 'draft'); git(c, 'branch', '-qD', 'draft'); git(remote, 'branch', '-qD', 'draft'); }],
    ['a branch that was merged and taken back without a push', 'commits on branch draft', c => { onBranch(c, 'draft'); git(c, 'merge', '-q', '--no-ff', '-m', 'merge', 'draft'); git(c, 'revert', '-m', '1', '--no-edit', 'HEAD'); }],
    ['a commit under a tag', 'the tag kept', c => { git(c, 'checkout', '-q', '--detach'); commit(c, 'tagged.md'); git(c, 'tag', 'kept'); git(c, 'checkout', '-q', 'main'); }],
    ['a note in a tag on a pushed commit', 'the tag kept', c => { git(c, 'tag', '-a', 'kept', '-m', 'a note'); }],
    ['a tag on a file', 'the tag kept', c => { save(c, 'x'); git(c, 'tag', 'kept', git(c, 'hash-object', '-w', 'x')); rmSync(join(c, 'x')); }],
    ['a linked working copy', 'other', c => { const other = join(c, '..', '..', 'other'); git(c, 'worktree', 'add', '-q', '--detach', other); commit(other, 'elsewhere.md'); }],
  ];
  for (const [what, name, add] of only) test(`${what}: refused, named and kept`, () => fixture(async ({ checkout, remote, reclone }) => {
    add(checkout, remote);
    const before = [git(checkout, 'for-each-ref'), git(checkout, 'status', '--porcelain')];
    for (const dryRun of [true, false]) {
      const error = await reclone({}, dryRun).then(() => null, e => e as { code?: string; suggestion?: string });
      expect(error?.code).toBe('writer_manifest_mismatch');
      expect(error?.suggestion).toContain(name);
    }
    expect([git(checkout, 'for-each-ref'), git(checkout, 'status', '--porcelain')]).toEqual(before);
    expect((await getWorktreeBinding(engine, 'team'))!.state).toBe('active');
  }), T);

  test('a note saved while the clone runs: rolled back, and the checkout stays', () => fixture(async ({ checkout, reclone }) => {
    const result = await reclone({ boundary: async at => { if (at === 'prepared') writeFileSync(join(checkout, 'late.md'), 'saved during the clone\n'); } });
    expect(result).toMatchObject({ state: 'failed', write_error: 'source_changed' });
    expect(readFileSync(join(checkout, 'late.md'), 'utf8')).toBe('saved during the clone\n');
    expect(beside(checkout)).toEqual([]);
    expect((await getWorktreeBinding(engine, 'team'))!.state).toBe('active');
  }), T);

  test('a note written into the old checkout after the swap keeps that folder until the note is moved', () => fixture(async ({ checkout, reclone }) => {
    let old = '';
    const error = await reclone({ boundary: async at => {
      if (at !== 'new_moved') return;
      old = join(dirname(checkout), beside(checkout).find(name => name.includes('.gbrain-old-'))!);
      writeFileSync(join(old, 'late.md'), 'saved after the swap\n');
    } }).then(() => null, e => e as { code?: string; suggestion?: string });
    expect(error?.code).toBe('recovery_required');
    expect(error?.suggestion).toContain('late.md');
    expect(existsSync(join(old, 'late.md'))).toBe(true);
    rmSync(join(old, 'late.md'));
    await recoverSourceTopologies(engine);
    expect(existsSync(old)).toBe(false);
    expect((await getWorktreeBinding(engine, 'team'))!.state).toBe('active');
  }), T);

  test('a note written into the new checkout before the swap is taken back stays', () => fixture(async ({ checkout, reclone }) => {
    const error = await reclone({ boundary: async at => {
      if (at !== 'new_moved') return;
      writeFileSync(join(checkout, 'late.md'), 'saved after the swap\n');
      throw Object.assign(new Error('the source changed'), { code: 'source_changed' });
    } }).then(() => null, e => e as { code?: string; suggestion?: string });
    expect(error?.code).toBe('recovery_required');
    expect(error?.suggestion).toContain('late.md');
    expect(readFileSync(join(checkout, 'late.md'), 'utf8')).toBe('saved after the swap\n');
    rmSync(join(checkout, 'late.md'));
    await recoverSourceTopologies(engine);
    expect(beside(checkout)).toEqual([]);
    expect((await getWorktreeBinding(engine, 'team'))!.state).toBe('active');
  }), T);

  test('a rollback that stopped between its two renames keeps a note saved into the new checkout', () => fixture(async ({ checkout, reclone }) => {
    const alpha = join(checkout, 'alpha.md');
    await expect(reclone({ boundary: async at => {
      if (at !== 'new_moved') return;
      writeFileSync(alpha, 'changed for a moment\n');
      throw Object.assign(new Error('the source changed'), { code: 'source_changed' });
    } })).rejects.toMatchObject({ code: 'recovery_required' });
    const [{ recovery }] = await engine.executeRaw<{ recovery: { stage: string; phase: string } }>('SELECT recovery FROM persistence_topology_changes WHERE recovery IS NOT NULL') as [{ recovery: { stage: string; phase: string } }];
    expect(recovery.phase).toBe('aborting');
    writeFileSync(alpha, '# Alpha\n');
    renameSync(checkout, recovery.stage);
    save(recovery.stage, 'late.md');
    await recoverSourceTopologies(engine);
    expect(existsSync(join(recovery.stage, 'late.md'))).toBe(true);
    rmSync(join(recovery.stage, 'late.md'));
    await recoverSourceTopologies(engine);
    expect(beside(checkout)).toEqual([]);
    expect((await getWorktreeBinding(engine, 'team'))!.state).toBe('active');
  }), T);

  test('an older gbrain that is still running refuses the record of a reclone instead of deleting the folder', () => fixture(async ({ reclone }) => {
    let version: unknown;
    await reclone({ boundary: async at => {
      if (at === 'prepared') [{ version }] = await engine.executeRaw<{ version: string }>("SELECT recovery->>'version' AS version FROM persistence_topology_changes WHERE recovery IS NOT NULL") as [{ version: string }];
    } });
    expect(version).toBe('2'); // it accepts 1 only
  }), T);

  for (const [what, name, change] of [
    ['a note saved', 'late.md', (c: string) => save(c, 'late.md')],
    ['an edit of a page', 'changed, so it was not removed', (c: string) => save(c, 'alpha.md', 'edited\n')],
    ['a stash made', 'a Git stash', (c: string) => stash(c, 'stashed\n')],
  ] as const) test(`${what} while the remote is asked about branches is seen`, () => fixture(async ({ checkout, remote, reclone }) => {
    git(checkout, 'branch', 'old');
    let asked = 0;
    const remoteTips = () => {
      if (++asked === 3) change(join(dirname(checkout), beside(checkout).find(name => name.includes('.gbrain-old-'))!));
      return new Set(git(remote, 'for-each-ref', '--format=%(objectname)').split('\n'));
    };
    await expect(reclone({ remoteTips })).rejects.toMatchObject({ code: 'recovery_required', suggestion: expect.stringContaining(name) });
    expect(asked).toBeGreaterThanOrEqual(3);
  }), T);

  test('a branch is not taken as pushed when the remote cannot be read', () => fixture(async ({ checkout, reclone }) => {
    onBranch(checkout, 'draft'); git(checkout, 'push', '-q', 'origin', 'draft');
    const error = await reclone({ remoteTips: () => null }).then(() => null, e => e as { suggestion?: string });
    expect(error?.suggestion).toContain('commits on branch draft');
  }), T);

  test('the remote is asked for its branches and tags; one that cannot be read answers nothing', () => fixture(async ({ checkout, remote }) => {
    await withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
      expect(readRemoteTips(remote)).toEqual(new Set([git(checkout, 'rev-parse', 'main')]));
      expect(readRemoteTips(join(remote, 'missing'))).toBeNull();
    });
  }), T);

  test.skipIf(existsSync(join(import.meta.dir, 'RECLONE-KEEPS-LOCAL-WORK.TEST.TS')))('a file whose name differs only by case from one in Git', () => fixture(async ({ checkout, reclone }) => {
    git(checkout, 'config', 'core.ignoreCase', 'true'); save(checkout, 'ALPHA.md');
    const error = await reclone().then(() => null, e => e as { suggestion?: string });
    expect(error?.suggestion).toContain('ALPHA.md');
  }), T);

  test('control: a commit on the checked-out branch that was not pushed is still refused', () => fixture(async ({ checkout, reclone }) => {
    writeFileSync(join(checkout, 'local.md'), 'committed only here\n'); git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'local');
    expect(await reclone()).toMatchObject({ state: 'failed', write_error: 'writer_manifest_mismatch' });
    expect(existsSync(join(checkout, 'local.md'))).toBe(true);
  }), T);

  test('control: a clean checkout is replaced, also with ignored files, a pushed branch and tag, and a branch of old commits', () => fixture(async ({ checkout, reclone }) => {
    save(checkout, 'cache/x');
    git(checkout, 'branch', 'old', 'HEAD');
    onBranch(checkout, 'pushed'); git(checkout, 'tag', '-a', 'v1', '-m', 'v1', 'pushed'); git(checkout, 'push', '-q', 'origin', 'pushed', 'v1');
    expect(await reclone()).toMatchObject({ state: 'committed', cloned: true });
    expect(existsSync(join(checkout, 'cache'))).toBe(false);
    expect(readFileSync(join(checkout, 'alpha.md'), 'utf8')).toBe('# Alpha\n');
    expect(beside(checkout)).toEqual([]);
  }), T);

  test('control: a checkout gbrain itself cloned (one branch, no history) is replaced when its other branch and tag were pushed', () => fixture(async ({ checkout, remote, reclone }) => {
    const clone = async (_url: string, stage: string) => { execFileSync('git', ['clone', '-q', '--depth=1', `file://${remote}`, stage], { stdio: 'ignore' }); };
    expect(await reclone({ clone })).toMatchObject({ state: 'committed' });
    onBranch(checkout, 'draft'); git(checkout, 'push', '-q', 'origin', 'draft');
    onBranch(checkout, 'tagged'); git(checkout, 'tag', 'v1', 'tagged'); git(checkout, 'push', '-q', 'origin', 'v1'); git(checkout, 'branch', '-qD', 'tagged');
    expect(await reclone({ clone })).toMatchObject({ state: 'committed' });
  }), T);
});
