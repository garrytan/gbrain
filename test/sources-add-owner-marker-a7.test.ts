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
import { performSync } from '../src/commands/sync.ts';
import { plainDirectorySyncRoot } from '../src/commands/sync/plain-directory.ts';
import { withSourceFilesystemLock } from '../src/core/minions/source-filesystem.ts';
import { assertLegacyFilesystemWriter } from '../src/core/persistence/filesystem-guard.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { PHYSICAL_ROOT_MARKER, physicalRootReservationPath } from '../src/core/persistence/physical-root-record.ts';
import { recordManagedRoots } from '../src/core/persistence/root-registry.ts';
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
    await engineA.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await engineB.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await engineClassic.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    brainIdA = (await engineA.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain WHERE singleton=1'))[0]!.id;
    brainIdB = (await engineB.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain WHERE singleton=1'))[0]!.id;
    brainIdClassic = (await engineClassic.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain WHERE singleton=1'))[0]!.id;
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
