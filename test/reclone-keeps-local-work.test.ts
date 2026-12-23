/**
 * #13737: `gbrain sources reclone` deletes the old checkout, but its manifest covers only the files Git tracks. The command
 * refuses and names what a fresh clone would not have: files not in Git, stashes, commits on another branch, and work added
 * while the clone runs. Real Git repositories; the only replaced step is the download, a `git clone` of a local repository.
 * PGLite always; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runManagedSourceClone, type CloneLifecycleHooks } from '../src/core/persistence/topology-clone.ts';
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

  interface Fixture { checkout: string; reclone(hooks?: CloneLifecycleHooks, dryRun?: boolean): Promise<Record<string, unknown>> }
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
        await run({ checkout, reclone: async (hooks = {}, dryRun = false) => {
          const requestId = randomUUID(), input = { operation: 'reclone' as const, sourceId: 'team', requestId, ...(dryRun ? { dryRun } : {}) };
          return runManagedSourceClone(engine, input, await topologyPrincipal(engine), requestId, { operation: 'reclone', sourceId: 'team' }, {
            clone: async (_url, stage) => { execFileSync('git', ['clone', '-q', remote, stage], { stdio: 'ignore' }); }, ...hooks });
        } });
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  const beside = (checkout: string) => readdirSync(dirname(checkout)).filter(name => name.startsWith('.gbrain-clone-') || name.includes('.gbrain-old-'));

  const only: Array<[string, string, (checkout: string) => void]> = [
    ['a page gbrain saved and nobody committed', 'notes/beta.md', c => { mkdirSync(join(c, 'notes')); writeFileSync(join(c, 'notes', 'beta.md'), '# Beta\n'); }],
    ['a stash', 'a Git stash', c => { writeFileSync(join(c, 'alpha.md'), '# Alpha\nstashed\n'); git(c, 'stash', 'push', '-q'); }],
    ['a commit on another branch', 'commits on branch draft', c => {
      git(c, 'checkout', '-qb', 'draft'); writeFileSync(join(c, 'draft.md'), 'draft\n'); git(c, 'add', '.'); git(c, 'commit', '-qm', 'draft'); git(c, 'checkout', '-q', 'main'); }],
    ['a commit under a tag', 'commits under refs/tags/kept', c => {
      git(c, 'checkout', '-q', '--detach'); writeFileSync(join(c, 'tagged.md'), 'tagged\n'); git(c, 'add', '.'); git(c, 'commit', '-qm', 'tagged'); git(c, 'tag', 'kept'); git(c, 'checkout', '-q', 'main'); }],
  ];
  for (const [what, name, add] of only) test(`${what}: refused, named and kept`, () => fixture(async ({ checkout, reclone }) => {
    add(checkout);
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

  test('control: a commit on the checked-out branch that was not pushed is still refused', () => fixture(async ({ checkout, reclone }) => {
    writeFileSync(join(checkout, 'local.md'), 'committed only here\n'); git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'local');
    expect(await reclone()).toMatchObject({ state: 'failed', write_error: 'writer_manifest_mismatch' });
    expect(existsSync(join(checkout, 'local.md'))).toBe(true);
  }), T);

  test('control: a clean checkout is replaced, also with ignored files, a pushed branch and a branch of old commits', () => fixture(async ({ checkout, reclone }) => {
    mkdirSync(join(checkout, 'cache')); writeFileSync(join(checkout, 'cache', 'x'), 'ignored\n');
    git(checkout, 'branch', 'old', 'HEAD');
    git(checkout, 'checkout', '-qb', 'pushed'); writeFileSync(join(checkout, 'p.md'), 'p\n'); git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'p');
    git(checkout, 'push', '-q', '-u', 'origin', 'pushed'); git(checkout, 'checkout', '-q', 'main');
    expect(await reclone()).toMatchObject({ state: 'committed', cloned: true });
    expect(existsSync(join(checkout, 'cache'))).toBe(false);
    expect(readFileSync(join(checkout, 'alpha.md'), 'utf8')).toBe('# Alpha\n');
    expect(beside(checkout)).toEqual([]);
  }), T);
});
