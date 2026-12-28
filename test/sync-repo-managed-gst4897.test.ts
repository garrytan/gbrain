/**
 * GST-4897 (Prompt 1 A3): `gbrain sync --repo <path>` on a managed brain
 * (created by `gbrain init --pglite --no-embedding`) must not ignore `<path>`,
 * blame the gbrain-owned default content directory, or print a circular
 * `Fix: gbrain sync --source default` hint that fails with `sync_not_applicable`
 * again.
 *
 * Covers:
 * - Fresh HOME (`gbrain init --pglite --no-embedding`):
 *   1. `gbrain sync --repo <unregistered-git-repo>` refuses `sync_not_applicable`
 *      (`reason: unregistered_repo`) naming the repo path; its `Fix:` runs
 *      verbatim and exits 0 on the first try; re-running `gbrain sync --repo <git-repo>`
 *      then exits 0 and imports the committed page.
 *   2. `gbrain sync --repo <unregistered-plain-dir>` refuses `sync_not_applicable`
 *      (`reason: unregistered_repo`) naming the folder path; its `Fix:`
 *      (`gbrain import ...`) runs verbatim and exits 0 on the first try and
 *      imports the page into `default`.
 *   3. `gbrain sync --repo <uncommitted-git-repo>` refuses `sync_not_applicable`
 *      with a `Fix:` that exits 0 on the first try.
 *   4. `gbrain sync --source default --repo <git-repo>` and `--source default --repo <plain-dir>`
 *      never print `Fix: gbrain sync --source default`; their `Fix:` exits 0 on the first try.
 *   5. `gbrain sync --source default --repo <registered-git-repo>` points `Fix:` at
 *      the registered source, and running `Fix:` exits 0 on the first try.
 *   6. `gbrain sync --repo <nonexistent-path>` returns typed `not_found` (no raw ENOENT)
 *      with a `Fix:` that exits 0 on the first try.
 *   7. Direct `resolveManagedSyncContext` on a gbrain-owned content directory refuses
 *      `content_directory` (import fix), never `plain_directory` (`gbrain sync --source default`).
 *   8. Managed brain with two non-default sources + unregistered `--repo <git-repo>`
 *      and `--repo <plain-dir>`: both print a first-try-working `sources add` fix,
 *      after which `gbrain sync --repo <path>` exits 0.
 *   9. `gbrain --help` advertises `sync [--source <id>]` (not `sync [--repo <path>]`),
 *      and `gbrain sync --help` no longer claims `--repo` defaults to a path saved by `gbrain init`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createEngine } from '../src/core/engine-factory.ts';
import { loadConfig } from '../src/core/config.ts';
import { performSync } from '../src/commands/sync.ts';
import { resolveManagedSyncContext } from '../src/core/persistence/sync-discovery.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI = join(REPO_ROOT, 'src', 'cli.ts');
const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function cleanEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (
      k === 'GBRAIN_HOME' ||
      k === 'GBRAIN_SOURCE' ||
      k === 'GBRAIN_BRAIN_ID' ||
      k === 'GBRAIN_ALLOW_DEFAULT_WRITE' ||
      k === 'DATABASE_URL' ||
      k === 'GBRAIN_DATABASE_URL' ||
      k === 'GBRAIN_PGBOUNCER_URL' ||
      k === 'GBRAIN_PGBOUNCER_DIRECT_URL' ||
      k === 'OPENAI_API_KEY' ||
      k === 'VOYAGE_API_KEY' ||
      k === 'ANTHROPIC_API_KEY' ||
      k === 'GEMINI_API_KEY' ||
      k === 'GOOGLE_API_KEY' ||
      k === 'OPENROUTER_API_KEY'
    ) continue;
    env[k] = v;
  }
  env.HOME = home;
  return env;
}

function runCli(home: string, args: string[], cwd = REPO_ROOT) {
  const res = spawnSync(process.execPath, ['run', CLI, ...args], {
    cwd,
    env: cleanEnv(home),
    encoding: 'utf8',
    timeout: 120_000,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function initFreshHome(): { root: string; home: string } {
  const root = makeTempDir('gbrain-gst4897-');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const init = runCli(home, ['init', '--pglite', '--no-embedding']);
  if (init.status !== 0) {
    throw new Error(`gbrain init failed (${init.status}):\n${init.stderr}\n${init.stdout}`);
  }
  return { root, home };
}

function makeGitRepo(parent: string, name: string, personName: string, slug: string): string {
  const dir = join(parent, name);
  mkdirSync(join(dir, 'people'), { recursive: true });
  writeFileSync(
    join(dir, 'people', `${slug}.md`),
    `---\ntitle: "${personName}"\ntype: "person"\n---\n\n# ${personName}\n\nWorks at [[companies/acme-example]].\n`,
  );
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: dir });
  return realpathSync(dir);
}

function makePlainDir(parent: string, name: string, personName: string, slug: string): string {
  const dir = join(parent, name);
  mkdirSync(join(dir, 'people'), { recursive: true });
  writeFileSync(
    join(dir, 'people', `${slug}.md`),
    `---\ntitle: "${personName}"\ntype: "person"\n---\n\n# ${personName}\n\nWorks at [[companies/acme-example]].\n`,
  );
  return realpathSync(dir);
}

function parseJsonEnvelope(stdout: string): Record<string, any> {
  const trimmed = stdout.trim();
  const start = trimmed.indexOf('{');
  if (start === -1) throw new Error(`No JSON envelope in stdout:\n${stdout}`);
  return JSON.parse(trimmed.slice(start));
}

function runFixArgv(home: string, argv: string[]) {
  expect(argv[0]).toBe('gbrain');
  return runCli(home, argv.slice(1));
}

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('GST-4897: gbrain sync --repo <path> on managed brains', () => {
  test('unregistered git repo refuses naming <path>; Fix runs verbatim and makes sync --repo succeed', () => {
    const { root, home } = initFreshHome();
    const gitRepo = makeGitRepo(root, 'acme-notes', 'Alice Example', 'alice-example');

    const first = runCli(home, ['sync', '--repo', gitRepo, '--json']);
    expect(first.status).toBe(1);
    expect(first.stderr).not.toContain('importing source default');
    const env = parseJsonEnvelope(first.stdout);
    expect(env.code).toBe('sync_not_applicable');
    expect(env.reason).toBe('unregistered_repo');
    expect(env.message).toContain(gitRepo);
    expect(env.message).not.toContain('.gbrain/content/');
    expect(env.fix?.argv).toEqual(['gbrain', 'sources', 'add', 'acme-notes', '--path', gitRepo, '--brain', 'host']);

    // Text mode prints the same actionable Fix line and never suggests `gbrain sync --source default`.
    const textRun = runCli(home, ['sync', '--repo', gitRepo]);
    expect(textRun.status).toBe(1);
    expect(textRun.stderr).toContain('Error [sync_not_applicable]:');
    expect(textRun.stderr).toContain(gitRepo);
    expect(textRun.stderr).not.toContain('Fix: gbrain sync --source default');
    expect(textRun.stderr).toContain('Fix: gbrain sources add acme-notes --path');

    // Running the exact Fix command succeeds on the first try.
    const fixRun = runFixArgv(home, env.fix.argv);
    expect(fixRun.status).toBe(0);

    // Re-running the original `gbrain sync --repo <gitRepo>` (and relative path) now succeeds and imports the page.
    const synced = runCli(home, ['sync', '--repo', './acme-notes'], root);
    expect(synced.status).toBe(0);
    const getPage = runCli(home, ['get', 'people/alice-example', '--source', 'acme-notes']);
    expect(getPage.status).toBe(0);
    expect(getPage.stdout).toContain('Alice Example');
  }, 180_000);

  test('unregistered plain folder refuses naming <path>; Fix imports it on the first try', () => {
    const { root, home } = initFreshHome();
    const plainDir = makePlainDir(root, 'plain-notes', 'Bob Example', 'bob-example');

    const first = runCli(home, ['sync', '--repo', plainDir, '--json']);
    expect(first.status).toBe(1);
    expect(first.stderr).not.toContain('importing source default');
    const env = parseJsonEnvelope(first.stdout);
    expect(env.code).toBe('sync_not_applicable');
    expect(env.reason).toBe('unregistered_repo');
    expect(env.message).toContain(plainDir);
    expect(env.message).not.toContain('.gbrain/content/');
    expect(env.fix?.argv).toEqual(['gbrain', 'import', plainDir, '--no-embed', '--source', 'default', '--brain', 'host']);

    // Running the exact Fix command succeeds on the first try and imports the page.
    const fixRun = runFixArgv(home, env.fix.argv);
    expect(fixRun.status).toBe(0);
    const getPage = runCli(home, ['get', 'people/bob-example', '--source', 'default']);
    expect(getPage.status).toBe(0);
    expect(getPage.stdout).toContain('Bob Example');
  }, 180_000);

  test('uncommitted git repo (0 commits) gives a Fix that succeeds on the first try', () => {
    const { root, home } = initFreshHome();
    const emptyGit = makePlainDir(root, 'unborn-git', 'Carol Example', 'carol-example');
    execFileSync('git', ['init', '-q'], { cwd: emptyGit });

    const first = runCli(home, ['sync', '--repo', emptyGit, '--json']);
    expect(first.status).toBe(1);
    const env = parseJsonEnvelope(first.stdout);
    expect(env.code).toBe('sync_not_applicable');
    expect(env.reason).toBe('unregistered_repo');
    expect(env.fix?.argv).toEqual(['gbrain', 'import', emptyGit, '--no-embed', '--source', 'default', '--brain', 'host']);

    const fixRun = runFixArgv(home, env.fix.argv);
    expect(fixRun.status).toBe(0);
    const getPage = runCli(home, ['get', 'people/carol-example', '--source', 'default']);
    expect(getPage.status).toBe(0);
  }, 180_000);

  test('explicit --source default --repo <path> and registered-source mismatch never give a circular default sync hint', () => {
    const { root, home } = initFreshHome();
    const gitRepo = makeGitRepo(root, 'notes-alpha', 'Alice Example', 'alice-example');
    const plainDir = makePlainDir(root, 'notes-beta', 'Bob Example', 'bob-example');

    // Explicit --source default with unregistered git repo
    const r1 = runCli(home, ['sync', '--source', 'default', '--repo', gitRepo, '--json']);
    expect(r1.status).toBe(1);
    const env1 = parseJsonEnvelope(r1.stdout);
    expect(env1.code).toBe('sync_not_applicable');
    expect(env1.fix?.command).not.toContain('gbrain sync --source default');
    expect(runFixArgv(home, env1.fix.argv).status).toBe(0);

    // Now gitRepo is registered as notes-alpha; explicit --source default --repo <gitRepo> must point to notes-alpha, not default
    const r2 = runCli(home, ['sync', '--source', 'default', '--repo', gitRepo, '--json']);
    expect(r2.status).toBe(1);
    const env2 = parseJsonEnvelope(r2.stdout);
    expect(env2.code).toBe('source_changed');
    expect(env2.fix?.argv).toEqual(['gbrain', 'sync', '--no-pull', '--no-embed', '--source', 'notes-alpha', '--brain', 'host']);
    expect(runFixArgv(home, env2.fix.argv).status).toBe(0);

    // Explicit --source default with unregistered plain dir
    const r3 = runCli(home, ['sync', '--source', 'default', '--repo', plainDir, '--json']);
    expect(r3.status).toBe(1);
    const env3 = parseJsonEnvelope(r3.stdout);
    expect(env3.code).toBe('sync_not_applicable');
    expect(env3.fix?.argv).toEqual(['gbrain', 'import', plainDir, '--no-embed', '--source', 'default', '--brain', 'host']);
    expect(runFixArgv(home, env3.fix.argv).status).toBe(0);
  }, 180_000);

  test('nonexistent or non-directory --repo path returns typed error (no raw ENOENT/ENOTDIR) with a working Fix', () => {
    const { root, home } = initFreshHome();
    const missing = join(root, 'does-not-exist');

    const res = runCli(home, ['sync', '--repo', missing, '--json']);
    expect(res.status).toBe(1);
    const env = parseJsonEnvelope(res.stdout);
    expect(env.code).toBe('not_found');
    expect(env.message).toContain(missing);
    expect(runFixArgv(home, env.fix.argv).status).toBe(0);

    const singleFile = join(root, 'single-note.md');
    writeFileSync(singleFile, '---\ntitle: "Single Note"\ntype: "note"\n---\n\n# Single Note\n');
    const fileRes = runCli(home, ['sync', '--repo', singleFile, '--json']);
    expect(fileRes.status).toBe(2);
    const fileEnv = parseJsonEnvelope(fileRes.stdout);
    expect(fileEnv.code).toBe('invalid_params');
    // Never auto-run an explicit file import (could overwrite DB edits or bypass #4583 default-write guard).
    expect(fileEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);
    expect(runFixArgv(home, fileEnv.fix.argv).status).toBe(0);
  }, 180_000);

  test('managed brain with two non-default sources: unregistered --repo gives first-try sources add Fix', () => {
    const { root, home } = initFreshHome();
    const repoA = makeGitRepo(root, 'vault-a', 'Alice Example', 'alice-example');
    const repoB = makeGitRepo(root, 'vault-b', 'Bob Example', 'bob-example');
    const repoC = makeGitRepo(root, 'vault-c', 'Carol Example', 'carol-example');
    const plainD = makePlainDir(root, 'plain-d', 'Dana Example', 'dana-example');

    expect(runCli(home, ['sources', 'add', 'vault-a', '--path', repoA]).status).toBe(0);
    expect(runCli(home, ['sources', 'add', 'vault-b', '--path', repoB]).status).toBe(0);
    expect(runCli(home, ['sync', '--repo', repoA]).status).toBe(0);
    expect(runCli(home, ['sync', '--repo', repoB]).status).toBe(0);

    // Unregistered git repo C
    const rC = runCli(home, ['sync', '--repo', repoC, '--json']);
    expect(rC.status).toBe(1);
    const envC = parseJsonEnvelope(rC.stdout);
    expect(envC.code).toBe('sync_not_applicable');
    expect(envC.reason).toBe('unregistered_repo');
    expect(envC.fix?.argv).toEqual(['gbrain', 'sources', 'add', 'vault-c', '--path', repoC, '--brain', 'host']);
    expect(runFixArgv(home, envC.fix.argv).status).toBe(0);
    expect(runCli(home, ['sync', '--repo', repoC]).status).toBe(0);

    // Unregistered plain folder D (non-default sources own content, so Fix registers rather than dumping into default)
    const rD = runCli(home, ['sync', '--repo', plainD, '--json']);
    expect(rD.status).toBe(1);
    const envD = parseJsonEnvelope(rD.stdout);
    expect(envD.code).toBe('sync_not_applicable');
    expect(envD.reason).toBe('unregistered_repo');
    expect(envD.fix?.argv).toEqual(['gbrain', 'sources', 'add', 'plain-d', '--path', plainD, '--brain', 'host']);
    expect(runFixArgv(home, envD.fix.argv).status).toBe(0);
    expect(runCli(home, ['sync', '--repo', plainD]).status).toBe(0);
  }, 240_000);

  test('resolveManagedSyncContext on a gbrain-owned content directory refuses content_directory, never plain_directory', async () => {
    const { home } = initFreshHome();
    await withEnv({ HOME: home, GBRAIN_HOME: home }, async () => {
      const cfg = loadConfig()!;
      const engine = await createEngine(cfg);
      await engine.connect(cfg);
      try {
        await expect(resolveManagedSyncContext(engine, { sourceId: 'default', noPull: true })).rejects.toMatchObject({
          code: 'sync_not_applicable',
          reason: 'content_directory',
          fix: { argv: ['gbrain', 'import', '<dir>', '--no-embed', '--source', 'default'] },
        });
      } finally {
        await engine.disconnect();
      }
    });
    // Bare `gbrain sync` on a fresh managed brain also refuses content_directory without the misleading managed-pull notice.
    const bare = runCli(home, ['sync', '--json']);
    expect(bare.status).toBe(1);
    expect(bare.stderr).not.toContain('importing source default');
    const bareEnv = parseJsonEnvelope(bare.stdout);
    expect(bareEnv.code).toBe('sync_not_applicable');
    expect(bareEnv.reason).toBe('content_directory');
  }, 120_000);

  test('enclosing parent redirects single Git/plain child preserving --dry-run/--no-embed, and lists multiple children without suggesting overlapping sources add', () => {
    const { root, home } = initFreshHome();
    const parentGit = join(root, 'workspace-git');
    mkdirSync(parentGit, { recursive: true });
    const childGit = makeGitRepo(parentGit, 'child-git', 'Alice Example', 'alice-example');
    expect(runCli(home, ['sources', 'add', 'child-git', '--path', childGit]).status).toBe(0);

    // Single Git child: --dry-run --no-embed preserved on redirect Fix
    const dryRedirect = runCli(home, ['sync', '--repo', parentGit, '--dry-run', '--no-embed', '--json']);
    expect(dryRedirect.status).toBe(1);
    const dryEnv = parseJsonEnvelope(dryRedirect.stdout);
    expect(dryEnv.code).toBe('source_changed');
    expect(dryEnv.fix?.argv).toEqual(['gbrain', 'sync', '--no-pull', '--dry-run', '--no-embed', '--source', 'child-git', '--brain', 'host']);
    expect(runFixArgv(home, dryEnv.fix.argv).status).toBe(0);

    // Single Git child without dry-run: Fix runs verbatim and syncs
    const gitRedirect = runCli(home, ['sync', '--repo', parentGit, '--json']);
    expect(gitRedirect.status).toBe(1);
    const gitEnv = parseJsonEnvelope(gitRedirect.stdout);
    expect(gitEnv.code).toBe('source_changed');
    expect(gitEnv.fix?.argv).toEqual(['gbrain', 'sync', '--no-pull', '--no-embed', '--source', 'child-git', '--brain', 'host']);
    expect(runFixArgv(home, gitEnv.fix.argv).status).toBe(0);

    // Single plain-dir child: no --no-pull on redirect Fix
    const parentPlain = join(root, 'workspace-plain');
    mkdirSync(parentPlain, { recursive: true });
    const childPlain = makePlainDir(parentPlain, 'child-plain', 'Bob Example', 'bob-example');
    expect(runCli(home, ['sources', 'add', 'child-plain', '--path', childPlain]).status).toBe(0);
    const plainRedirect = runCli(home, ['sync', '--repo', parentPlain, '--json']);
    expect(plainRedirect.status).toBe(1);
    const plainEnv = parseJsonEnvelope(plainRedirect.stdout);
    expect(plainEnv.code).toBe('source_changed');
    expect(plainEnv.fix?.argv).toEqual(['gbrain', 'sync', '--no-embed', '--source', 'child-plain', '--brain', 'host']);
    expect(runFixArgv(home, plainEnv.fix.argv).status).toBe(0);

    // Parent enclosing two registered sources: never offers overlapping `sources add`
    const multiParent = join(root, 'workspace-multi');
    mkdirSync(multiParent, { recursive: true });
    const childA = makeGitRepo(multiParent, 'sub-a', 'Carol Example', 'carol-example');
    const childB = makeGitRepo(multiParent, 'sub-b', 'Dana Example', 'dana-example');
    expect(runCli(home, ['sources', 'add', 'sub-a', '--path', childA]).status).toBe(0);
    expect(runCli(home, ['sources', 'add', 'sub-b', '--path', childB]).status).toBe(0);
    const multiRes = runCli(home, ['sync', '--repo', multiParent, '--json']);
    expect(multiRes.status).toBe(1);
    const multiEnv = parseJsonEnvelope(multiRes.stdout);
    expect(multiEnv.code).toBe('source_changed');
    expect(multiEnv.message).toContain('sub-a');
    expect(multiEnv.message).toContain('sub-b');
    expect(multiEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);
    expect(runFixArgv(home, multiEnv.fix.argv).status).toBe(0);
  }, 240_000);

  test('--dry-run on unregistered repo/folder never emits executable write fix, and missing --src-subpath never widens to parent root', () => {
    const { root, home } = initFreshHome();
    const gitRepo = makeGitRepo(root, 'dry-git', 'Alice Example', 'alice-example');
    const plainDir = makePlainDir(root, 'dry-plain', 'Bob Example', 'bob-example');

    // --dry-run on unregistered git repo emits read-only sources list, never sources add
    const dryGit = runCli(home, ['sync', '--repo', gitRepo, '--dry-run', '--json']);
    expect(dryGit.status).toBe(1);
    const dryGitEnv = parseJsonEnvelope(dryGit.stdout);
    expect(dryGitEnv.code).toBe('sync_not_applicable');
    expect(dryGitEnv.reason).toBe('unregistered_repo');
    expect(dryGitEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);

    // --dry-run on unregistered plain dir emits read-only sources list, never import
    const dryPlain = runCli(home, ['sync', '--repo', plainDir, '--dry-run', '--json']);
    expect(dryPlain.status).toBe(1);
    const dryPlainEnv = parseJsonEnvelope(dryPlain.stdout);
    expect(dryPlainEnv.code).toBe('sync_not_applicable');
    expect(dryPlainEnv.reason).toBe('unregistered_repo');
    expect(dryPlainEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);

    // Missing --src-subpath refuses that exact subpath (not_found), never widens to gitRepo
    const badSub = runCli(home, ['sync', '--repo', gitRepo, '--src-subpath', 'typo-dir', '--json']);
    expect(badSub.status).toBe(1);
    const badSubEnv = parseJsonEnvelope(badSub.stdout);
    expect(badSubEnv.code).toBe('not_found');
    expect(badSubEnv.message).toContain('typo-dir');
    expect(badSubEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);

    // Non-directory --src-subpath refuses invalid_params, never widens to gitRepo
    const fileSub = runCli(home, ['sync', '--repo', gitRepo, '--src-subpath', 'people/alice-example.md', '--json']);
    expect(fileSub.status).toBe(2);
    const fileSubEnv = parseJsonEnvelope(fileSub.stdout);
    expect(fileSubEnv.code).toBe('invalid_params');
    expect(fileSubEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);
  }, 180_000);

  test('active DB-only non-default source prevents unscoped plain-dir Fix from writing into default', () => {
    const { root, home } = initFreshHome();
    const plainDir = makePlainDir(root, 'db-only-plain', 'Alice Example', 'alice-example');

    // Create an active DB-only non-default source (no --path)
    const addDbOnly = runCli(home, ['sources', 'add', 'db-notes']);
    expect(addDbOnly.status).toBe(0);

    const res = runCli(home, ['sync', '--repo', plainDir, '--json']);
    expect(res.status).toBe(1);
    const env = parseJsonEnvelope(res.stdout);
    expect(env.code).toBe('sync_not_applicable');
    expect(env.reason).toBe('unregistered_repo');
    expect(env.fix?.argv).toEqual(['gbrain', 'sources', 'add', 'db-only-plain', '--path', plainDir, '--brain', 'host']);
    expect(runFixArgv(home, env.fix.argv).status).toBe(0);
    expect(runCli(home, ['sync', '--repo', plainDir]).status).toBe(0);
  }, 180_000);

  test('dry-run on owned content dir, same-source Git subdir, and --exclude on parent redirect never emit scope-widening writes', () => {
    const { root, home } = initFreshHome();
    const gbrainContentParent = join(home, '.gbrain', 'content');

    // Dry-run against parent enclosing owned default content directory emits read-only sources list, never import
    const dryOwned = runCli(home, ['sync', '--repo', gbrainContentParent, '--dry-run', '--json']);
    expect(dryOwned.status).toBe(1);
    const dryOwnedEnv = parseJsonEnvelope(dryOwned.stdout);
    expect(dryOwnedEnv.code).toBe('sync_not_applicable');
    expect(dryOwnedEnv.reason).toBe('content_directory');
    expect(dryOwnedEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);

    // Same-source Git subdirectory preserves --dry-run and --no-embed on redirect Fix
    const parentGit = join(root, 'sub-parent');
    mkdirSync(parentGit, { recursive: true });
    const childGit = makeGitRepo(parentGit, 'sub-repo', 'Alice Example', 'alice-example');
    expect(runCli(home, ['sources', 'add', 'sub-repo', '--path', childGit]).status).toBe(0);
    const subdirDry = runCli(home, ['sync', '--repo', join(childGit, 'people'), '--dry-run', '--no-embed', '--json']);
    expect(subdirDry.status).toBe(1);
    const subdirEnv = parseJsonEnvelope(subdirDry.stdout);
    expect(subdirEnv.code).toBe('source_changed');
    expect(subdirEnv.fix?.argv).toEqual(['gbrain', 'sync', '--no-pull', '--dry-run', '--no-embed', '--source', 'sub-repo', '--brain', 'host']);
    expect(runFixArgv(home, subdirEnv.fix.argv).status).toBe(0);

    // --exclude on parent enclosing registered source emits read-only sources list instead of dropping --exclude
    const exclParent = runCli(home, ['sync', '--repo', parentGit, '--exclude', 'private/**', '--json']);
    expect(exclParent.status).toBe(1);
    const exclEnv = parseJsonEnvelope(exclParent.stdout);
    expect(exclEnv.code).toBe('source_changed');
    expect(exclEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);
  }, 180_000);

  test('Option A edge cases: plain-dir subdir dry-run, --exclude on plain dir, --no-extract/--no-schema-pack redirects, .gbrain-source dotfile, 0-commit git on multi-source brain, and relative-anchor precedence', async () => {
    const { root, home } = initFreshHome();

    // (2) --exclude on unregistered plain dir emits read-only sources list instead of dropping --exclude in import
    const exclPlain = makePlainDir(root, 'excl-plain', 'Alice Example', 'alice-example');
    const exclPlainRes = runCli(home, ['sync', '--repo', exclPlain, '--exclude', 'private/**', '--json']);
    expect(exclPlainRes.status).toBe(1);
    const exclPlainEnv = parseJsonEnvelope(exclPlainRes.stdout);
    expect(exclPlainEnv.code).toBe('sync_not_applicable');
    expect(exclPlainEnv.reason).toBe('unregistered_repo');
    expect(exclPlainEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);

    // (3) Same-source subdirectory on a registered PLAIN source redirects preserving --dry-run, --no-embed, --no-extract, --no-schema-pack
    const plainSrc = makePlainDir(root, 'reg-plain', 'Bob Example', 'bob-example');
    expect(runCli(home, ['sources', 'add', 'reg-plain', '--path', plainSrc]).status).toBe(0);
    const plainSubRes = runCli(home, ['sync', '--repo', join(plainSrc, 'people'), '--dry-run', '--no-extract', '--no-schema-pack', '--json']);
    expect(plainSubRes.status).toBe(1);
    const plainSubEnv = parseJsonEnvelope(plainSubRes.stdout);
    expect(plainSubEnv.code).toBe('source_changed');
    expect(plainSubEnv.fix?.argv).toEqual(['gbrain', 'sync', '--dry-run', '--no-embed', '--no-extract', '--no-schema-pack', '--source', 'reg-plain', '--brain', 'host']);
    expect(runFixArgv(home, plainSubEnv.fix.argv).status).toBe(0);

    // (5) Unrelated directory containing a .gbrain-source dotfile pointing at reg-plain is NOT misclassified as a subdirectory of reg-plain
    const dotfileDir = makePlainDir(root, 'dotfile-other', 'Carol Example', 'carol-example');
    writeFileSync(join(dotfileDir, '.gbrain-source'), 'reg-plain\n');
    const dotRes = runCli(home, ['sync', '--repo', dotfileDir, '--json']);
    expect(dotRes.status).toBe(1);
    const dotEnv = parseJsonEnvelope(dotRes.stdout);
    expect(dotEnv.code).toBe('sync_not_applicable');
    expect(dotEnv.reason).toBe('unregistered_repo');
    expect(dotEnv.message).not.toContain('subdirectory');

    // (7) 0-commit git repo on a brain with a non-default source never emits `sources add --force`
    const unbornMulti = makePlainDir(root, 'unborn-multi', 'Dana Example', 'dana-example');
    execFileSync('git', ['init', '-q'], { cwd: unbornMulti });
    const unbornRes = runCli(home, ['sync', '--repo', unbornMulti, '--json']);
    expect(unbornRes.status).toBe(1);
    const unbornEnv = parseJsonEnvelope(unbornRes.stdout);
    expect(unbornEnv.code).toBe('sync_not_applicable');
    expect(unbornEnv.reason).toBe('unregistered_repo');
    expect(unbornEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);
    expect(unbornEnv.suggestion).toContain('initial commit');

    // (4) Relative stored anchor (local_path = '.') with --repo ./ still hits sync_anchor_relative before managed repo classification
    await withEnv({ HOME: home, GBRAIN_HOME: home }, async () => {
      const cfg = loadConfig()!;
      const engine = await createEngine(cfg);
      await engine.connect(cfg);
      try {
        await engine.executeRaw("BEGIN");
        await engine.executeRaw("SET LOCAL gbrain.topology_change = 'on'");
        await engine.executeRaw('UPDATE sources SET local_path = $1 WHERE id = $2', ['.', 'default']);
        await engine.executeRaw("COMMIT");
      } finally {
        await engine.disconnect();
      }
    });
    const relRes = runCli(home, ['sync', '--source', 'default', '--repo', './', '--json'], root);
    expect(relRes.status).toBe(3);
    const relEnv = parseJsonEnvelope(relRes.stdout);
    expect(relEnv.code).toBe('sync_anchor_relative');
  }, 240_000);

  test('archived source path (direct, subdir, --src-subpath, enclosing parent, or .gbrain-source marker) refuses source_changed with read-only Fix instead of importing into default', () => {
    const { root, home } = initFreshHome();
    const archParent = join(root, 'archived-wrap');
    mkdirSync(archParent, { recursive: true });
    const archDir = makePlainDir(archParent, 'old-notes', 'Alice Example', 'alice-example');

    expect(runCli(home, ['sources', 'add', 'old-notes', '--path', archDir]).status).toBe(0);
    expect(runCli(home, ['sources', 'archive', 'old-notes']).status).toBe(0);

    // 0. Bare direct archived path refuses unknown_source at resolver (never offers import)
    const bareDirect = runCli(home, ['sync', '--repo', archDir, '--json']);
    expect(bareDirect.status).toBe(1);
    expect(bareDirect.stdout).not.toContain('gbrain import');

    // 1. Direct archived source path with explicit --source default
    const direct = runCli(home, ['sync', '--source', 'default', '--repo', archDir, '--json']);
    expect(direct.status).toBe(1);
    const directEnv = parseJsonEnvelope(direct.stdout);
    expect(directEnv.code).toBe('source_changed');
    expect(directEnv.message).toContain('old-notes');
    expect(directEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);

    // 2. Subdirectory of archived source with explicit --source default
    const subdir = runCli(home, ['sync', '--source', 'default', '--repo', join(archDir, 'people'), '--json']);
    expect(subdir.status).toBe(1);
    const subdirEnv = parseJsonEnvelope(subdir.stdout);
    expect(subdirEnv.code).toBe('source_changed');
    expect(subdirEnv.message).toContain('old-notes');
    expect(subdirEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);

    // 3. --repo <parent> --src-subpath <archived-name> (exact Astra repro)
    const viaSubpath = runCli(home, ['sync', '--repo', archParent, '--src-subpath', 'old-notes', '--json']);
    expect(viaSubpath.status).toBe(1);
    const viaSubpathEnv = parseJsonEnvelope(viaSubpath.stdout);
    expect(viaSubpathEnv.code).toBe('source_changed');
    expect(viaSubpathEnv.message).toContain('old-notes');
    expect(viaSubpathEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);

    // 4. Enclosing parent of archived source
    const parent = runCli(home, ['sync', '--repo', archParent, '--json']);
    expect(parent.status).toBe(1);
    const parentEnv = parseJsonEnvelope(parent.stdout);
    expect(parentEnv.code).toBe('source_changed');
    expect(parentEnv.message).toContain('old-notes');
    expect(parentEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);

    // 5. Unrelated dir with .gbrain-source marker naming archived source (explicit --source default)
    const dotArchived = makePlainDir(root, 'dot-archived', 'Bob Example', 'bob-example');
    writeFileSync(join(dotArchived, '.gbrain-source'), 'old-notes\n');
    const dotRes = runCli(home, ['sync', '--source', 'default', '--repo', dotArchived, '--json']);
    expect(dotRes.status).toBe(1);
    const dotEnv = parseJsonEnvelope(dotRes.stdout);
    expect(dotEnv.code).toBe('source_changed');
    expect(dotEnv.message).toContain('old-notes');
    expect(dotEnv.fix?.argv).toEqual(['gbrain', 'sources', 'list', '--json', '--brain', 'host']);
  }, 180_000);

  test('explicit unowned/detached managed source with --repo preserves owner_unavailable ahead of path-ownership redirect', async () => {
    const { root, home } = initFreshHome();
    const ownedGit = makeGitRepo(root, 'owned-repo', 'Alice Example', 'alice-example');
    const otherDir = makePlainDir(root, 'other-dir', 'Bob Example', 'bob-example');
    expect(runCli(home, ['sources', 'add', 'owned-repo', '--path', ownedGit]).status).toBe(0);
    // DB-only source has local_path = null and no active worktree binding on this host.
    expect(runCli(home, ['sources', 'add', 'unowned-src']).status).toBe(0);

    // CLI: --source unowned-src --repo <owned-repo> must refuse owner_unavailable, not source_changed
    const cliRes = runCli(home, ['sync', '--source', 'unowned-src', '--repo', ownedGit, '--json']);
    expect(cliRes.status).toBe(1);
    const cliEnv = parseJsonEnvelope(cliRes.stdout);
    expect(cliEnv.code).toBe('owner_unavailable');
    expect(cliEnv.fix?.argv).toEqual(['gbrain', 'sources', 'writer', 'status', '--source', 'unowned-src', '--json', '--brain', 'host']);

    // Library performSync: both another source's path and an unregistered path must refuse owner_unavailable
    await withEnv({ HOME: home, GBRAIN_HOME: home }, async () => {
      const cfg = loadConfig()!;
      const engine = await createEngine(cfg);
      await engine.connect(cfg);
      try {
        await expect(performSync(engine, { sourceId: 'unowned-src', repoPath: ownedGit, noPull: true }))
          .rejects.toMatchObject({ code: 'owner_unavailable' });
        await expect(performSync(engine, { sourceId: 'unowned-src', repoPath: otherDir, noPull: true }))
          .rejects.toMatchObject({ code: 'owner_unavailable' });
      } finally {
        await engine.disconnect();
      }
    });
  }, 180_000);

  test('CLI help accurately documents sync --source and sync --repo', () => {
    const home = makeTempDir('gbrain-gst4897-help-');
    const topHelp = runCli(home, ['--help']);
    expect(topHelp.status).toBe(0);
    expect(topHelp.stdout).toContain('sync [--source <id>] [flags]');
    expect(topHelp.stdout).not.toContain('sync [--repo <path>] [flags]');

    const syncHelp = runCli(home, ['sync', '--help']);
    expect(syncHelp.status).toBe(0);
    expect(syncHelp.stdout).not.toContain("saved by 'gbrain init'");
    expect(syncHelp.stdout).toContain("gbrain sources add <id>");
  }, 60_000);
});
