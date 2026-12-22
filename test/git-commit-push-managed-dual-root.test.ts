/**
 * P0 regression follow-up to #12915: managed-persistence monorepo brains with a strict
 * subdirectory source (e.g. relative_path = 'brain') record BOTH the Git worktree root
 * (persistence_host_bindings JOIN persistence_source_bindings) and the source subdirectory
 * (sources.local_path) in ~/.gbrain/persistence/managed-roots/*.json with no gbrain.sourceRoot
 * in .git/config.
 *
 * 1. Protects:
 *    - Fresh managed-root JSON records persist relative_path / relative_paths from
 *      persistence_source_bindings through listManagedRootBindings() -> recordManagedRoots()
 *      -> registeredManagedRootRecords() -> protectedBrainSubtreesForDuplicates().
 *    - Zero-reconfiguration upgrade parity for already-written v0.60.868.0/v0.60.871.0
 *      managed-roots/*.json files lacking relative_path: gbrain git commit-push fails closed
 *      DB-free and performs one automatic read-only refresh from the local brain DB to verify
 *      the complete binding snapshot (admitting pure subdir monorepos and staying DB-free
 *      thereafter, while failing closed on mixed root+subdir layouts where v0.60.871.0
 *      collapsed away a whole-repo source, or when the DB is unreachable).
 *    - Transactional monotonicity: uncommitted refreshManagedFilesystemRoots(tx) calls never
 *      narrow existing on-disk scope before COMMIT, so rolled-back or crashed rebinds keep
 *      prior whole-repo / multi-source protection intact.
 *    - Strict fail-closed boundary: any touch to protected brain subtrees (direct path,
 *      mixed batch, --dry-run, --untrack, rename partner, unpushed commit), ambient cwd
 *      without --path, --pending, whole-repo sources, mixed root+subdir sources, multi-source
 *      subdirs, nested/enclosing clones, gbrain.sourceRoot='.', and remote=true cross-source
 *      existence isolation.
 * 2. Fails when: managed-persistence dual-root monorepos fail closed on disjoint non-brain
 *    sparse-sibling commits/pulls, legacy mixed root+subdir layouts widen access, rolled-back
 *    rebinds leave narrower disk records, or any fail-closed boundary widens access.
 * 3. Real seams: real Git bare remotes + sparse checkouts, managedBrain() + file-backed PGLite
 *    and real PostgreSQL 16 (isolatedPersistencePostgres), runCli(), dispatchToolCall().
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrainEngine } from '../src/core/engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { refreshManagedFilesystemRoots } from '../src/core/persistence/filesystem-guard.ts';
import { hostIdFor } from '../src/core/persistence/identity.ts';
import { readPersistenceBrain } from '../src/core/persistence/managed-mode.ts';
import { canonicalFilesystemPath, canonicalManagedRoots, recordManagedRoots } from '../src/core/persistence/root-registry.ts';
import { findCanonicalDuplicateOriginAsync, findCanonicalDuplicateOrigins, protectedBrainSubtreesForDuplicates } from '../src/core/git/remote-origin.ts';
import { hasVerifiedPostRefreshLegacyRoots } from '../src/commands/git.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-dual-root-')));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const identity = {
  GIT_AUTHOR_NAME: 'Example',
  GIT_AUTHOR_EMAIL: 'example@example.invalid',
  GIT_COMMITTER_NAME: 'Example',
  GIT_COMMITTER_EMAIL: 'example@example.invalid',
};

const git = (root: string, ...args: string[]) => execFileSync(
  'git',
  ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
).trim();

function seedMonorepo(root: string, remote: string, extraDirs: Record<string, string> = {}): void {
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'remote', 'add', 'origin', remote);
  mkdirSync(join(root, 'brain', 'people'), { recursive: true });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'brain', 'people', 'alice-example.md'), '---\ntitle: Alice Example\n---\nInitial note.\n');
  writeFileSync(join(root, 'scripts', 'helper.ts'), 'export const version = 1;\n');
  writeFileSync(join(root, 'docs', 'readme.md'), '# Repo Docs\n');
  for (const [relPath, body] of Object.entries(extraDirs)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'seed monorepo');
  git(root, 'push', '-q', '-u', 'origin', 'main');
}

function makeSparseSibling(remote: string, name: string, cone: string[] = ['scripts', 'docs']): string {
  const sibling = join(work, `${name}-${randomUUID().slice(0, 8)}`);
  execFileSync('git', ['clone', '-q', '--sparse', remote, sibling], { stdio: 'ignore' });
  git(sibling, 'sparse-checkout', 'set', '--cone', ...cone);
  return sibling;
}

function commitPush(cwd: string, home: string, ...args: string[]) {
  return runCli(['git', 'commit-push', '--json', '-m', 'synthetic update', ...args], { cwd, home, env: identity });
}

function registryEntries(home: string): Array<{ file: string; path: string; record: Record<string, unknown> }> {
  const dir = join(home, '.gbrain', 'persistence', 'managed-roots');
  return readdirSync(dir).filter(f => f.endsWith('.json')).map(file => {
    const path = join(dir, file);
    return { file, path, record: JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> };
  });
}

function stripRelativePathsFromRegistry(home: string): void {
  for (const entry of registryEntries(home)) {
    const legacy = { ...entry.record };
    delete legacy.relative_path;
    delete legacy.relative_paths;
    writeFileSync(entry.path, JSON.stringify(legacy));
  }
}

async function withConfiguredManagedBrain(
  backend: 'pglite' | 'postgres',
  opts: { remote: string; addUnboundWholeRepoSource?: boolean },
  run: (ctx: { home: string; root: string; configPath: string; configJson: Record<string, unknown> }) => Promise<void>,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), `gbrain-upgrade-${backend}-`));
  const root = join(home, 'content');
  const brainDir = join(root, 'brain');
  const configDir = join(home, '.gbrain');
  const configPath = join(configDir, 'config.json');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  seedMonorepo(root, opts.remote);

  let closeDb: (() => Promise<void>) | undefined;
  let configJson: Record<string, unknown>;
  try {
    let engine: BrainEngine;
    if (backend === 'postgres') {
      const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
      engine = pg.engine;
      closeDb = pg.close;
      configJson = { engine: 'postgres', database_url: pg.databaseUrl, embedding_disabled: true };
    } else {
      const dbPath = join(home, 'data.pglite');
      const pgLite = await isolatedSharedSkillsEngine(undefined, dbPath);
      engine = pgLite.engine;
      closeDb = pgLite.close;
      configJson = { engine: 'pglite', database_path: dbPath, embedding_disabled: true };
    }

    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [brainDir]);
      await claimWorktree(engine, 'default', brainDir);
      await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
      if (opts.addUnboundWholeRepoSource) {
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
          await tx.executeRaw("INSERT INTO sources(id, name, local_path) VALUES('root-src', 'root-src', $1)", [root]);
        });
        await refreshManagedFilesystemRoots(engine);
      }
      await disposePersistenceConsumer(engine);
      // Release single-owner PGLite lock before spawning the CLI child process.
      if (backend === 'pglite') {
        await engine.disconnect();
        closeDb = undefined;
      }
    });

    await run({ home, root, configPath, configJson });
  } finally {
    await closeDb?.();
    rmSync(home, { recursive: true, force: true });
  }
}

for (const backend of testBackends()) {
  const dbUrl = () => (backend === 'pglite' ? undefined : requirePostgresTestDatabase());

  describe(`managed-persistence dual-root monorepo (${backend})`, () => {
    test('fresh managed-root records persist relative_path, admit disjoint sparse-sibling ops, and fail closed on every brain-subtree touch', async () => {
      const remote = join(work, `fresh-${backend}-${randomUUID().slice(0, 8)}.git`);
      await managedBrain(async ({ engine, root }) => {
        const home = dirname(root);
        const canonRoot = canonicalFilesystemPath(root);
        const canonBrain = canonicalFilesystemPath(join(root, 'brain'));

        // Confirm gbrain.sourceRoot is NOT set in .git/config (exact managed-persistence production shape).
        let sourceRootCfg = '';
        try { sourceRootCfg = git(root, 'config', '--local', '--get-all', 'gbrain.sourceRoot'); } catch { /* unset */ }
        expect(sourceRootCfg).toBe('');

        // Confirm listManagedRootBindings returns BOTH repo-root (with relative_path='brain') and subdir rows.
        const rows = await engine.listManagedRootBindings(hostIdFor(engine));
        const rootRow = rows.find(r => canonicalFilesystemPath(r.local_path) === canonRoot && r.worktree_id !== null);
        const subRow = rows.find(r => canonicalFilesystemPath(r.local_path) === canonBrain && r.worktree_id === null);
        expect(rootRow).toBeDefined();
        expect(rootRow!.source_id).toBe('default');
        expect(rootRow!.relative_path).toBe('brain');
        expect(subRow).toBeDefined();
        expect(subRow!.source_id).toBe('default');
        expect(subRow!.relative_path).toBeNull();

        // Confirm managed-roots/*.json holds BOTH records and repo-root carries relative_path: 'brain'.
        const entries = registryEntries(home);
        const rootEntry = entries.find(e => e.record.root === canonRoot);
        const brainEntry = entries.find(e => e.record.root === canonBrain);
        expect(rootEntry).toBeDefined();
        expect(rootEntry!.record.relative_path).toBe('brain');
        expect(brainEntry).toBeDefined();

        const sibling = makeSparseSibling(remote, `fresh-sib-${backend}`);

        // 1. Explicit --path --pull succeeds; ambient cwd --pull refuses checkout_not_a_source.
        const ambientPull = await runCli(['git', 'commit-push', '--json', '--pull'], { cwd: sibling, home, env: identity });
        expect(ambientPull.exitCode).toBe(1);
        expect(JSON.parse(ambientPull.stdout).code).toBe('checkout_not_a_source');

        const pullOk = await runCli(['git', 'commit-push', '--json', '--pull', '--path', sibling], { cwd: work, home, env: identity });
        expect(pullOk.exitCode, pullOk.stdout + pullOk.stderr).toBe(0);

        // 2. Explicit --path commit-push & --dry-run on non-brain files succeed; ambient cwd & --pending refuse.
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const version = 2;\n');
        const ambientCommit = await commitPush(sibling, home, '--', 'scripts/helper.ts');
        expect(ambientCommit.exitCode).toBe(1);
        expect(JSON.parse(ambientCommit.stdout).code).toBe('checkout_not_a_source');

        const pendingRefused = await runCli(['git', 'commit-push', '--json', '--pending', '--path', sibling], { cwd: work, home, env: identity });
        expect(pendingRefused.exitCode).toBe(1);
        expect(JSON.parse(pendingRefused.stdout).code).toBe('checkout_not_a_source');

        const dryOk = await commitPush(work, home, '--dry-run', '--path', sibling, '--', 'scripts/helper.ts');
        expect(dryOk.exitCode, dryOk.stdout + dryOk.stderr).toBe(0);

        // 2b. Commit BOTH a tracked file and a newly untracked sibling file alongside 26 concurrent uncommitted workspace files:
        //     only the 2 named files commit/push, and all 26 concurrent dirty/untracked files stay intact and unstaged.
        mkdirSync(join(sibling, 'docs', 'daily'), { recursive: true });
        writeFileSync(join(sibling, 'docs', 'daily', '2026-12-21-example.md'), '# Daily synthetic note\n');
        const concurrentDirty: Array<{ rel: string; body: string }> = [];
        writeFileSync(join(sibling, 'docs', 'readme.md'), '# Uncommitted concurrent edit\n');
        concurrentDirty.push({ rel: 'docs/readme.md', body: '# Uncommitted concurrent edit\n' });
        for (let i = 1; i <= 26; i++) {
          const rel = `scripts/concurrent-${String(i).padStart(2, '0')}.ts`;
          const body = `export const concurrent = ${i};\n`;
          writeFileSync(join(sibling, rel), body);
          concurrentDirty.push({ rel, body });
        }
        const pushOk = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts', 'docs/daily/2026-12-21-example.md');
        expect(pushOk.exitCode, pushOk.stdout + pushOk.stderr).toBe(0);
        expect(JSON.parse(pushOk.stdout)).toMatchObject({ outcome: 'pushed', paths: ['scripts/helper.ts', 'docs/daily/2026-12-21-example.md'] });
        const committedFiles = git(sibling, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').split('\n').filter(Boolean).sort();
        expect(committedFiles).toEqual(['docs/daily/2026-12-21-example.md', 'scripts/helper.ts']);
        expect(git(sibling, 'diff', '--cached', '--name-only')).toBe('');
        for (const item of concurrentDirty) {
          expect(readFileSync(join(sibling, item.rel), 'utf8')).toBe(item.body);
        }
        const remainingDirty = git(sibling, 'status', '--porcelain').split('\n').filter(Boolean);
        expect(remainingDirty.length).toBe(concurrentDirty.length);
        // Clean synthetic scratch files before subsequent --untrack / rename checks.
        git(sibling, 'checkout', '--', 'docs/readme.md');
        for (let i = 1; i <= 26; i++) unlinkSync(join(sibling, `scripts/concurrent-${String(i).padStart(2, '0')}.ts`));

        // 3. --untrack on a non-brain file succeeds.
        const untrackOk = await commitPush(work, home, '--untrack', '--path', sibling, '--', 'docs/readme.md');
        expect(untrackOk.exitCode, untrackOk.stdout + untrackOk.stderr).toBe(0);
        expect(JSON.parse(untrackOk.stdout)).toMatchObject({ outcome: 'pushed', paths: ['docs/readme.md'] });

        // 4. Any touch to brain/ (direct, mixed, dry-run, untrack, rename partner, unpushed commit) FAILS CLOSED.
        mkdirSync(join(sibling, 'brain', 'people'), { recursive: true });
        writeFileSync(join(sibling, 'brain', 'people', 'alice-example.md'), 'unauthorized edit\n');
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const version = 3;\n');
        const headBefore = git(sibling, 'rev-parse', 'HEAD');
        for (const args of [
          ['--path', sibling, '--', 'brain/people/alice-example.md'],
          ['--path', sibling, '--', 'scripts/helper.ts', 'brain/people/alice-example.md'],
          ['--dry-run', '--path', sibling, '--', 'brain/people/alice-example.md'],
          ['--untrack', '--path', sibling, '--', 'brain/people/alice-example.md'],
        ]) {
          const refused = await commitPush(work, home, ...args);
          expect(refused.exitCode, `must refuse ${args.join(' ')}`).toBe(1);
          expect(JSON.parse(refused.stdout).code).toBe('checkout_not_a_source');
        }
        expect(git(sibling, 'rev-parse', 'HEAD')).toBe(headBefore);
        expect(git(sibling, 'diff', '--cached', '--name-only')).toBe('');

        // Staged rename from brain/ -> scripts/ must refuse checkout_not_a_source before commit.
        rmSync(join(sibling, 'brain'), { recursive: true, force: true });
        git(sibling, 'sparse-checkout', 'disable');
        git(sibling, 'mv', 'brain/people/alice-example.md', 'scripts/moved-alice.md');
        const renameRefused = await commitPush(work, home, '--path', sibling, '--', 'scripts/moved-alice.md');
        expect(renameRefused.exitCode).toBe(1);
        expect(JSON.parse(renameRefused.stdout).code).toBe('checkout_not_a_source');
        git(sibling, 'reset', '--hard', '-q', headBefore);

        // Unpushed local commit touching brain/ must refuse --push-only and subsequent non-brain commit-push.
        writeFileSync(join(sibling, 'brain', 'people', 'alice-example.md'), 'unpushed brain edit\n');
        git(sibling, 'add', 'brain/people/alice-example.md');
        git(sibling, 'commit', '-qm', 'rogue brain commit');
        const pushOnlyRefused = await runCli(['git', 'commit-push', '--json', '--push-only', '--path', sibling], { cwd: work, home, env: identity });
        expect(pushOnlyRefused.exitCode).toBe(1);
        expect(JSON.parse(pushOnlyRefused.stdout).code).toBe('checkout_not_a_source');
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const version = 4;\n');
        const piggybackRefused = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(piggybackRefused.exitCode).toBe(1);
        expect(JSON.parse(piggybackRefused.stdout).code).toBe('checkout_not_a_source');
      }, { databaseUrl: dbUrl(), sourceDir: 'brain', setup: ({ root }) => seedMonorepo(root, remote) });
    }, 120_000);

    test('upgrade compatibility: legacy on-disk managed-roots JSON auto-refreshes once from local brain, stays DB-free after, and fails closed when offline or when a legacy mixed root+subdir source exists', async () => {
      // A. Pure subdir monorepo upgraded from v0.60.868.0/v0.60.871.0 (no relative_path on disk yet).
      const pureRemote = join(work, `upgrade-pure-${backend}-${randomUUID().slice(0, 8)}.git`);
      await withConfiguredManagedBrain(backend, { remote: pureRemote }, async ({ home, root, configPath, configJson }) => {
        const canonRoot = canonicalFilesystemPath(root);
        stripRelativePathsFromRegistry(home);
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.relative_path).toBeUndefined();

        const sibling = makeSparseSibling(pureRemote, `upgrade-pure-sib-${backend}`);

        // 1. Without config.json (no DB to verify complete binding snapshot), legacy record FAILS CLOSED.
        const offlineRefused = await runCli(['git', 'commit-push', '--json', '--pull', '--path', sibling], { cwd: work, home, env: identity });
        expect(offlineRefused.exitCode).toBe(1);
        expect(JSON.parse(offlineRefused.stdout).code).toBe('checkout_not_a_source');

        // 1a. Missing/unmounted PGLite database_path MUST fail closed WITHOUT creating database_path or PG_VERSION (both --dry-run and live).
        if (backend === 'pglite') {
          const unmountedDb = join(work, `unmounted-pglite-${randomUUID().slice(0, 8)}`);
          writeFileSync(configPath, JSON.stringify({ ...configJson, engine: 'pglite', database_path: unmountedDb }));
          writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const unmountedCheck = 1;\n');
          const unmountedDry = await commitPush(work, home, '--dry-run', '--path', sibling, '--', 'scripts/helper.ts');
          expect(unmountedDry.exitCode).toBe(1);
          expect(JSON.parse(unmountedDry.stdout).code).toBe('checkout_not_a_source');
          expect(existsSync(unmountedDb)).toBe(false);
          const unmountedLive = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
          expect(unmountedLive.exitCode).toBe(1);
          expect(JSON.parse(unmountedLive.stdout).code).toBe('checkout_not_a_source');
          expect(existsSync(unmountedDb)).toBe(false);
          unlinkSync(configPath);
        }

        // 1b. --dry-run on a valid legacy host evaluates read-only without rewriting managed-roots/*.json.
        writeFileSync(configPath, JSON.stringify(configJson));
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const dryLegacy = 1;\n');
        const dryLegacyOk = await commitPush(work, home, '--dry-run', '--path', sibling, '--', 'scripts/helper.ts');
        expect(dryLegacyOk.exitCode, dryLegacyOk.stdout + dryLegacyOk.stderr).toBe(0);
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.relative_path).toBeUndefined();

        // 2. With the host's real config.json in place (zero manual reconfiguration), first mutating/pull run auto-refreshes and succeeds.
        const pullOk = await runCli(['git', 'commit-push', '--json', '--pull', '--path', sibling], { cwd: work, home, env: identity });
        expect(pullOk.exitCode, pullOk.stdout + pullOk.stderr).toBe(0);
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.relative_path).toBe('brain');

        // 3. Remove config.json to prove steady-state runs are 100% DB-free once refreshed.
        unlinkSync(configPath);
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const version = 20;\n');
        const pushOk = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(pushOk.exitCode, pushOk.stdout + pushOk.stderr).toBe(0);
        expect(JSON.parse(pushOk.stdout)).toMatchObject({ outcome: 'pushed', paths: ['scripts/helper.ts'] });

        // 4. Touching brain/ STILL FAILS CLOSED.
        mkdirSync(join(sibling, 'brain', 'people'), { recursive: true });
        writeFileSync(join(sibling, 'brain', 'people', 'alice-example.md'), 'legacy rogue edit\n');
        const brainRefused = await commitPush(work, home, '--path', sibling, '--', 'brain/people/alice-example.md');
        expect(brainRefused.exitCode).toBe(1);
        expect(JSON.parse(brainRefused.stdout).code).toBe('checkout_not_a_source');
      });

      // B. Legacy mixed root+subdir layout (default -> brain AND unbound root-src -> repo root) where
      // v0.60.871.0 collapsed root-src away on disk — even if local gbrain.sourceRoot='brain' was set by
      // an earlier harden: MUST trigger DB refresh and FAIL CLOSED both before and after auto-refresh!
      const mixedLegacyRemote = join(work, `upgrade-mixed-${backend}-${randomUUID().slice(0, 8)}.git`);
      await withConfiguredManagedBrain(backend, { remote: mixedLegacyRemote, addUnboundWholeRepoSource: true }, async ({ home, root, configPath, configJson }) => {
        const canonRoot = canonicalFilesystemPath(root);
        // Simulate exact v0.60.871.0 collapsed on-disk files + local gbrain.sourceRoot='brain'.
        stripRelativePathsFromRegistry(home);
        git(root, 'config', '--local', 'gbrain.sourceRoot', 'brain');
        writeFileSync(configPath, JSON.stringify(configJson));

        const sibling = makeSparseSibling(mixedLegacyRemote, `upgrade-mixed-sib-${backend}`);
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const sneaky = 1;\n');
        const refused = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(refused.exitCode).toBe(1);
        expect(JSON.parse(refused.stdout).code).toBe('checkout_not_a_source');
        // Refresh persisted the discovered whole-repo protection ('') so future DB-free runs stay fail-closed.
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.relative_path).toBe('');

        // Missing or mismatched host.json on a legacy record with gbrain.sourceRoot='brain' MUST NOT mint host.json,
        // MUST NOT strip worktree_id, and MUST FAIL CLOSED!
        stripRelativePathsFromRegistry(home);
        const origWorktreeId = registryEntries(home).find(e => e.record.root === canonRoot)!.record.worktree_id;
        expect(typeof origWorktreeId).toBe('string');
        const hostJsonPath = join(home, '.gbrain', 'persistence', 'host.json');
        const origHostJson = readFileSync(hostJsonPath, 'utf8');
        unlinkSync(hostJsonPath);
        const missingHostRefused = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(missingHostRefused.exitCode).toBe(1);
        expect(JSON.parse(missingHostRefused.stdout).code).toBe('checkout_not_a_source');
        expect(existsSync(hostJsonPath)).toBe(false);
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.worktree_id).toBe(origWorktreeId);

        // Mismatched host.json UUID must ALSO preserve worktree_id and fail closed!
        const parsedHost = JSON.parse(origHostJson) as Record<string, unknown>;
        writeFileSync(hostJsonPath, JSON.stringify({ ...parsedHost, host_id: randomUUID() }));
        const mismatchHostRefused = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(mismatchHostRefused.exitCode).toBe(1);
        expect(JSON.parse(mismatchHostRefused.stdout).code).toBe('checkout_not_a_source');
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.worktree_id).toBe(origWorktreeId);
        writeFileSync(hostJsonPath, origHostJson);
      });
    }, 120_000);

    test('rolled-back transaction never narrows existing on-disk protection before COMMIT', async () => {
      const remote = join(work, `rollback-${backend}-${randomUUID().slice(0, 8)}.git`);
      // 1. Whole-repo managed brain -> rolled-back rebind narrowing to 'brain' keeps relative_path === '' on disk.
      await managedBrain(async ({ engine, root }) => {
        const home = dirname(root);
        const canonRoot = canonicalFilesystemPath(root);
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.relative_path).toBe('');

        await expect(engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
          await tx.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [join(root, 'brain')]);
          await tx.executeRaw("UPDATE persistence_source_bindings SET relative_path='brain' WHERE source_id='default'");
          await refreshManagedFilesystemRoots(tx);
          throw new Error('simulated post-refresh rollback');
        })).rejects.toThrow('simulated post-refresh rollback');

        // Disk MUST still hold whole-repo protection ('') and refuse sparse-sibling commits.
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.relative_path).toBe('');
        const sibling = makeSparseSibling(remote, `rollback-sib-${backend}`);
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const rb = 1;\n');
        const refused = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(refused.exitCode).toBe(1);
        expect(JSON.parse(refused.stdout).code).toBe('checkout_not_a_source');

        // 2. Once a rebind actually commits and refreshes outside tx, disk narrows to 'brain' and admits scripts/.
        // 2. Rolled-back tx on a legacy record (missing relative_path) keeps relative_path omitted so auto-refresh still works!
        stripRelativePathsFromRegistry(home);
        await expect(engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
          await tx.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [join(root, 'brain')]);
          await tx.executeRaw("UPDATE persistence_source_bindings SET relative_path='brain' WHERE source_id='default'");
          await refreshManagedFilesystemRoots(tx);
          throw new Error('simulated legacy rollback');
        })).rejects.toThrow('simulated legacy rollback');
        const afterLegacyRb = registryEntries(home).find(e => e.record.root === canonRoot)!.record;
        expect(afterLegacyRb.relative_path).toBeUndefined();
        expect(afterLegacyRb.relative_paths).toBeUndefined();

        // 3. Once a rebind actually commits and refreshes outside tx, disk narrows to 'brain' and admits scripts/.
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
          await tx.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [join(root, 'brain')]);
          await tx.executeRaw("UPDATE persistence_source_bindings SET relative_path='brain' WHERE source_id='default'");
          await refreshManagedFilesystemRoots(tx);
        });
        await refreshManagedFilesystemRoots(engine);
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.relative_path).toBe('brain');
        const ok = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(ok.exitCode, ok.stdout + ok.stderr).toBe(0);
      }, { databaseUrl: dbUrl(), setup: ({ root }) => seedMonorepo(root, remote) });
    }, 120_000);

    test('multi-source subdirs protect all subtrees; whole-repo, mixed root+subdir, unbound root, gbrain.sourceRoot=., nested clones, and remote=true fail closed', async () => {
      // A. Multi-source monorepo: default -> brain AND notes -> docs on one worktree.
      const multiRemote = join(work, `multi-${backend}-${randomUUID().slice(0, 8)}.git`);
      await managedBrain(async ({ engine, root }) => {
        const home = dirname(root);
        const notesDir = join(root, 'docs');
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
          await tx.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES('notes', 'notes', $1)`, [notesDir]);
        });
        await claimWorktree(engine, 'notes', notesDir);
        await refreshManagedFilesystemRoots(engine);

        const canonRoot = canonicalFilesystemPath(root);
        const rootEntry = registryEntries(home).find(e => e.record.root === canonRoot)!;
        expect(rootEntry.record.relative_paths).toEqual(['brain', 'docs']);

        // Rolled-back removal of notes inside tx MUST preserve both ['brain', 'docs'] on disk!
        await expect(engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
          await tx.executeRaw("DELETE FROM persistence_source_bindings WHERE source_id='notes'");
          await refreshManagedFilesystemRoots(tx);
          throw new Error('simulated drop-source rollback');
        })).rejects.toThrow('simulated drop-source rollback');
        expect(registryEntries(home).find(e => e.record.root === canonRoot)!.record.relative_paths).toEqual(['brain', 'docs']);

        const sibling = makeSparseSibling(multiRemote, `multi-sib-${backend}`, ['scripts', 'docs']);

        // Non-brain/non-docs path succeeds.
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const version = 99;\n');
        const ok = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(ok.exitCode, ok.stdout + ok.stderr).toBe(0);

        // Touching docs/ (second protected source) FAILS CLOSED.
        writeFileSync(join(sibling, 'docs', 'readme.md'), 'unauthorized docs edit\n');
        const docsRefused = await commitPush(work, home, '--path', sibling, '--', 'docs/readme.md');
        expect(docsRefused.exitCode).toBe(1);
        expect(JSON.parse(docsRefused.stdout).code).toBe('checkout_not_a_source');

        // Even if the unbound docs JSON file is removed, relative_paths on root JSON STILL protects docs/.
        const docsCanon = canonicalFilesystemPath(notesDir);
        const docsEntry = registryEntries(home).find(e => e.record.root === docsCanon);
        if (docsEntry) unlinkSync(docsEntry.path);
        const docsStillRefused = await commitPush(work, home, '--path', sibling, '--', 'docs/readme.md');
        expect(docsStillRefused.exitCode).toBe(1);
        expect(JSON.parse(docsStillRefused.stdout).code).toBe('checkout_not_a_source');

        // gbrain.sourceRoot='.' and explicit empty gbrain.sourceRoot='' on canonRoot FAIL CLOSED even when relative_paths is strict.
        for (const badCfg of ['.', '']) {
          git(root, 'config', '--local', '--replace-all', 'gbrain.sourceRoot', badCfg);
          writeFileSync(join(sibling, 'scripts', 'helper.ts'), `export const badCfg = ${JSON.stringify(badCfg)};\n`);
          const badCfgRefused = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
          expect(badCfgRefused.exitCode, `must refuse gbrain.sourceRoot=${JSON.stringify(badCfg)}`).toBe(1);
          expect(JSON.parse(badCfgRefused.stdout).code).toBe('checkout_not_a_source');
        }
        git(root, 'config', '--local', '--unset-all', 'gbrain.sourceRoot');

        // Nested secondary clone inside canonRoot FAILS CLOSED even when outside brain/ and docs/.
        const nested = join(root, 'nested-clone');
        execFileSync('git', ['clone', '-q', '--sparse', multiRemote, nested], { stdio: 'ignore' });
        git(nested, 'sparse-checkout', 'set', '--cone', 'scripts');
        writeFileSync(join(nested, 'scripts', 'helper.ts'), 'export const nested = true;\n');
        const nestedRefused = await commitPush(work, home, '--path', nested, '--', 'scripts/helper.ts');
        expect(nestedRefused.exitCode).toBe(1);
        expect(JSON.parse(nestedRefused.stdout).code).toBe('checkout_not_a_source');
        rmSync(nested, { recursive: true, force: true });

        // Symlinked sibling path still enforces brain/docs protection and admits scripts/.
        const symSibling = join(work, `sym-sib-${backend}-${randomUUID().slice(0, 8)}`);
        symlinkSync(sibling, symSibling);
        const symOk = await commitPush(work, home, '--path', symSibling, '--', 'scripts/helper.ts');
        expect(symOk.exitCode, symOk.stdout + symOk.stderr).toBe(0);
        const symDocsRefused = await commitPush(work, home, '--path', symSibling, '--', 'docs/readme.md');
        expect(symDocsRefused.exitCode).toBe(1);
        expect(JSON.parse(symDocsRefused.stdout).code).toBe('checkout_not_a_source');

        // remote=true MCP parity: cross-source existence oracle stays fail-closed (no slug_in_other_source or path leak).
        const remoteErr = await dispatchToolCall(engine, 'edit_page', {
          slug: 'people/alice-example',
          old_text: 'Initial note.',
          new_text: 'x',
          source: 'notes',
          request_id: randomUUID(),
        }, { remote: true, transport: 'http', sourceId: 'notes', auth: { scope: 'write', allowedSources: ['notes'] } as never });
        expect(remoteErr.isError).toBe(true);
        const remoteText = remoteErr.content.map(c => ('text' in c ? c.text : '')).join('\n');
        expect(remoteText).not.toContain('slug_in_other_source');
        expect(remoteText).not.toContain(canonRoot);
      }, {
        databaseUrl: dbUrl(),
        sourceDir: 'brain',
        setup: async ({ engine, root }) => {
          seedMonorepo(root, multiRemote);
          await importFromContent(engine, 'people/alice-example', '---\ntitle: Alice Example\n---\nInitial note.\n', { sourceId: 'default', noEmbed: true });
        },
      });

      // B. Whole-repo managed brain (relative_path = '') MUST FAIL CLOSED even if a stale subdir record exists.
      const wholeRemote = join(work, `whole-${backend}-${randomUUID().slice(0, 8)}.git`);
      await managedBrain(async ({ engine, root }) => {
        const home = dirname(root);
        const brain = await readPersistenceBrain(engine);
        recordManagedRoots(brain.brain_id, [{ local_path: join(root, 'brain'), source_id: 'default' }]);

        const sibling = makeSparseSibling(wholeRemote, `whole-sib-${backend}`);
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const whole = 1;\n');
        const wholeCommit = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(wholeCommit.exitCode).toBe(1);
        expect(JSON.parse(wholeCommit.stdout).code).toBe('checkout_not_a_source');

        const wholePull = await runCli(['git', 'commit-push', '--json', '--pull', '--path', sibling], { cwd: work, home, env: identity });
        expect(wholePull.exitCode).toBe(1);
        expect(JSON.parse(wholePull.stdout).code).toBe('checkout_not_a_source');
      }, { databaseUrl: dbUrl(), setup: ({ root }) => seedMonorepo(root, wholeRemote) });

      // C. Mixed root+subdir: default -> brain + unbound root-src -> '' collapsing onto canonRoot MUST FAIL CLOSED.
      const mixedRemote = join(work, `mixed-${backend}-${randomUUID().slice(0, 8)}.git`);
      await managedBrain(async ({ engine, root }) => {
        const home = dirname(root);
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
          await tx.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES('root-src', 'root-src', $1)`, [root]);
        });
        await refreshManagedFilesystemRoots(engine);

        const sibling = makeSparseSibling(mixedRemote, `mixed-sib-${backend}`);
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const mixed = 1;\n');
        const mixedRefused = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(mixedRefused.exitCode).toBe(1);
        expect(JSON.parse(mixedRefused.stdout).code).toBe('checkout_not_a_source');
      }, { databaseUrl: dbUrl(), sourceDir: 'brain', setup: ({ root }) => seedMonorepo(root, mixedRemote) });
    }, 120_000);
  });
}

