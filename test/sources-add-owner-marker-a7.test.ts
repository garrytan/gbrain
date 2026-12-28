/**
 * GST-4933 (Prompt 1 Section A Item 7, scope a7-marker: A1):
 * Keeps the parent-directory physical-root reservation (`.gbrain-owner-<sha256(root)>.json`)
 * intact by design and pins the three user-facing fixes around it:
 *   (a) Untracked subdirectories inside an enclosing Git repo (e.g. dotfiles $HOME)
 *       stay rooted at their own directory on `sources add --force`, `claimWorktree`,
 *       `claimedWorktreeRoot`, and plain-directory `sync`, instead of hoisting markers
 *       into the enclosing Git repo and blocking unrelated sibling folders.
 *   (b) Read-only classic/`--db-only` `gbrain import <dir>` succeeds when every covering
 *       marker names a verified foreign `brain_id` and this brain has no overlapping
 *       registered `local_path`, while failing closed on same-brain, overlapping,
 *       unverified/empty, world-readable, symlinked, or mixed markers (and on writes).
 *   (c) Foreign-owner `sources add` / `writer claim` refusals (real and dry-run) name
 *       the blocking parent reservation/stamp path, owning `brain_id`, and safe exits
 *       (`gbrain import`, deactivate, or retired-brain cleanup), while keeping
 *       `automaticClaim` (remote write path) path-free and foreign-id-free.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runImport, ImportAbortError } from '../src/commands/import.ts';
import { reconcileSources } from '../src/commands/sources-git-reconcile.ts';
import { performSync } from '../src/commands/sync.ts';
import { plainDirectorySyncRoot } from '../src/commands/sync/plain-directory.ts';
import { withSourceFilesystemLock } from '../src/core/minions/source-filesystem.ts';
import { assertLegacyFilesystemWriter } from '../src/core/persistence/filesystem-guard.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { PHYSICAL_ROOT_MARKER, physicalRootReservationPath } from '../src/core/persistence/physical-root-record.ts';
import { belongsToGitCheckout, checkoutGitMetadata, enclosingRepoHasCommit, isOwnGitCheckoutRoot, recordManagedRoots, verifiedForeignRootEvidence } from '../src/core/persistence/root-registry.ts';
import { enclosedPlainRoot, foreignCheckout, gitDurabilityPolicy } from '../src/core/persistence/git-durability-policy.ts';
import { inspectDurabilityCheckout } from '../src/core/persistence/git-durability-administration.ts';
import { clearFailures, recordFailures, unacknowledgedSyncFailures } from '../src/core/sync-failure-ledger.ts';
import { refreshWorktree } from '../src/core/persistence/worktree-refresh.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { claimedWorktreeRoot } from '../src/core/persistence/topology-locks.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli.ts');

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const noteMd = (title: string, body: string) =>
  `---\ntitle: "${title}"\ntype: "note"\n---\n\n# ${title}\n\n${body}\n`;

type Refusal = {
  code?: string;
  detail?: string;
  message?: string;
  suggestion?: string;
  docs?: string;
  fix?: { ask_user?: boolean; actor?: string; user_message?: string };
};

const refusalOf = (promise: Promise<unknown>): Promise<Refusal | null> =>
  promise.then(() => null, (error: Refusal) => error);

function makeDotfilesHome(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Example');
  git(dir, 'config', 'user.email', 'example@example.invalid');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, '.bashrc'), 'export EDITOR=vi\n');
  writeFileSync(join(dir, '.gitignore'), '.gbrain/\n');
  git(dir, 'add', '.bashrc', '.gitignore');
  git(dir, 'commit', '-qm', 'dotfiles');
  return dir;
}

function runCli(home: string, args: string[]) {
  const gbrainHome = join(home, '.gbrain');
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    GBRAIN_HOME: gbrainHome,
    GBRAIN_NO_DAEMON: '1',
    GBRAIN_SKIP_POST_UPGRADE: '1',
    NO_COLOR: '1',
  };
  const proc = spawnSync(process.execPath, ['run', CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 90_000,
  });
  return {
    status: proc.status ?? -1,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

for (const kind of testBackends()) describe(`GST-4933 A7 owner-marker fixes (${kind})`, () => {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-a7-')));
  let engineA: BrainEngine;
  let engineB: BrainEngine;
  let engineClassic: BrainEngine;
  let brainIdA: string;
  let brainIdB: string;
  let brainIdClassic: string;
  let closeA: (() => Promise<void>) | undefined;
  let closeB: (() => Promise<void>) | undefined;
  let closeClassic: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    if (kind === 'postgres') {
      ({ engine: engineA, close: closeA } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      ({ engine: engineB, close: closeB } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      ({ engine: engineClassic, close: closeClassic } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    } else {
      engineA = new PGLiteEngine(); await engineA.connect({}); await engineA.initSchema();
      engineB = new PGLiteEngine(); await engineB.connect({}); await engineB.initSchema();
      engineClassic = new PGLiteEngine(); await engineClassic.connect({}); await engineClassic.initSchema();
    }
    // When GBRAIN_PGLITE_SNAPSHOT is active, every fresh PGLiteEngine clones the same snapshotted brain_id.
    // Assign distinct brain_ids so engineA, engineB, and engineClassic always represent three separate brains.
    await engineA.executeRaw('UPDATE persistence_brain SET brain_id=$1::uuid, enabled=true WHERE singleton=1', [randomUUID()]);
    await engineB.executeRaw('UPDATE persistence_brain SET brain_id=$1::uuid, enabled=true WHERE singleton=1', [randomUUID()]);
    await engineClassic.executeRaw('UPDATE persistence_brain SET brain_id=$1::uuid, enabled=false WHERE singleton=1', [randomUUID()]);
    brainIdA = (await engineA.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain WHERE singleton=1'))[0]!.id;
    brainIdB = (await engineB.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain WHERE singleton=1'))[0]!.id;
    brainIdClassic = (await engineClassic.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain WHERE singleton=1'))[0]!.id;
    expect(new Set([brainIdA, brainIdB, brainIdClassic]).size).toBe(3);
  }, 180_000);

  afterAll(async () => {
    await withEnv({ GBRAIN_HOME: scratch }, async () => {
      await disposePersistenceConsumer(engineA);
      await disposePersistenceConsumer(engineB);
      await disposePersistenceConsumer(engineClassic);
    });
    if (closeA) await closeA(); else await engineA.disconnect();
    if (closeB) await closeB(); else await engineB.disconnect();
    if (closeClassic) await closeClassic(); else await engineClassic.disconnect();
    rmSync(scratch, { recursive: true, force: true });
  });

  test('(a) untracked subdir under an enclosing Git repo stays rooted at itself, syncs as plain, and does not block a sibling brain', async () => {
    const base = join(scratch, `dotfiles-${randomUUID().slice(0, 8)}`);
    const outer = makeDotfilesHome(join(base, 'user-home'));
    const notes = join(outer, 'notes');
    const sibling = join(outer, 'sibling');
    const tracked = join(outer, 'wiki');
    const homeA = join(base, 'home-a');
    const homeB = join(base, 'home-b');
    mkdirSync(notes, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    mkdirSync(tracked, { recursive: true });
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    writeFileSync(join(notes, 'alice-example.md'), noteMd('Alice Example', 'Notes under dotfiles home.'));
    writeFileSync(join(sibling, 'bob-example.md'), noteMd('Bob Example', 'Sibling notes under dotfiles home.'));
    writeFileSync(join(tracked, 'acme-example.md'), noteMd('Acme Example', 'Tracked wiki page.'));
    git(outer, 'add', 'wiki/acme-example.md');
    git(outer, 'commit', '-qm', 'track wiki');

    // Tracked subdir still resolves to outer; untracked subdir stays at itself.
    expect(claimedWorktreeRoot(tracked)).toBe(outer);
    expect(claimedWorktreeRoot(notes)).toBe(notes);
    // A directory whose own .git has malformed HEAD falls back cleanly to itself instead of throwing.
    const damagedGit = join(base, 'damaged-git');
    mkdirSync(join(damagedGit, '.git', 'objects'), { recursive: true });
    mkdirSync(join(damagedGit, '.git', 'refs'), { recursive: true });
    writeFileSync(join(damagedGit, '.git', 'HEAD'), 'not a ref\n');
    expect(claimedWorktreeRoot(damagedGit)).toBe(damagedGit);

    const srcA = `notes-${randomUUID().slice(0, 6)}`;
    const srcB = `sib-${randomUUID().slice(0, 6)}`;
    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineA, 'cli');
      const added = await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcA, path: notes, requireGitContent: false });
      expect(added).toMatchObject({ state: 'committed' });
      const binding = await getWorktreeBinding(engineA, srcA);
      expect(binding?.local_path).toBe(notes);
      // Enclosing repo is NOT claimed or stamped.
      expect(existsSync(join(outer, PHYSICAL_ROOT_MARKER))).toBe(false);
      expect(existsSync(physicalRootReservationPath(outer))).toBe(false);
      expect(existsSync(join(outer, '.git', 'gbrain-managed.json'))).toBe(false);
      // The subdir itself holds its own stamp and sibling reservation (excluded from outer git status).
      expect(existsSync(join(notes, PHYSICAL_ROOT_MARKER))).toBe(true);
      expect(existsSync(physicalRootReservationPath(notes))).toBe(true);
      expect(git(outer, 'status', '--porcelain')).not.toContain('.gbrain-owner-');
      // Plain-directory sync works end-to-end on the untracked subdir as a plain folder instead of syncing outer.
      expect(await plainDirectorySyncRoot(engineA, { sourceId: srcA }, true)).toBe(notes);
      const synced = await performSync(engineA, { sourceId: srcA, noPull: true, noEmbed: true });
      expect(synced).toMatchObject({ status: 'synced', added: 1 });
      expect((await engineA.getPage('alice-example', { sourceId: srcA }))?.compiled_truth).toContain('Notes under dotfiles home.');
      await disposePersistenceConsumer(engineA);
    });

    // A second managed brain adds the unrelated untracked sibling cleanly.
    await withEnv({ GBRAIN_HOME: homeB, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineB, 'cli');
      const added = await runManagedSourceLifecycle(engineB, { operation: 'add', sourceId: srcB, path: sibling, requireGitContent: false });
      expect(added).toMatchObject({ state: 'committed' });
      expect((await getWorktreeBinding(engineB, srcB))?.local_path).toBe(sibling);
      await disposePersistenceConsumer(engineB);
    });

    // Unmanaged pre-activation claimWorktree also respects tracked vs untracked subdirs.
    const preUntracked = join(outer, 'pre-untracked');
    mkdirSync(preUntracked, { recursive: true });
    const preSrc = `pre-${randomUUID().slice(0, 6)}`;
    const homeClassic = join(base, 'home-classic');
    mkdirSync(homeClassic, { recursive: true });
    await withEnv({ GBRAIN_HOME: homeClassic, GBRAIN_SOURCE: undefined }, async () => {
      await engineClassic.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [preSrc, preUntracked]);
      const bound = await claimWorktree(engineClassic, preSrc, preUntracked);
      expect(bound.local_path).toBe(preUntracked);
      expect(existsSync(join(outer, PHYSICAL_ROOT_MARKER))).toBe(false);

      // Upgrade compatibility: an existing source under an enclosing repo that already synced from that repo
      // (last_commit is present in outer's Git history) stays on Git sync instead of throwing checkout_missing.
      const upgradedSrc = `upg-${randomUUID().slice(0, 6)}`;
      const upgradedDir = join(outer, 'upgraded-untracked');
      mkdirSync(upgradedDir, { recursive: true });
      const outerHead = git(outer, 'rev-parse', 'HEAD');
      await engineClassic.executeRaw('INSERT INTO sources(id,name,local_path,last_commit) VALUES($1,$1,$2,$3)', [upgradedSrc, upgradedDir, outerHead]);
      expect(await plainDirectorySyncRoot(engineClassic, { sourceId: upgradedSrc }, false)).toBeNull();

      // By contrast, a former Git repo whose .git was deleted inside an unrelated dotfiles home (last_commit not in outer)
      // still refuses checkout_missing.
      const lostSrc = `lost-${randomUUID().slice(0, 6)}`;
      const lostDir = join(outer, 'lost-repo-dir');
      mkdirSync(lostDir, { recursive: true });
      await engineClassic.executeRaw('INSERT INTO sources(id,name,local_path,last_commit) VALUES($1,$1,$2,$3)', [lostSrc, lostDir, '0123456789abcdef0123456789abcdef01234567']);
      await expect(plainDirectorySyncRoot(engineClassic, { sourceId: lostSrc }, false)).rejects.toMatchObject({
        code: 'sync_not_applicable',
        reason: 'checkout_missing',
      });
    });

    // createDirectory: true for a not-yet-existing connector dir under dotfiles home stays rooted at itself.
    const connectorDir = join(outer, '.gbrain', 'clones', `conn-${randomUUID().slice(0, 6)}`);
    const connSrc = `conn-${randomUUID().slice(0, 6)}`;
    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineA, 'cli');
      const added = await runManagedSourceLifecycle(engineA, {
        operation: 'add',
        sourceId: connSrc,
        path: connectorDir,
        createDirectory: true,
        requireGitContent: false,
      });
      expect(added).toMatchObject({ state: 'committed' });
      expect((await getWorktreeBinding(engineA, connSrc))?.local_path).toBe(connectorDir);
      expect(existsSync(join(outer, PHYSICAL_ROOT_MARKER))).toBe(false);
      await disposePersistenceConsumer(engineA);
    });
  }, 180_000);

  test('(b) classic brain read-only import succeeds on verified foreign markers and fails closed on unsafe/overlapping/write cases', async () => {
    const base = join(scratch, `import-${randomUUID().slice(0, 8)}`);
    const parent = join(base, 'parent');
    const notes = join(parent, 'notes');
    const nested = join(notes, 'sub');
    const homeA = join(base, 'home-a');
    const homeClassic = join(base, 'home-classic');
    mkdirSync(nested, { recursive: true });
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeClassic, { recursive: true });
    writeFileSync(join(notes, 'alice-example.md'), noteMd('Alice Example', 'Owned by brain A.'));
    writeFileSync(join(nested, 'charlie-example.md'), noteMd('Charlie Example', 'Nested note.'));

    const srcA = `owned-${randomUUID().slice(0, 6)}`;
    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineA, 'cli');
      expect(await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcA, path: notes, requireGitContent: false }))
        .toMatchObject({ state: 'committed' });
      await disposePersistenceConsumer(engineA);
    });

    const reservationPath = physicalRootReservationPath(notes);
    const stampPath = join(notes, PHYSICAL_ROOT_MARKER);
    const resBytesBefore = readFileSync(reservationPath, 'utf8');
    const stampBytesBefore = readFileSync(stampPath, 'utf8');

    // Classic brain with disjoint/null local_path imports read-only cleanly (both root and subdir).
    const classicSrc = `imp-${randomUUID().slice(0, 6)}`;
    await engineClassic.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,NULL)', [classicSrc]);
    await withEnv({ GBRAIN_HOME: homeClassic, GBRAIN_SOURCE: undefined }, async () => {
      const res = await runImport(engineClassic, ['--no-embed', '--source', classicSrc, notes]);
      expect(res.errors).toBe(0);
      expect(res.imported).toBe(2);
      expect((await engineClassic.getPage('alice-example', { sourceId: classicSrc }))?.compiled_truth).toContain('Owned by brain A.');
      expect(readFileSync(reservationPath, 'utf8')).toBe(resBytesBefore);
      expect(readFileSync(stampPath, 'utf8')).toBe(stampBytesBefore);

      // Subdirectory import also succeeds.
      const subSrc = `imp-sub-${randomUUID().slice(0, 6)}`;
      await engineClassic.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,NULL)', [subSrc]);
      const subRes = await runImport(engineClassic, ['--no-embed', '--source', subSrc, nested]);
      expect(subRes.errors).toBe(0);
      expect(subRes.imported).toBe(1);

      // Unrelated unmanaged directory imports cleanly even when persistence/managed-roots holds other roots.
      const unrelatedManaged = join(base, 'unrelated-managed');
      const unrelatedPlain = join(base, 'unrelated-plain');
      mkdirSync(unrelatedManaged, { recursive: true });
      mkdirSync(unrelatedPlain, { recursive: true });
      writeFileSync(join(unrelatedPlain, 'dana-example.md'), noteMd('Dana Example', 'Unrelated plain note.'));
      recordManagedRoots(brainIdA, [{ local_path: unrelatedManaged, source_id: 'other-src' }]);
      const plainSrc = `imp-plain-${randomUUID().slice(0, 6)}`;
      await engineClassic.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,NULL)', [plainSrc]);
      const plainRes = await runImport(engineClassic, ['--no-embed', '--source', plainSrc, unrelatedPlain]);
      expect(plainRes.errors).toBe(0);
      expect(plainRes.imported).toBe(1);

      // Actual legacy filesystem write and plain withSourceFilesystemLock STILL refuse writer_coordinator_required.
      await expect(assertLegacyFilesystemWriter(engineClassic, join(notes, 'alice-example.md')))
        .rejects.toMatchObject({ code: 'writer_coordinator_required' });
      await expect(withSourceFilesystemLock(engineClassic, notes, async () => 'nope'))
        .rejects.toMatchObject({ code: 'writer_coordinator_required' });

      // Overlapping registered source local_path on classic brain refuses import.
      const overlapSrc = `ovl-${randomUUID().slice(0, 6)}`;
      await engineClassic.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [overlapSrc, notes]);
      try {
        const err = await refusalOf(runImport(engineClassic, ['--no-embed', '--source', classicSrc, notes]));
        expect(err).toBeInstanceOf(ImportAbortError);
        expect(err!.message).toContain('writer_coordinator_required');
      } finally {
        await engineClassic.executeRaw('DELETE FROM sources WHERE id=$1', [overlapSrc]);
      }

      // Same brain_id marker refuses import.
      const ownDir = join(base, 'own-marked');
      mkdirSync(ownDir, { recursive: true });
      writeFileSync(join(ownDir, 'note.md'), noteMd('Own Note', 'Same brain marker.'));
      writeFileSync(join(ownDir, '.gbrain-managed'), JSON.stringify({ version: 1, managed: true, brain_id: brainIdClassic }), { mode: 0o600 });
      const ownErr = await refusalOf(runImport(engineClassic, ['--no-embed', '--source', classicSrc, ownDir]));
      expect(ownErr).toBeInstanceOf(ImportAbortError);
      expect(ownErr!.message).toContain('writer_coordinator_required');

      // World-readable (0644) foreign reservation fails closed.
      const openDir = join(base, 'open-res');
      mkdirSync(openDir, { recursive: true });
      writeFileSync(join(openDir, 'note.md'), noteMd('Open Note', 'World readable reservation.'));
      const openRes = physicalRootReservationPath(openDir);
      writeFileSync(openRes, JSON.stringify({
        version: 1, token: randomUUID(), brainId: brainIdA, worktreeId: randomUUID(), hostId: randomUUID(),
        root: openDir, coordinationPath: join(homeA, 'locks', 'k.lock'), initialDevice: null, initialInode: null, initialBirth: null,
      }), { mode: 0o644 });
      chmodSync(openRes, 0o644);
      const openErr = await refusalOf(runImport(engineClassic, ['--no-embed', '--source', classicSrc, openDir]));
      expect(openErr).toBeInstanceOf(ImportAbortError);
      expect(openErr!.message).toContain('writer_coordinator_required');

      // Symlinked marker fails closed.
      const symDir = join(base, 'sym-marker');
      mkdirSync(symDir, { recursive: true });
      writeFileSync(join(symDir, 'note.md'), noteMd('Sym Note', 'Symlinked marker.'));
      const targetJson = join(base, 'real-managed.json');
      writeFileSync(targetJson, JSON.stringify({ version: 1, managed: true, brain_id: brainIdA }), { mode: 0o600 });
      symlinkSync(targetJson, join(symDir, '.gbrain-managed'));
      const symErr = await refusalOf(runImport(engineClassic, ['--no-embed', '--source', classicSrc, symDir]));
      expect(symErr).toBeInstanceOf(ImportAbortError);
      expect(symErr!.message).toContain('writer_coordinator_required');

      // Mixed markers (foreign inner + empty/unverified enclosing marker) fails closed.
      const mixedOuter = join(base, 'mixed-outer');
      const mixedInner = join(mixedOuter, 'inner');
      mkdirSync(mixedInner, { recursive: true });
      writeFileSync(join(mixedInner, 'note.md'), noteMd('Mixed Note', 'Mixed markers.'));
      writeFileSync(join(mixedInner, '.gbrain-managed'), JSON.stringify({ version: 1, managed: true, brain_id: brainIdA }), { mode: 0o600 });
      writeFileSync(join(mixedOuter, '.gbrain-managed'), '');
      const mixedErr = await refusalOf(runImport(engineClassic, ['--no-embed', '--source', classicSrc, mixedInner]));
      expect(mixedErr).toBeInstanceOf(ImportAbortError);
      expect(mixedErr!.message).toContain('writer_coordinator_required');
    });
  }, 180_000);

  test('(c) foreign-owner sources add / dry-run names the parent reservation, owning brain_id, and safe exits, while automaticClaim stays path-free', async () => {
    const base = join(scratch, `foreign-${randomUUID().slice(0, 8)}`);
    const parent = join(base, 'parent');
    const notes = join(parent, 'notes');
    const homeA = join(base, 'home-a');
    const homeB = join(base, 'home-b');
    mkdirSync(notes, { recursive: true });
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    writeFileSync(join(notes, 'alice-example.md'), noteMd('Alice Example', 'Owned by A.'));

    const srcA = `fa-${randomUUID().slice(0, 6)}`;
    const srcB = `fb-${randomUUID().slice(0, 6)}`;
    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineA, 'cli');
      expect(await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcA, path: notes, requireGitContent: false }))
        .toMatchObject({ state: 'committed' });
      await disposePersistenceConsumer(engineA);
    });

    const reservationPath = physicalRootReservationPath(notes);
    const stampPath = join(notes, PHYSICAL_ROOT_MARKER);
    expect(existsSync(reservationPath)).toBe(true);
    expect(existsSync(stampPath)).toBe(true);

    await withEnv({ GBRAIN_HOME: homeB, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineB, 'cli');

      // 1. Intact directory: both dry-run and real add refuse with actionable foreign_ownership_marker diagnostic.
      for (const dryRun of [true, false]) {
        const err = await refusalOf(runManagedSourceLifecycle(engineB, {
          operation: 'add', sourceId: srcB, path: notes, requireGitContent: false, dryRun,
        }));
        expect(err).toMatchObject({
          code: 'recovery_required',
          detail: 'foreign_ownership_marker',
          docs: 'docs/guides/write-refusals.md#foreign-ownership-marker',
        });
        expect(err!.message).toContain(notes);
        expect(err!.message).toContain(brainIdA);
        expect(err!.message).toContain(brainIdB);
        expect(err!.message).toContain(reservationPath);
        expect(err!.message).toContain(stampPath);
        expect(err!.suggestion).toContain('gbrain import');
        expect(err!.suggestion).toContain('gbrain sources writer deactivate --dry-run');
        expect(err!.suggestion).toContain(reservationPath);
        expect(err!.fix).toMatchObject({ ask_user: true, actor: 'user' });
        expect(err!.fix!.user_message).toContain(brainIdA);
      }

      // 2. Remote / automaticClaim (both dryRun and real) stays strictly path-free and foreign-brain-id-free.
      // Also verify writer_claim administration dry-run and real paths enrich with gbrain sources writer claim.
      await runManagedSourceLifecycle(engineB, { operation: 'add', sourceId: srcB });
      try {
        for (const dryRun of [true, false]) {
          const remoteClaimErr = await refusalOf(runManagedSourceLifecycle(engineB, {
            operation: 'claim', sourceId: srcB, path: notes, automaticClaim: true, dryRun,
          }));
          expect(remoteClaimErr).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
          expect(remoteClaimErr!.message).not.toContain(parent);
          expect(remoteClaimErr!.message).not.toContain(brainIdA);
          expect(remoteClaimErr!.message).not.toContain('.gbrain-owner-');
          expect(remoteClaimErr!.suggestion).not.toContain(parent);
          expect(remoteClaimErr!.suggestion).not.toContain(brainIdA);
        }

        const adminDryErr = await refusalOf(runPersistenceAdministration(engineB, 'writer_claim', {
          source_id: srcB, path: notes, dry_run: true,
        }));
        expect(adminDryErr).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
        expect(adminDryErr!.message).toContain(reservationPath);
        expect(adminDryErr!.suggestion).toContain('gbrain sources writer claim');

        const statusRes = await runPersistenceAdministration(engineB, 'writer_status', { source_id: srcB });
        const adminState = String((statusRes as { admin_state?: string }).admin_state ?? '');
        const adminRealErr = await refusalOf(runPersistenceAdministration(engineB, 'writer_claim', {
          source_id: srcB, path: notes, admin_intent: 'writer_claim', expected_state: adminState,
        }));
        expect(adminRealErr).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
        expect(adminRealErr!.message).toContain(reservationPath);
        expect(adminRealErr!.suggestion).toContain('gbrain sources writer claim');
      } finally {
        await runManagedSourceLifecycle(engineB, { operation: 'remove', sourceId: srcB, confirmDestructive: true });
      }

      // 3. Recreated empty directory (rm -rf <dir> && mkdir <dir>): only the parent reservation remains.
      rmSync(notes, { recursive: true, force: true });
      mkdirSync(notes, { recursive: true });
      expect(existsSync(reservationPath)).toBe(true);
      expect(existsSync(stampPath)).toBe(false);
      for (const dryRun of [true, false]) {
        const err = await refusalOf(runManagedSourceLifecycle(engineB, {
          operation: 'add', sourceId: srcB, path: notes, requireGitContent: false, dryRun,
        }));
        expect(err).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
        expect(err!.message).toContain(reservationPath);
        expect(err!.message).toContain(brainIdA);
        expect(err!.message).not.toContain(stampPath);
        expect(err!.suggestion).toContain('gbrain import');
      }

      // Parent reservation stays untouched in dirname(notes).
      expect(existsSync(reservationPath)).toBe(true);
      await disposePersistenceConsumer(engineB);
    });
  }, 180_000);

  test('(d) Step 11 hardening: refresh isolation, no orphan reservation on foreign ancestor, no foreign git anchor adoption, upgraded re-claim idempotency, child marker verification, strict UUID/schema validation, and classic sync freshness', async () => {
    const dir = join(scratch, `hardening-${randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    const homeA = join(dir, 'home-a');
    const homeB = join(dir, 'home-b');
    const homeC = join(dir, 'home-c');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(homeC, { recursive: true });

    // 1. Worktree refresh refuses an untracked subdir under an enclosing repo with an upstream remote and leaves outer HEAD untouched.
    const upstream = join(dir, 'upstream.git');
    const outer = join(dir, 'outer-home');
    mkdirSync(upstream, { recursive: true });
    git(upstream, 'init', '--bare', '-q');
    git(dir, 'clone', '-q', upstream, outer);
    git(outer, 'config', 'user.email', 'example@example.invalid');
    git(outer, 'config', 'user.name', 'Example');
    git(outer, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(outer, '.bashrc'), 'export PATH=$PATH\n');
    git(outer, 'add', '.bashrc');
    git(outer, 'commit', '-qm', 'init');
    git(outer, 'push', '-qu', 'origin', 'HEAD');
    const initialOuterHead = git(outer, 'rev-parse', 'HEAD');
    const pusher = join(dir, 'pusher');
    git(dir, 'clone', '-q', upstream, pusher);
    git(pusher, 'config', 'user.email', 'example@example.invalid');
    git(pusher, 'config', 'user.name', 'Example');
    git(pusher, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(pusher, '.bashrc'), 'export PATH=$PATH:/extra\n');
    git(pusher, 'add', '.bashrc');
    git(pusher, 'commit', '-qm', 'advance upstream');
    git(pusher, 'push', '-q');

    const untracked = join(outer, 'notes');
    mkdirSync(untracked, { recursive: true });
    writeFileSync(join(untracked, 'alice-example.md'), noteMd('Alice Example', 'Untracked note.'));

    const srcRefresh = `ref-${randomUUID().slice(0, 6)}`;
    await withEnv({ GBRAIN_HOME: homeA }, async () => {
      await registerLocalWriter(engineA, 'cli');
      await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcRefresh, path: untracked, requireGitContent: false });
      const refreshErr = await refusalOf(refreshWorktree(engineA, srcRefresh));
      expect(refreshErr).toMatchObject({ code: 'refresh_no_upstream' });
      expect(git(outer, 'rev-parse', 'HEAD')).toBe(initialOuterHead);
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcRefresh, confirmDestructive: true });
    });

    // 2. Refusing a child claim under a foreign-owned ancestor leaves NO orphan reservation and names the foreign ancestor.
    const ownedParent = makeDotfilesHome(join(dir, 'owned-parent'));
    const childUnderOwned = join(ownedParent, 'child-notes');
    mkdirSync(childUnderOwned, { recursive: true });
    writeFileSync(join(childUnderOwned, 'bob-example.md'), noteMd('Bob Example', 'Child note.'));
    const srcParent = `par-${randomUUID().slice(0, 6)}`;
    const srcChild = `chi-${randomUUID().slice(0, 6)}`;
    const childResPath = physicalRootReservationPath(childUnderOwned);
    await withEnv({ GBRAIN_HOME: homeA }, async () => {
      await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcParent, path: ownedParent, requireGitContent: false });
    });
    await withEnv({ GBRAIN_HOME: homeB }, async () => {
      await registerLocalWriter(engineB, 'cli');
      for (const dryRun of [true, false]) {
        const err = await refusalOf(runManagedSourceLifecycle(engineB, {
          operation: 'add', sourceId: srcChild, path: childUnderOwned, requireGitContent: false, dryRun,
        }));
        expect(err).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
        expect(err!.message).toContain(brainIdA);
        expect(err!.message).toContain(physicalRootReservationPath(ownedParent));
      }
      expect(existsSync(childResPath)).toBe(false);
    });
    // Parent owner remains healthy and upgraded hoisted bindings re-claim idempotently (Fix #4).
    await withEnv({ GBRAIN_HOME: homeA }, async () => {
      const binding = await getWorktreeBinding(engineA, srcParent);
      expect(binding?.local_path).toBe(ownedParent);
      const srcHoisted = `hoi-${randomUUID().slice(0, 6)}`;
      await engineA.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.topology_change', 'on', true)`);
        await tx.executeRaw(
          `INSERT INTO sources(id, name, local_path, config, archived) VALUES($1, $1, $2, '{}', false)`,
          [srcHoisted, childUnderOwned],
        );
        const [srcRow] = await tx.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id=$1`, [srcHoisted]);
        await tx.executeRaw(
          `INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, relative_path, topology_generation)
           VALUES($1, $2::uuid, $3::uuid, 'child-notes', $4)`,
          [srcHoisted, srcRow!.incarnation, binding!.worktree_id, binding!.topology_generation],
        );
      });
      await expect(runManagedSourceLifecycle(engineA, { operation: 'claim', sourceId: srcHoisted, path: childUnderOwned })).resolves.toMatchObject({ operation: 'claim' });
      await expect(claimWorktree(engineA, srcHoisted, childUnderOwned)).resolves.toMatchObject({ local_path: ownedParent, relative_path: 'child-notes' });
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcHoisted, confirmDestructive: true });
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcParent, confirmDestructive: true });
    });

    // 3. Fresh classic brain importing a foreign managed Git repo does NOT adopt sync.repo_path / sync.last_commit (Fix #3),
    //    enclosingRepoHasCommit ignores refs/replace (Fix #5), classic plain import stamps last_sync_at (Fix #8),
    //    parent enclosing registered foreign child verifies child markers (Fix #6), and malformed markers refuse (Fix #7).
    const foreignGitRepo = makeDotfilesHome(join(dir, 'foreign-git'));
    writeFileSync(join(foreignGitRepo, 'acme-example.md'), noteMd('Acme Example', 'Foreign repo page.'));
    git(foreignGitRepo, 'add', 'acme-example.md');
    git(foreignGitRepo, 'commit', '-qm', 'add acme');
    const fakeSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    git(foreignGitRepo, 'update-ref', `refs/replace/${fakeSha}`, git(foreignGitRepo, 'rev-parse', 'HEAD'));
    const subForReplace = join(foreignGitRepo, 'untracked-sub');
    mkdirSync(subForReplace, { recursive: true });
    expect(enclosingRepoHasCommit(subForReplace, fakeSha)).toBe(false);

    const srcForeignGit = `fgit-${randomUUID().slice(0, 6)}`;
    const encParent = join(dir, 'enc-parent');
    const encChild = join(encParent, 'foreign-child');
    mkdirSync(encChild, { recursive: true });
    writeFileSync(join(encChild, 'dave-example.md'), noteMd('Dave Example', 'Child under parent.'));
    const srcEnc = `enc-${randomUUID().slice(0, 6)}`;
    await withEnv({ GBRAIN_HOME: homeA }, async () => {
      await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcForeignGit, path: foreignGitRepo, requireGitContent: false });
      await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcEnc, path: encChild, requireGitContent: false });
    });

    await withEnv({ GBRAIN_HOME: homeC }, async () => {
      // Clear any prior bootstrap anchor so this tests fresh classic bootstrap adoption.
      await engineClassic.executeRaw(`DELETE FROM config WHERE key IN ('sync.repo_path', 'sync.last_commit')`);
      const fgRes = await runImport(engineClassic, ['--no-embed', foreignGitRepo]);
      expect(fgRes.errors).toBe(0);
      expect(await engineClassic.getConfig('sync.repo_path')).toBeNull();
      expect(await engineClassic.getConfig('sync.last_commit')).toBeNull();

      // Fix #8: classic named source on an untracked subdir under an enclosing Git repo stamps last_sync_at on import.
      const classicOuter = makeDotfilesHome(join(dir, 'classic-outer'));
      const classicPlain = join(classicOuter, 'plain-notes');
      mkdirSync(classicPlain, { recursive: true });
      writeFileSync(join(classicPlain, 'carol-example.md'), noteMd('Carol Example', 'Freshness check.'));
      const srcClassic = `cls-${randomUUID().slice(0, 6)}`;
      await engineClassic.executeRaw(
        `INSERT INTO sources(id, name, local_path, config, archived) VALUES($1, $1, $2, '{}', false)`,
        [srcClassic, classicPlain],
      );
      try {
        const clsRes = await runImport(engineClassic, ['--no-embed', '--source', srcClassic, classicPlain]);
        expect(clsRes.errors).toBe(0);
        const [synced] = await engineClassic.executeRaw<{ last_sync_at: unknown }>(`SELECT last_sync_at FROM sources WHERE id=$1`, [srcClassic]);
        expect(synced?.last_sync_at).not.toBeNull();
      } finally {
        await engineClassic.executeRaw('DELETE FROM sources WHERE id=$1', [srcClassic]);
      }

      // Fix #6: importing a parent enclosing a registered foreign child verifies the child's markers too.
      const encSrc = `imp-enc-${randomUUID().slice(0, 6)}`;
      await engineClassic.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,NULL)', [encSrc]);
      recordManagedRoots(brainIdA, [{ local_path: encChild, source_id: srcEnc }]);
      const parentOk = await runImport(engineClassic, ['--no-embed', '--source', encSrc, encParent]);
      expect(parentOk.errors).toBe(0);
      expect(parentOk.imported).toBe(1);
      const childStamp = join(encChild, PHYSICAL_ROOT_MARKER);
      chmodSync(childStamp, 0o644);
      try {
        const tamperedParentErr = await refusalOf(runImport(engineClassic, ['--no-embed', '--source', encSrc, encParent]));
        expect(tamperedParentErr).toBeInstanceOf(ImportAbortError);
        expect(tamperedParentErr!.message).toContain('writer_coordinator_required');
      } finally {
        chmodSync(childStamp, 0o600);
      }

      // Fix #7: malformed ownership markers (36 hyphens or incomplete stamp) MUST refuse classic import.
      const badHyphens = join(dir, 'bad-hyphens');
      mkdirSync(badHyphens, { recursive: true });
      writeFileSync(join(badHyphens, 'eve-example.md'), noteMd('Eve Example', 'Bad hyphens.'));
      writeFileSync(join(badHyphens, '.gbrain-managed'), JSON.stringify({ version: 1, managed: true, brain_id: '------------------------------------' }), { mode: 0o600 });
      const badHyphenErr = await refusalOf(runImport(engineClassic, ['--no-embed', '--source', encSrc, badHyphens]));
      expect(badHyphenErr).toBeInstanceOf(ImportAbortError);
      expect(badHyphenErr!.message).toContain('writer_coordinator_required');

      const badStamp = join(dir, 'bad-stamp');
      mkdirSync(badStamp, { recursive: true });
      writeFileSync(join(badStamp, 'frank-example.md'), noteMd('Frank Example', 'Incomplete stamp.'));
      writeFileSync(join(badStamp, PHYSICAL_ROOT_MARKER), JSON.stringify({ version: 1, brainId: randomUUID(), worktreeId: randomUUID() }), { mode: 0o600 });
      const badStampErr = await refusalOf(runImport(engineClassic, ['--no-embed', '--source', encSrc, badStamp]));
      expect(badStampErr).toBeInstanceOf(ImportAbortError);
      expect(badStampErr!.message).toContain('writer_coordinator_required');
    });

    await withEnv({ GBRAIN_HOME: homeA }, async () => {
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcForeignGit, confirmDestructive: true });
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcEnc, confirmDestructive: true });
    });
  }, 180_000);

  test('(e) Pass 3: an unborn enclosing repo hoists while a committed one isolates, and an enclosed plain root never inherits or enables Git durability', async () => {
    const base = join(scratch, `pass3-git-${randomUUID().slice(0, 8)}`);
    const unborn = join(base, 'unborn');
    mkdirSync(join(unborn, 'first'), { recursive: true });
    git(unborn, 'init', '-q', '-b', 'main');
    // #1: no commit yet proves nothing about tracking, so the fresh repository stays the shared worktree.
    expect(checkoutGitMetadata(join(unborn, 'first'))).toBe(join(unborn, '.git'));
    expect(claimedWorktreeRoot(join(unborn, 'first'))).toBe(unborn);

    const outer = makeDotfilesHome(join(base, 'user-home'));
    const notes = join(outer, 'notes');
    mkdirSync(notes, { recursive: true });
    mkdirSync(join(outer, 'wiki'), { recursive: true });
    writeFileSync(join(outer, 'wiki', 'acme-example.md'), noteMd('Acme Example', 'Tracked wiki page.'));
    git(outer, 'add', 'wiki/acme-example.md');
    git(outer, 'commit', '-qm', 'track wiki');
    expect(checkoutGitMetadata(notes)).toBeNull();
    expect(claimedWorktreeRoot(notes)).toBe(notes);
    expect(checkoutGitMetadata(join(outer, 'wiki'))).toBe(join(outer, '.git'));

    // #2: the enclosing dotfiles repository is hardened; the untracked folder bound on its own must not commit into it.
    mkdirSync(join(outer, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(outer, '.git', 'hooks', 'post-commit'), '#!/bin/sh\n# gbrain brain-durability post-commit hook (v0.42.44+)\n', { mode: 0o755 });
    expect(await gitDurabilityPolicy(null, outer)).toEqual({ durable: true, source: 'legacy_hook' });
    expect(await gitDurabilityPolicy({ git_durability: 'enabled' }, outer)).toEqual({ durable: true, source: 'binding' });
    expect(await gitDurabilityPolicy(null, notes)).toMatchObject({ durable: false });
    expect(await gitDurabilityPolicy({ git_durability: 'enabled' }, notes)).toMatchObject({ durable: false });
    await expect(inspectDurabilityCheckout(outer)).resolves.toMatchObject({ branch: 'main' });
    await expect(inspectDurabilityCheckout(notes)).rejects.toMatchObject({ code: 'git_checkout_required' });
    await expect(inspectDurabilityCheckout(join(outer, 'wiki'), outer)).resolves.toMatchObject({ branch: 'main' });
    const unhooked = async () => false;
    expect(await foreignCheckout(engineA, 'enclosed-src', { git_durability: null, local_path: notes, relative_path: '' }, unhooked)).toBe(false);
    expect(await foreignCheckout(engineA, 'enclosed-src', { git_durability: null, local_path: outer, relative_path: 'wiki' }, unhooked)).toBe(true);
  }, 180_000);

  test('(f) Pass 3: a foreign refusal offers the requested subdirectory, a copied stamp never passes foreign-read admission, and a FIFO marker cannot hang the owner walk', async () => {
    const base = join(scratch, `pass3-foreign-${randomUUID().slice(0, 8)}`);
    const homeA = join(base, 'home-a');
    const homeB = join(base, 'home-b');
    const homeC = join(base, 'home-c');
    for (const home of [homeA, homeB, homeC]) mkdirSync(home, { recursive: true });
    const owned = makeDotfilesHome(join(base, 'user-home'));
    const requested = join(owned, 'notes');
    mkdirSync(requested, { recursive: true });
    writeFileSync(join(requested, 'alice-example.md'), noteMd('Alice Example', 'Notes under a home another brain owns.'));
    const srcA = `p3a-${randomUUID().slice(0, 6)}`;
    const srcB = `p3b-${randomUUID().slice(0, 6)}`;
    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineA, 'cli');
      await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcA, path: owned, requireGitContent: false });
    });

    // #3: the owning root is named, but the read-only import exit is the directory the user asked for, never the whole home.
    await withEnv({ GBRAIN_HOME: homeB, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineB, 'cli');
      for (const dryRun of [true, false]) {
        const err = await refusalOf(runManagedSourceLifecycle(engineB, { operation: 'add', sourceId: srcB, path: requested, requireGitContent: false, dryRun }));
        expect(err).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
        expect(err!.message).toContain(`'${owned}' belongs to brain ${brainIdA}`);
        expect(err!.suggestion).toContain(`gbrain import '${requested}' --no-embed`);
        expect(err!.suggestion).not.toContain(`gbrain import '${owned}' --no-embed`);
        expect(err!.fix!.user_message).toContain(`'${requested}'`);
      }
      await runManagedSourceLifecycle(engineB, { operation: 'add', sourceId: srcB });
      try {
        const adminErr = await refusalOf(runPersistenceAdministration(engineB, 'writer_claim', { source_id: srcB, path: requested, dry_run: true }));
        expect(adminErr).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
        expect(adminErr!.suggestion).toContain(`gbrain import '${requested}' --no-embed`);
        const remoteErr = await refusalOf(runManagedSourceLifecycle(engineB, { operation: 'claim', sourceId: srcB, path: requested, automaticClaim: true, dryRun: true }));
        expect(remoteErr).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
        expect(`${remoteErr!.message} ${remoteErr!.suggestion}`).not.toContain(base);
        expect(`${remoteErr!.message} ${remoteErr!.suggestion}`).not.toContain(brainIdA);
      } finally {
        await runManagedSourceLifecycle(engineB, { operation: 'remove', sourceId: srcB, confirmDestructive: true });
      }
      await disposePersistenceConsumer(engineB);
    });

    // #4: a stamp is evidence only for the directory it was written in (recorded root and device, inode, birth time).
    const stampPath = join(owned, PHYSICAL_ROOT_MARKER);
    expect(verifiedForeignRootEvidence(owned, brainIdClassic, [])).toBe(true);
    const copied = join(base, 'copied');
    mkdirSync(copied, { recursive: true });
    writeFileSync(join(copied, 'carol-example.md'), noteMd('Carol Example', 'A folder holding a copied stamp.'));
    writeFileSync(join(copied, PHYSICAL_ROOT_MARKER), readFileSync(stampPath), { mode: 0o600 });
    expect(verifiedForeignRootEvidence(copied, brainIdClassic, [])).toBe(false);
    await withEnv({ GBRAIN_HOME: homeC, GBRAIN_SOURCE: undefined }, async () => {
      const copySrc = `p3c-${randomUUID().slice(0, 6)}`;
      await engineClassic.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,NULL)', [copySrc]);
      const copyErr = await refusalOf(runImport(engineClassic, ['--no-embed', '--source', copySrc, copied]));
      expect(copyErr).toBeInstanceOf(ImportAbortError);
      expect(copyErr!.message).toContain('writer_coordinator_required');
    });
    writeFileSync(join(copied, PHYSICAL_ROOT_MARKER), JSON.stringify({ ...JSON.parse(readFileSync(stampPath, 'utf8')), root: copied }), { mode: 0o600 });
    expect(verifiedForeignRootEvidence(copied, brainIdClassic, [])).toBe(false);

    // #5: a FIFO where an ancestor's stamp or reservation belongs must not block the walk (a blocked child is killed, status null).
    if (process.platform !== 'win32') {
      const fifoParent = join(base, 'fifo-parent');
      const fifoChild = join(fifoParent, 'child');
      mkdirSync(fifoChild, { recursive: true });
      execFileSync('mkfifo', [join(fifoParent, PHYSICAL_ROOT_MARKER), physicalRootReservationPath(fifoParent)]);
      const script = join(base, 'describe-foreign.ts');
      writeFileSync(script, `import { describeForeignPhysicalRoot } from ${JSON.stringify(join(REPO_ROOT, 'src', 'core', 'persistence', 'physical-root-record.ts'))};\n`
        + 'console.log(JSON.stringify(describeForeignPhysicalRoot(process.argv[2]!, process.argv[3]!)));\n');
      const walk = spawnSync(process.execPath, ['run', script, fifoChild, randomUUID()], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 });
      expect(walk.status).toBe(0);
      expect(walk.stdout.trim()).toBe('null');
    }

    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcA, confirmDestructive: true });
    });
  }, 180_000);

  test('(g) Pass 3: an upgraded hoisted re-claim hashes only its bound worktree, and a foreign or upgraded-Git import leaves the failure ledger and freshness alone', async () => {
    const base = join(scratch, `pass3-import-${randomUUID().slice(0, 8)}`);
    const homeA = join(base, 'home-a');
    const homeC = join(base, 'home-c');
    for (const home of [homeA, homeC]) mkdirSync(home, { recursive: true });

    // #6: the hoisted binding lives at the enclosing repository; the untracked subdirectory holds a symlink the tree scope refuses.
    const parent = makeDotfilesHome(join(base, 'user-home'));
    const child = join(parent, 'child-notes');
    mkdirSync(child, { recursive: true });
    writeFileSync(join(child, 'bob-example.md'), noteMd('Bob Example', 'Child note.'));
    const foreignRepo = makeDotfilesHome(join(base, 'foreign-git'));
    writeFileSync(join(foreignRepo, 'notes.md'), noteMd('Notes', 'A page in a repository another brain manages.'));
    git(foreignRepo, 'add', 'notes.md');
    git(foreignRepo, 'commit', '-qm', 'add notes');
    const srcParent = `p3p-${randomUUID().slice(0, 6)}`;
    const srcHoisted = `p3h-${randomUUID().slice(0, 6)}`;
    const srcForeign = `p3f-${randomUUID().slice(0, 6)}`;
    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineA, 'cli');
      await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcParent, path: parent, requireGitContent: false });
      await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcForeign, path: foreignRepo, requireGitContent: false });
      const binding = await getWorktreeBinding(engineA, srcParent);
      await engineA.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.topology_change', 'on', true)`);
        await tx.executeRaw(`INSERT INTO sources(id, name, local_path, config, archived) VALUES($1, $1, $2, '{}', false)`, [srcHoisted, child]);
        const [srcRow] = await tx.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id=$1`, [srcHoisted]);
        await tx.executeRaw(
          `INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, relative_path, topology_generation)
           VALUES($1, $2::uuid, $3::uuid, 'child-notes', $4)`,
          [srcHoisted, srcRow!.incarnation, binding!.worktree_id, binding!.topology_generation],
        );
      });
      symlinkSync('bob-example.md', join(child, 'latest.md'));
      await expect(runManagedSourceLifecycle(engineA, { operation: 'claim', sourceId: srcHoisted, path: child, dryRun: true })).resolves.toMatchObject({ dry_run: true });
      await expect(runManagedSourceLifecycle(engineA, { operation: 'claim', sourceId: srcHoisted, path: child })).resolves.toMatchObject({ operation: 'claim' });
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcHoisted, confirmDestructive: true });
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcParent, confirmDestructive: true });
    });

    await withEnv({ GBRAIN_HOME: homeC, GBRAIN_SOURCE: undefined }, async () => {
      // #7: a read-only import of a foreign repository's notes.md must not heal the destination's own notes.md failure.
      recordFailures('default', [{ path: 'notes.md', error: 'parse error in the destination source' }], 'a'.repeat(40));
      try {
        const foreignRes = await runImport(engineClassic, ['--no-embed', foreignRepo]);
        expect(foreignRes.errors).toBe(0);
        expect(foreignRes.imported).toBeGreaterThan(0);
        expect(unacknowledgedSyncFailures().map(failure => `${failure.source_id}:${failure.path}`)).toContain('default:notes.md');
      } finally {
        clearFailures('default', ['notes.md']);
      }

      // #8: a source that synced from the enclosing repository before the upgrade stays on Git sync, so import must not stamp freshness.
      const classicOuter = makeDotfilesHome(join(base, 'classic-outer'));
      const upgraded = join(classicOuter, 'plain-notes');
      mkdirSync(upgraded, { recursive: true });
      writeFileSync(join(upgraded, 'carol-example.md'), noteMd('Carol Example', 'Synced from the enclosing repository before the upgrade.'));
      const srcUpgraded = `p3u-${randomUUID().slice(0, 6)}`;
      await engineClassic.executeRaw(`INSERT INTO sources(id, name, local_path, last_commit, config, archived) VALUES($1, $1, $2, $3, '{}', false)`,
        [srcUpgraded, upgraded, git(classicOuter, 'rev-parse', 'HEAD')]);
      try {
        expect(await plainDirectorySyncRoot(engineClassic, { sourceId: srcUpgraded }, false)).toBeNull();
        const upgradedRes = await runImport(engineClassic, ['--no-embed', '--source', srcUpgraded, upgraded]);
        expect(upgradedRes.errors).toBe(0);
        const [synced] = await engineClassic.executeRaw<{ last_sync_at: unknown }>(`SELECT last_sync_at FROM sources WHERE id=$1`, [srcUpgraded]);
        expect(synced?.last_sync_at).toBeNull();
      } finally {
        await engineClassic.executeRaw('DELETE FROM sources WHERE id=$1', [srcUpgraded]);
      }
    });

    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcForeign, confirmDestructive: true });
    });
  }, 180_000);

  test('(h) a7-astra: reconcile skips enclosed plain roots, stray .git dirs stay plain, and real foreign claims refuse before hashing symlinks', async () => {
    const base = join(scratch, `astra-a1-${randomUUID().slice(0, 8)}`);
    const homeA = join(base, 'home-a');
    const homeB = join(base, 'home-b');
    const homeC = join(base, 'home-c');
    for (const home of [homeA, homeB, homeC]) mkdirSync(home, { recursive: true });

    // Enclosing dotfiles repo with a bare remote that is 1 commit ahead.
    const upstream = join(base, 'upstream.git');
    const outer = join(base, 'outer-home');
    mkdirSync(upstream, { recursive: true });
    git(upstream, 'init', '--bare', '-q');
    git(base, 'clone', '-q', upstream, outer);
    git(outer, 'config', 'user.email', 'example@example.invalid');
    git(outer, 'config', 'user.name', 'Example');
    git(outer, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(outer, '.bashrc'), 'export PATH=$PATH\n');
    git(outer, 'add', '.bashrc');
    git(outer, 'commit', '-qm', 'init');
    git(outer, 'push', '-qu', 'origin', 'HEAD');
    const outerBranch = git(outer, 'symbolic-ref', '--short', 'HEAD');
    const initialOuterHead = git(outer, 'rev-parse', 'HEAD');
    const pusher = join(base, 'pusher');
    git(base, 'clone', '-q', upstream, pusher);
    git(pusher, 'config', 'user.email', 'example@example.invalid');
    git(pusher, 'config', 'user.name', 'Example');
    git(pusher, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(pusher, '.bashrc'), 'export PATH=$PATH:/extra\n');
    git(pusher, 'add', '.bashrc');
    git(pusher, 'commit', '-qm', 'advance upstream');
    git(pusher, 'push', '-q');

    const untracked = join(outer, 'notes');
    const strayGit = join(outer, 'stray-git-notes');
    mkdirSync(untracked, { recursive: true });
    mkdirSync(join(strayGit, '.git'), { recursive: true });
    writeFileSync(join(untracked, 'alice-example.md'), noteMd('Alice Example', 'Untracked note.'));
    writeFileSync(join(strayGit, 'gina-example.md'), noteMd('Gina Example', 'Stray empty .git dir.'));

    const srcPlain = `ap-${randomUUID().slice(0, 6)}`;
    const srcStray = `as-${randomUUID().slice(0, 6)}`;
    const srcClassic = `ac-${randomUUID().slice(0, 6)}`;
    const srcForeignB = `ab-${randomUUID().slice(0, 6)}`;

    // 1 & 2: reconcileSources must skip enclosed plain & stray-.git bindings without locking or fetching outer.
    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineA, 'cli');
      await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcPlain, path: untracked, requireGitContent: false });
      await runManagedSourceLifecycle(engineA, { operation: 'add', sourceId: srcStray, path: strayGit, requireGitContent: false });

      expect(await reconcileSources(engineA, { sourceIds: [srcPlain] })).toEqual([{ sources: [], root: '', managed: false, status: 'no_repo', ahead: 0, behind: 0 }]);
      expect(await reconcileSources(engineA, { sourceIds: [srcStray] })).toEqual([{ sources: [], root: '', managed: false, status: 'no_repo', ahead: 0, behind: 0 }]);
      expect(existsSync(join(outer, '.git', 'gbrain-reconcile.lock'))).toBe(false);
      expect(git(outer, 'rev-parse', `refs/remotes/origin/${outerBranch}`)).toBe(initialOuterHead);

      // Stray empty .git/ dir (and dangling gitdir: file) under an enclosing repo must stay plain for durability, inspection, and refresh.
      const danglingGit = join(outer, 'dangling-git-notes');
      mkdirSync(danglingGit, { recursive: true });
      writeFileSync(join(danglingGit, '.git'), `gitdir: ${join(base, 'missing-gitdir')}\n`);
      expect(isOwnGitCheckoutRoot(outer)).toBe(true);
      expect(isOwnGitCheckoutRoot(untracked)).toBe(false);
      expect(isOwnGitCheckoutRoot(strayGit)).toBe(false);
      expect(isOwnGitCheckoutRoot(danglingGit)).toBe(false);
      expect(belongsToGitCheckout(strayGit)).toBe(false);
      expect(belongsToGitCheckout(danglingGit)).toBe(false);
      expect(enclosedPlainRoot(strayGit)).toBe(true);
      // #6210: a dangling .git file (broken linked worktree) stops Git at root/.git, so enclosedPlainRoot stays false and probes fail closed.
      expect(enclosedPlainRoot(danglingGit)).toBe(false);
      expect(await gitDurabilityPolicy({ git_durability: 'enabled' }, strayGit)).toEqual({ durable: false, source: 'no_hook' });
      await expect(inspectDurabilityCheckout(strayGit)).rejects.toMatchObject({ code: 'git_checkout_required' });
      const strayRefresh = await refusalOf(refreshWorktree(engineA, srcStray));
      expect(strayRefresh).toMatchObject({ code: 'refresh_no_upstream' });
      expect(git(outer, 'rev-parse', 'HEAD')).toBe(initialOuterHead);
      expect(git(outer, 'rev-parse', `refs/remotes/origin/${outerBranch}`)).toBe(initialOuterHead);
    });

    // Classic unmanaged source on an untracked subdir under outer must also skip locking/fetching outer.
    await withEnv({ GBRAIN_HOME: homeC, GBRAIN_SOURCE: undefined }, async () => {
      await engineClassic.executeRaw(`INSERT INTO sources(id, name, local_path, config, archived) VALUES($1, $1, $2, '{}', false)`, [srcClassic, untracked]);
      try {
        expect(await reconcileSources(engineClassic, { sourceIds: [srcClassic] })).toEqual([{ sources: [], root: '', managed: false, status: 'no_repo', ahead: 0, behind: 0 }]);
        expect(existsSync(join(outer, '.git', 'gbrain-reconcile.lock'))).toBe(false);
        expect(git(outer, 'rev-parse', `refs/remotes/origin/${outerBranch}`)).toBe(initialOuterHead);
      } finally {
        await engineClassic.executeRaw('DELETE FROM sources WHERE id=$1', [srcClassic]);
      }
    });

    // 3: Real add / claim / automaticClaim against a foreign directory containing a symlink must refuse
    //    with foreign_ownership_marker BEFORE hashing the foreign directory (no writer_manifest_unsafe leak).
    symlinkSync('/tmp/nonexistent-target-example', join(untracked, 'secret-link-name.md'));
    await withEnv({ GBRAIN_HOME: homeB, GBRAIN_SOURCE: undefined }, async () => {
      await registerLocalWriter(engineB, 'cli');
      const localAddErr = await refusalOf(runManagedSourceLifecycle(engineB, { operation: 'add', sourceId: srcForeignB, path: untracked, requireGitContent: false }));
      expect(localAddErr).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
      expect(localAddErr!.message).toContain(brainIdA);
      expect(`${localAddErr!.message} ${localAddErr!.suggestion}`).not.toContain('secret-link-name.md');

      await runManagedSourceLifecycle(engineB, { operation: 'add', sourceId: srcForeignB });
      try {
        const autoClaimErr = await refusalOf(runManagedSourceLifecycle(engineB, { operation: 'claim', sourceId: srcForeignB, path: untracked, automaticClaim: true }));
        expect(autoClaimErr).toMatchObject({ code: 'recovery_required', detail: 'foreign_ownership_marker' });
        expect(`${autoClaimErr!.message} ${autoClaimErr!.suggestion}`).not.toContain('secret-link-name.md');
        expect(`${autoClaimErr!.message} ${autoClaimErr!.suggestion}`).not.toContain(base);
        expect(`${autoClaimErr!.message} ${autoClaimErr!.suggestion}`).not.toContain(brainIdA);
      } finally {
        await runManagedSourceLifecycle(engineB, { operation: 'remove', sourceId: srcForeignB, confirmDestructive: true });
      }
      await disposePersistenceConsumer(engineB);
    });

    await withEnv({ GBRAIN_HOME: homeA, GBRAIN_SOURCE: undefined }, async () => {
      rmSync(join(untracked, 'secret-link-name.md'), { force: true });
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcPlain, confirmDestructive: true });
      await runManagedSourceLifecycle(engineA, { operation: 'remove', sourceId: srcStray, confirmDestructive: true });
    });
  }, 180_000);
});

describe('GST-4933 A7 fresh-HOME CLI end-to-end regressions', () => {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-a7-cli-')));
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  test('real CLI flows: dotfiles sibling add, classic --db-only import, and actionable foreign sources add refusal', () => {
    const outer = makeDotfilesHome(join(scratch, 'dotfiles-home'));
    const notes = join(outer, 'notes');
    const sibling = join(outer, 'sibling');
    mkdirSync(notes, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(notes, 'alice-example.md'), noteMd('Alice Example', 'CLI notes page.'));
    writeFileSync(join(sibling, 'bob-example.md'), noteMd('Bob Example', 'CLI sibling page.'));

    const home1 = join(scratch, 'cli-home-1');
    const home2 = join(scratch, 'cli-home-2');
    const homeClassic = join(scratch, 'cli-home-classic');
    mkdirSync(home1, { recursive: true });
    mkdirSync(home2, { recursive: true });
    mkdirSync(homeClassic, { recursive: true });

    expect(runCli(home1, ['init', '--pglite', '--no-embedding']).status).toBe(0);
    expect(runCli(home2, ['init', '--pglite', '--no-embedding']).status).toBe(0);
    expect(runCli(homeClassic, ['init', '--pglite', '--no-embedding', '--db-only']).status).toBe(0);

    // 1. Brain 1 adds untracked subdir under dotfiles git repo and syncs it as plain.
    const add1 = runCli(home1, ['sources', 'add', 'notes', '--path', notes, '--force']);
    expect(add1.status, add1.stderr).toBe(0);
    expect(existsSync(join(outer, PHYSICAL_ROOT_MARKER))).toBe(false);
    expect(existsSync(join(notes, PHYSICAL_ROOT_MARKER))).toBe(true);
    expect(existsSync(physicalRootReservationPath(notes))).toBe(true);
    const sync1 = runCli(home1, ['sync', '--source', 'notes', '--no-embed']);
    expect(sync1.status, sync1.stderr).toBe(0);

    // 2. Brain 2 adds unrelated sibling under the same dotfiles git repo cleanly.
    const addSib = runCli(home2, ['sources', 'add', 'sibling', '--path', sibling, '--force']);
    expect(addSib.status, addSib.stderr).toBe(0);

    // 3. Classic --db-only Brain 3 imports Brain 1's folder read-only cleanly.
    const impClassic = runCli(homeClassic, ['import', notes, '--no-embed']);
    expect(impClassic.status, impClassic.stderr).toBe(0);

    // 4. Brain 2 trying to sources add Brain 1's folder fails with actionable parent-marker diagnostic.
    const conflict = runCli(home2, ['sources', 'add', 'notes', '--path', notes, '--force']);
    expect(conflict.status).not.toBe(0);
    expect(conflict.stderr).toContain('recovery_required');
    expect(conflict.stderr).toContain(physicalRootReservationPath(notes));
    expect(conflict.stderr).toContain('gbrain import');

    // 5. Same after rm -rf <dir> && mkdir <dir>: still names the parent reservation.
    rmSync(notes, { recursive: true, force: true });
    mkdirSync(notes, { recursive: true });
    const conflictRecreated = runCli(home2, ['sources', 'add', 'notes', '--path', notes, '--force']);
    expect(conflictRecreated.status).not.toBe(0);
    expect(conflictRecreated.stderr).toContain('recovery_required');
    expect(conflictRecreated.stderr).toContain(physicalRootReservationPath(notes));
    expect(conflictRecreated.stderr).toContain('gbrain import');
  }, 240_000);
});
