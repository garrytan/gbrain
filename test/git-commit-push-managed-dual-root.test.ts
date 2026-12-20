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
 *    - Upgrade parity for already-written v0.60.868.0/v0.60.871.0 managed-roots/*.json files
 *      that lack relative_path: a legacy repo-root managed worktree record admits disjoint
 *      sparse-sibling writes ONLY when an unbound companion subdirectory record on the exact
 *      same canonical toplevel, source_id, source_incarnation, and brain_id unambiguously
 *      proves its single strict subdirectory.
 *    - Strict fail-closed boundary: any touch to protected brain subtrees (direct path,
 *      mixed batch, --dry-run, --untrack, rename partner, unpushed commit, merge -s ours),
 *      ambient cwd without --path, --pending, whole-repo sources, mixed root+subdir sources,
 *      multi-source subdirs, missing/mismatched/ambiguous legacy companions, nested/enclosing
 *      clones, gbrain.sourceRoot='.', and remote=true cross-source existence isolation.
 * 2. Fails when: managed-persistence dual-root monorepos fail closed on disjoint non-brain
 *    sparse-sibling commits/pulls, OR when any fail-closed boundary widens access.
 * 3. Real seams: real Git bare remotes + sparse checkouts, managedBrain() (claimWorktree +
 *    activateSharedSkillPersistence + refreshManagedFilesystemRoots), runCli(), dispatchToolCall(),
 *    on both PGLite and real PostgreSQL 16.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { refreshManagedFilesystemRoots } from '../src/core/persistence/filesystem-guard.ts';
import { hostIdFor } from '../src/core/persistence/identity.ts';
import { readPersistenceBrain } from '../src/core/persistence/managed-mode.ts';
import { canonicalFilesystemPath, canonicalManagedRoots, recordManagedRoots } from '../src/core/persistence/root-registry.ts';
import { findCanonicalDuplicateOrigins, protectedBrainSubtreesForDuplicates } from '../src/core/git/remote-origin.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { managedBrain } from './helpers/managed-brain.ts';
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
        expect((rootRow as { relative_path?: string | null }).relative_path).toBe('brain');
        expect(subRow).toBeDefined();
        expect(subRow!.source_id).toBe('default');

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

        const pushOk = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(pushOk.exitCode, pushOk.stdout + pushOk.stderr).toBe(0);
        expect(JSON.parse(pushOk.stdout)).toMatchObject({ outcome: 'pushed', paths: ['scripts/helper.ts'] });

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

    test('upgrade compatibility: legacy on-disk managed-roots JSON without relative_path admits disjoint sibling iff companion proves subdir and fails closed on missing/mismatched/ambiguous companions', async () => {
      const remote = join(work, `legacy-${backend}-${randomUUID().slice(0, 8)}.git`);
      await managedBrain(async ({ root }) => {
        const home = dirname(root);
        const canonRoot = canonicalFilesystemPath(root);
        const canonBrain = canonicalFilesystemPath(join(root, 'brain'));

        // Strip relative_path / relative_paths from on-disk JSON to reproduce exact v0.60.868.0/v0.60.871.0 files.
        const entries = registryEntries(home);
        const rootEntry = entries.find(e => e.record.root === canonRoot)!;
        const brainEntry = entries.find(e => e.record.root === canonBrain)!;
        const legacyRootRecord = { ...rootEntry.record };
        delete legacyRootRecord.relative_path;
        delete legacyRootRecord.relative_paths;
        writeFileSync(rootEntry.path, JSON.stringify(legacyRootRecord));
        const legacyBrainRecord = { ...brainEntry.record };
        delete legacyBrainRecord.relative_path;
        delete legacyBrainRecord.relative_paths;
        writeFileSync(brainEntry.path, JSON.stringify(legacyBrainRecord));

        const sibling = makeSparseSibling(remote, `legacy-sib-${backend}`);

        // 1. Without any DB refresh/reconfiguration, legacy dual-root pair admits non-brain pull + commit-push.
        const pullOk = await runCli(['git', 'commit-push', '--json', '--pull', '--path', sibling], { cwd: work, home, env: identity });
        expect(pullOk.exitCode, pullOk.stdout + pullOk.stderr).toBe(0);

        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const version = 20;\n');
        const pushOk = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(pushOk.exitCode, pushOk.stdout + pushOk.stderr).toBe(0);
        expect(JSON.parse(pushOk.stdout)).toMatchObject({ outcome: 'pushed', paths: ['scripts/helper.ts'] });

        // 2. Touching brain/ under legacy pair STILL FAILS CLOSED.
        mkdirSync(join(sibling, 'brain', 'people'), { recursive: true });
        writeFileSync(join(sibling, 'brain', 'people', 'alice-example.md'), 'legacy rogue edit\n');
        const brainRefused = await commitPush(work, home, '--path', sibling, '--', 'brain/people/alice-example.md');
        expect(brainRefused.exitCode).toBe(1);
        expect(JSON.parse(brainRefused.stdout).code).toBe('checkout_not_a_source');
        rmSync(join(sibling, 'brain'), { recursive: true, force: true });

        // 3. Mismatched source_id on companion -> FAIL CLOSED.
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const version = 21;\n');
        writeFileSync(brainEntry.path, JSON.stringify({ ...legacyBrainRecord, source_id: 'other-source' }));
        const badSourceId = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(badSourceId.exitCode).toBe(1);
        expect(JSON.parse(badSourceId.stdout).code).toBe('checkout_not_a_source');

        // 4. Mismatched source_incarnation on companion -> FAIL CLOSED.
        writeFileSync(brainEntry.path, JSON.stringify({ ...legacyBrainRecord, source_incarnation: randomUUID() }));
        const badIncarnation = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(badIncarnation.exitCode).toBe(1);
        expect(JSON.parse(badIncarnation.stdout).code).toBe('checkout_not_a_source');

        // 5. Mismatched brain_id on companion -> FAIL CLOSED.
        writeFileSync(brainEntry.path, JSON.stringify({ ...legacyBrainRecord, brain_id: randomUUID() }));
        const badBrainId = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(badBrainId.exitCode).toBe(1);
        expect(JSON.parse(badBrainId.stdout).code).toBe('checkout_not_a_source');

        // 6. Ambiguous two distinct subdirectory companions for same source_id -> FAIL CLOSED.
        writeFileSync(brainEntry.path, JSON.stringify(legacyBrainRecord));
        const altDir = join(root, 'docs');
        const altKey = createHash('sha256').update(canonicalFilesystemPath(altDir)).digest('hex');
        const altFile = join(dirname(brainEntry.path), `${legacyBrainRecord.brain_id}.${altKey}.json`);
        writeFileSync(altFile, JSON.stringify({ ...legacyBrainRecord, root: canonicalFilesystemPath(altDir), local_path: canonicalFilesystemPath(altDir) }));
        const ambiguous = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(ambiguous.exitCode).toBe(1);
        expect(JSON.parse(ambiguous.stdout).code).toBe('checkout_not_a_source');
        unlinkSync(altFile);

        // 7. Missing companion (legacy repo-root record alone, e.g. whole-repo brain) -> FAIL CLOSED.
        unlinkSync(brainEntry.path);
        const noCompanion = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(noCompanion.exitCode).toBe(1);
        expect(JSON.parse(noCompanion.stdout).code).toBe('checkout_not_a_source');
      }, { databaseUrl: dbUrl(), sourceDir: 'brain', setup: ({ root }) => seedMonorepo(root, remote) });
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

        // gbrain.sourceRoot='.' on canonRoot FAILS CLOSED even when relative_paths is strict.
        git(root, 'config', '--local', 'gbrain.sourceRoot', '.');
        writeFileSync(join(sibling, 'scripts', 'helper.ts'), 'export const version = 100;\n');
        const dotCfgRefused = await commitPush(work, home, '--path', sibling, '--', 'scripts/helper.ts');
        expect(dotCfgRefused.exitCode).toBe(1);
        expect(JSON.parse(dotCfgRefused.stdout).code).toBe('checkout_not_a_source');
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
        // Simulate a stale subdir JSON record left on disk from an earlier layout.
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

test('unit boundary: canonicalManagedRoots aggregates multi-source relative_paths fail-closed, and protectedBrainSubtreesForDuplicates rejects unbound root, escape paths, and malformed fields', () => {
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
  expect((twoSubdirs[0] as { relative_paths?: string[] }).relative_paths).toEqual(['brain', 'docs']);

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

  // 3. Unbound repo-root record (worktree_id absent) NEVER borrows a same-source_id subdir companion.
  const unboundMatches = findCanonicalDuplicateOrigins(sibling, [
    { root: canon, source_id: 'default' },
    { root: join(canon, 'brain'), source_id: 'default' },
  ]);
  expect(protectedBrainSubtreesForDuplicates(sibling, unboundMatches).subtrees).toBeNull();

  // 4. Escaping, absolute, or root relative_path values fail closed.
  for (const bad of ['', '.', '../outside', '/etc/passwd', 'brain/..']) {
    const badMatches = findCanonicalDuplicateOrigins(sibling, [
      { root: canon, source_id: 'default', worktree_id: 'wt-1', relative_path: bad } as never,
    ]);
    expect(protectedBrainSubtreesForDuplicates(sibling, badMatches).subtrees, `must fail closed for ${JSON.stringify(bad)}`).toBeNull();
  }

  // 5. Enclosing sibling clone (sibling enclosing canon) fails closed.
  expect(protectedBrainSubtreesForDuplicates(unitDir, findCanonicalDuplicateOrigins(sibling, [
    { root: canon, source_id: 'default', worktree_id: 'wt-1', relative_path: 'brain' } as never,
  ])).subtrees).toBeNull();
});