test('unit boundary: canonicalManagedRoots aggregates multi-source relative_paths fail-closed, and protectedBrainSubtreesForDuplicates rejects unbound root, legacy records without refresh, escape paths, and malformed fields', async () => {
  const unitDir = join(work, `unit-${randomUUID().slice(0, 8)}`);
  const remote = join(unitDir, 'remote.git');
  const canon = join(unitDir, 'canon');
  const sibling = join(unitDir, 'sibling');
  mkdirSync(canon, { recursive: true });
  seedMonorepo(canon, remote);
  execFileSync('git', ['clone', '-q', '--sparse', remote, sibling], { stdio: 'ignore' });
  git(sibling, 'sparse-checkout', 'set', '--cone', 'scripts');

  // 1. Multi-source aggregation preserves both strict subtrees order-independently.
  const twoSubdirs = canonicalManagedRoots([
    { local_path: canon, source_id: 'notes', worktree_id: 'wt-1', relative_path: 'docs' },
    { local_path: canon, source_id: 'default', worktree_id: 'wt-1', relative_path: 'brain' },
  ]);
  expect(twoSubdirs).toHaveLength(1);
  expect(twoSubdirs[0]!.relative_paths).toEqual(['brain', 'docs']);

  // 2. Mixed subdir + whole-repo (either bound '' or unbound null) collapses to fail-closed ''.
  const mixedBound = canonicalManagedRoots([
    { local_path: canon, source_id: 'alpha', worktree_id: 'wt-1', relative_path: 'brain' },
    { local_path: canon, source_id: 'zeta', worktree_id: 'wt-1', relative_path: '' },
  ]);
  expect(mixedBound[0]!.relative_path).toBe('');
  const mixedUnbound = canonicalManagedRoots([
    { local_path: canon, source_id: 'alpha', worktree_id: 'wt-1', relative_path: 'brain' },
    { local_path: canon, source_id: 'root-src' },
  ]);
  expect(mixedUnbound[0]!.relative_path).toBe('');

  // 3. Unbound repo-root record (worktree_id absent) NEVER admits and does NOT trigger registry refresh.
  const unboundMatches = findCanonicalDuplicateOrigins(sibling, [
    { root: canon, source_id: 'default' },
    { root: join(canon, 'brain'), source_id: 'default' },
  ]);
  const unboundRes = protectedBrainSubtreesForDuplicates(sibling, unboundMatches);
  expect(unboundRes.subtrees).toBeNull();
  expect(unboundRes.needsRegistryRefresh).toBeUndefined();

  // 4. Legacy managed repo-root record without relative_path fails closed DB-free and signals needsRegistryRefresh,
  //    EVEN when local gbrain.sourceRoot is set on canon!
  git(canon, 'config', '--local', 'gbrain.sourceRoot', 'brain');
  const legacyMatches = findCanonicalDuplicateOrigins(sibling, [
    { root: canon, source_id: 'default', worktree_id: 'wt-1' },
    { root: join(canon, 'brain'), source_id: 'default' },
  ]);
  const legacyRes = protectedBrainSubtreesForDuplicates(sibling, legacyMatches);
  expect(legacyRes.subtrees).toBeNull();
  expect(legacyRes.needsRegistryRefresh).toBe(true);
  git(canon, 'config', '--local', '--unset-all', 'gbrain.sourceRoot');

  // 4b. findCanonicalDuplicateOriginAsync propagates worktree_id, relative_path, and relative_paths.
  const asyncHit = await findCanonicalDuplicateOriginAsync(sibling, [
    { root: canon, source_id: 'default', worktree_id: 'wt-1', relative_path: 'brain', relative_paths: ['brain', 'docs'] },
  ]);
  expect(asyncHit).toMatchObject({ worktree_id: 'wt-1', relative_path: 'brain', relative_paths: ['brain', 'docs'] });

  // 5. Escaping, absolute, or root relative_path values fail closed WITHOUT needsRegistryRefresh.
  for (const bad of ['', '.', '../outside', '/etc/passwd', 'brain/..']) {
    const badMatches = findCanonicalDuplicateOrigins(sibling, [
      { root: canon, source_id: 'default', worktree_id: 'wt-1', relative_path: bad },
    ]);
    const badRes = protectedBrainSubtreesForDuplicates(sibling, badMatches);
    expect(badRes.subtrees, `must fail closed for ${JSON.stringify(bad)}`).toBeNull();
    expect(badRes.needsRegistryRefresh).toBeUndefined();
  }

  // 6. Enclosing sibling clone (sibling enclosing canon) fails closed.
  expect(protectedBrainSubtreesForDuplicates(unitDir, findCanonicalDuplicateOrigins(sibling, [
    { root: canon, source_id: 'default', worktree_id: 'wt-1', relative_path: 'brain' },
  ])).subtrees).toBeNull();

  // 7. Post-refresh legacy guard fails closed when duplicate probing returns empty, drops a legacy root,
  //    or yields any duplicate record on that root without worktree_id / explicit scope.
  const canonNorm = canonicalFilesystemPath(canon);
  const legacySet = new Set([canonNorm]);
  const verifiedDup = findCanonicalDuplicateOrigins(sibling, [
    { root: canon, source_id: 'default', worktree_id: 'wt-1', relative_path: 'brain' },
  ]);
  expect(hasVerifiedPostRefreshLegacyRoots(legacySet, [])).toBe(false);
  expect(hasVerifiedPostRefreshLegacyRoots(legacySet, verifiedDup)).toBe(true);
  expect(hasVerifiedPostRefreshLegacyRoots(legacySet, [
    ...verifiedDup,
    { ...verifiedDup[0]!, worktree_id: undefined },
  ])).toBe(false);
  expect(hasVerifiedPostRefreshLegacyRoots(legacySet, [
    { ...verifiedDup[0]!, relative_path: undefined, relative_paths: undefined },
  ])).toBe(false);
});
