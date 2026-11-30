/**
 * A checkout restored at its recorded path (a backup or snapshot restore, a container rebuilt from a copy) is a new
 * directory carrying its own ownership stamp and the reservation beside it. When its Git HEAD contains the commit the
 * brain last synced from it, the next managed write re-stamps it and goes on; a different repository, a checkout the
 * brain never synced, a HEAD behind the synced commit, a prepared self-transfer and a host identity minted on another
 * machine keep the refusal and its deliberate self-transfer exit, and a caller that cannot verify database ownership
 * re-stamps nothing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { acquireWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { readPhysicalRootReservation, readPhysicalRootStamp } from '../src/core/persistence/physical-root-record.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { localHostIdentity } from '../src/core/persistence/identity.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { reviewedWriterIntent } from './helpers/writer-admin-intent.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
};
function commitRepo(root: string, file: string, body: string): string {
  if (!statSync(join(root, '.git'), { throwIfNoEntry: false })) git(root, 'init', '-q');
  writeFileSync(join(root, file), body);
  git(root, 'add', file);
  git(root, 'commit', '-qm', file);
  return git(root, 'rev-parse', 'HEAD');
}
/** Copies the checkout aside, removes it and puts the copy back: the same bytes in a directory with a new inode. */
function restoreRoot(root: string, replace?: (copy: string) => void): void {
  const before = statSync(root, { bigint: true }).ino, copy = `${root}.restore-${randomUUID().slice(0, 8)}`;
  const cp = spawnSync('cp', ['-a', root, copy]);
  if (cp.status !== 0) throw new Error('fixture: cp -a failed');
  replace?.(copy);
  rmSync(root, { recursive: true });
  renameSync(copy, root);
  if (statSync(root, { bigint: true }).ino === before) throw new Error('fixture: the restored directory kept its inode');
}

for (const kind of testBackends()) describe(`checkout restored at its recorded path (${kind})`, () => {
  const directory = mkdtempSync(join(tmpdir(), 'gbrain-restored-root-'));
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); if (close) await close(); else await engine.disconnect(); rmSync(directory, { recursive: true, force: true }); });

  async function fixture(run: (f: { root: string; source: string; head: string; binding: NonNullable<Awaited<ReturnType<typeof getWorktreeBinding>>> }) => Promise<void>,
    opts: { synced?: boolean } = {}) {
    const home = join(directory, randomUUID()), root = join(home, 'checkout'); mkdirSync(root, { recursive: true });
    const head = commitRepo(root, 'note.md', 'Canonical example');
    const source = `restored-${randomUUID().slice(0, 8)}`;
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,last_commit) VALUES($1,$1,$2,$3)', [source, root, opts.synced === false ? null : head]);
    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined }, async () => {
      await runPersistenceAdministration(engine, 'writer_claim', { source_id: source, path: root, ...await reviewedWriterIntent(engine, 'writer_claim') });
      await run({ root, source, head, binding: (await getWorktreeBinding(engine, source))! });
    });
  }

  test('a restore whose history holds the synced commit is re-stamped on the next managed write', () => fixture(async f => {
    const before = readPhysicalRootReservation(f.root)!;
    restoreRoot(f.root);
    commitRepo(f.root, 'later.md', 'A commit made after the restore');
    await expect(acquireWorktree(f.binding)).rejects.toMatchObject({ code: 'recovery_required', detail: 'physical_root_directory_changed' });
    const lock = await acquireWorktree(f.binding, 0, undefined, engine);
    expect(lock).not.toBeNull();
    await lock?.release();
    const live = statSync(f.root, { bigint: true }), stamp = readPhysicalRootStamp(f.root)!, after = readPhysicalRootReservation(f.root)!;
    expect(stamp.inode).toBe(live.ino.toString());
    expect(after.initialInode).toBe(live.ino.toString());
    expect({ ...after, initialDevice: null, initialInode: null, initialBirth: null }).toEqual({ ...before, initialDevice: null, initialInode: null, initialBirth: null });
    const again = await acquireWorktree(f.binding); expect(again).not.toBeNull(); await again?.release();
  }));

  test('a different repository restored with the stamp keeps the refusal', () => fixture(async f => {
    restoreRoot(f.root, copy => {
      rmSync(join(copy, '.git'), { recursive: true });
      commitRepo(copy, 'other.md', 'Another project entirely');
    });
    await expect(acquireWorktree(f.binding, 0, undefined, engine)).rejects.toMatchObject({ code: 'recovery_required', detail: 'physical_root_directory_changed' });
    expect(readPhysicalRootStamp(f.root)!.inode).not.toBe(statSync(f.root, { bigint: true }).ino.toString());
  }));

  test('a checkout with no Git history keeps the refusal', () => fixture(async f => {
    restoreRoot(f.root, copy => rmSync(join(copy, '.git'), { recursive: true }));
    await expect(acquireWorktree(f.binding, 0, undefined, engine)).rejects.toMatchObject({ code: 'recovery_required', detail: 'physical_root_directory_changed' });
  }));

  test('a restore whose HEAD is behind the synced commit keeps the refusal', () => fixture(async f => {
    const later = commitRepo(f.root, 'later.md', 'Synced after the backup');
    await engine.executeRaw('UPDATE sources SET last_commit=$2 WHERE id=$1', [f.source, later]);
    restoreRoot(f.root, copy => { git(copy, 'branch', '-q', 'kept', later); git(copy, 'reset', '-q', '--hard', f.head); });
    await expect(acquireWorktree(f.binding, 0, undefined, engine)).rejects.toMatchObject({ code: 'recovery_required', detail: 'physical_root_directory_changed' });
  }));

  test('a restore during a prepared self-transfer keeps the refusal', () => fixture(async f => {
    restoreRoot(f.root);
    await engine.executeRaw(`UPDATE persistence_worktrees SET manifest=COALESCE(manifest,'{}'::jsonb) || '{"self_transfer":true}'::jsonb WHERE id=$1::uuid`, [f.binding.worktree_id]);
    await expect(acquireWorktree(f.binding, 0, undefined, engine)).rejects.toMatchObject({ code: 'recovery_required', detail: 'physical_root_directory_changed' });
  }));

  test('a brain whose host identity was minted on another machine keeps the refusal', () => fixture(async f => {
    const identity = localHostIdentity();
    const file = JSON.parse(readFileSync(identity.path, 'utf8'));
    writeFileSync(identity.path, JSON.stringify({ ...file, minted_under: { ...file.minted_under, hostname: 'another-host.example' } }));
    restoreRoot(f.root);
    await expect(acquireWorktree(f.binding, 0, undefined, engine)).rejects.toMatchObject({ code: 'recovery_required', detail: 'physical_root_directory_changed' });
  }));

  test('a source the brain never synced keeps the refusal', () => fixture(async f => {
    restoreRoot(f.root);
    await expect(acquireWorktree(f.binding, 0, undefined, engine)).rejects.toMatchObject({ code: 'recovery_required', detail: 'physical_root_directory_changed' });
  }, { synced: false }));
});
