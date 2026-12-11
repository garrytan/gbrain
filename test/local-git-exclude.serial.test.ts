/**
 * GST-6367 Bug 2 regression tests:
 * Local .gbrain ignore entries (such as .gbrain-source from `gbrain sources attach`)
 * must be recorded in the repository's local exclude file resolved via
 * `git rev-parse --git-path info/exclude` (supporting main checkouts, subdirectories,
 * and linked git worktrees) rather than modifying tracked `.gitignore`, while
 * preserving backward compatibility for repos whose `.gitignore` already ignores them.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runSources } from '../src/commands/sources.ts';
import { ensureLocalGitExclude } from '../src/cli/local-git-exclude.ts';

function git(cwd: string, args: string[]): string {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

function makeGitRepo(gitignoreContent = 'node_modules/\n'): string {
  const root = mkdtempSync(join(tmpdir(), 'gb-local-exclude-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  writeFileSync(join(repo, '.gitignore'), gitignoreContent, 'utf8');
  writeFileSync(join(repo, 'README.md'), '# example\n', 'utf8');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-qm', 'init']);
  return root;
}

const dummyEngine = new Proxy({}, { get() { throw new Error('engine should not be touched by attach'); } });

describe('GST-6367 Bug 2: local .gbrain ignores use git info/exclude, never tracked .gitignore', () => {
  test('gbrain sources attach excludes .gbrain-source in .git/info/exclude and leaves tracked .gitignore and git status clean', async () => {
    const prevCwd = process.cwd();
    const base = makeGitRepo('node_modules/\n');
    const repo = join(base, 'repo');
    try {
      process.chdir(repo);
      await runSources(dummyEngine as never, ['attach', 'repo-a']);
      expect(readFileSync(join(repo, '.gbrain-source'), 'utf8')).toBe('repo-a\n');
      // Tracked .gitignore MUST remain byte-for-byte untouched
      expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('node_modules/\n');
      // git status & git diff MUST be completely clean
      expect(git(repo, ['status', '--porcelain'])).toBe('');
      expect(git(repo, ['diff'])).toBe('');
      // info/exclude holds the local ignore entry
      const excludePath = resolve(repo, git(repo, ['rev-parse', '--git-path', 'info/exclude']));
      const excludeContent = readFileSync(excludePath, 'utf8');
      expect(excludeContent).toContain('.gbrain-source');

      // Idempotent on second attach
      await runSources(dummyEngine as never, ['attach', 'repo-b']);
      expect(readFileSync(join(repo, '.gbrain-source'), 'utf8')).toBe('repo-b\n');
      const after = readFileSync(excludePath, 'utf8');
      const occurrences = after.split('\n').filter(l => l.trim() === '/.gbrain-source' || l.trim() === '.gbrain-source').length;
      expect(occurrences).toBe(1);
    } finally {
      process.chdir(prevCwd);
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('gbrain sources attach inside a linked git worktree writes to shared git info/exclude via rev-parse --git-path', async () => {
    const prevCwd = process.cwd();
    const base = makeGitRepo('dist/\n');
    const repo = join(base, 'repo');
    const worktree = join(base, 'linked-wt');
    try {
      git(repo, ['worktree', 'add', '-q', '-b', 'wt-branch', worktree]);
      process.chdir(worktree);
      await runSources(dummyEngine as never, ['attach', 'wt-source']);

      expect(readFileSync(join(worktree, '.gbrain-source'), 'utf8')).toBe('wt-source\n');
      // Neither main nor linked worktree .gitignore is modified
      expect(readFileSync(join(worktree, '.gitignore'), 'utf8')).toBe('dist/\n');
      expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('dist/\n');
      // Linked worktree git status is 100% clean
      expect(git(worktree, ['status', '--porcelain'])).toBe('');
      expect(git(worktree, ['diff'])).toBe('');
      // Shared info/exclude resolved via git rev-parse --git-path info/exclude holds the entry
      const excludePath = resolve(worktree, git(worktree, ['rev-parse', '--git-path', 'info/exclude']));
      expect(existsSync(excludePath)).toBe(true);
      expect(readFileSync(excludePath, 'utf8')).toContain('.gbrain-source');
    } finally {
      process.chdir(prevCwd);
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('gbrain sources attach in a repo subdirectory records the repo-relative path in info/exclude', async () => {
    const prevCwd = process.cwd();
    const base = makeGitRepo('node_modules/\n');
    const repo = join(base, 'repo');
    const subdir = join(repo, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    try {
      process.chdir(subdir);
      await runSources(dummyEngine as never, ['attach', 'pkg-app']);

      expect(readFileSync(join(subdir, '.gbrain-source'), 'utf8')).toBe('pkg-app\n');
      expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('node_modules/\n');
      expect(git(repo, ['status', '--porcelain'])).toBe('');
      const excludePath = resolve(subdir, git(subdir, ['rev-parse', '--git-path', 'info/exclude']));
      expect(readFileSync(excludePath, 'utf8')).toContain('/packages/app/.gbrain-source');
    } finally {
      process.chdir(prevCwd);
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('backward compatibility: repos that already ignore .gbrain-source in .gitignore keep both .gitignore and info/exclude untouched', async () => {
    const prevCwd = process.cwd();
    const base = makeGitRepo('node_modules/\n.gbrain-source\n');
    const repo = join(base, 'repo');
    try {
      const excludePath = resolve(repo, git(repo, ['rev-parse', '--git-path', 'info/exclude']));
      const excludeBefore = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
      process.chdir(repo);
      await runSources(dummyEngine as never, ['attach', 'compat-src']);

      expect(readFileSync(join(repo, '.gbrain-source'), 'utf8')).toBe('compat-src\n');
      expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('node_modules/\n.gbrain-source\n');
      expect(git(repo, ['status', '--porcelain'])).toBe('');
      const excludeAfter = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
      expect(excludeAfter).toBe(excludeBefore);
    } finally {
      process.chdir(prevCwd);
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('outside a git repo, gbrain sources attach writes .gbrain-source cleanly without creating .git or .gitignore', async () => {
    const prevCwd = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), 'gb-no-git-'));
    try {
      process.chdir(dir);
      await runSources(dummyEngine as never, ['attach', 'plain-src']);
      expect(readFileSync(join(dir, '.gbrain-source'), 'utf8')).toBe('plain-src\n');
      expect(existsSync(join(dir, '.gitignore'))).toBe(false);
      expect(existsSync(join(dir, '.git'))).toBe(false);
    } finally {
      process.chdir(prevCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ensureLocalGitExclude handles .gbrain/ directories, missing trailing newline, and linked worktrees', () => {
    const base = makeGitRepo('node_modules/\n');
    const repo = join(base, 'repo');
    const worktree = join(base, 'wt-dir');
    try {
      git(repo, ['worktree', 'add', '-q', '-b', 'wt-dir-branch', worktree]);
      const excludePath = resolve(worktree, git(worktree, ['rev-parse', '--git-path', 'info/exclude']));
      // Strip trailing newline to verify clean newline separation
      writeFileSync(excludePath, '# custom rule without newline', 'utf8');
      const gbrainDir = join(worktree, '.gbrain');
      mkdirSync(gbrainDir, { recursive: true });
      writeFileSync(join(gbrainDir, 'config.json'), '{}\n', 'utf8');

      const res = ensureLocalGitExclude(worktree, [gbrainDir]);
      expect(res.excluded).toEqual(['/.gbrain/']);
      expect(readFileSync(join(worktree, '.gitignore'), 'utf8')).toBe('node_modules/\n');
      expect(git(worktree, ['status', '--porcelain'])).toBe('');
      expect(readFileSync(excludePath, 'utf8')).toBe('# custom rule without newline\n/.gbrain/\n');

      // Re-run is a clean no-op
      const res2 = ensureLocalGitExclude(worktree, [gbrainDir]);
      expect(res2.excluded).toEqual([]);
      expect(res2.skippedAlreadyIgnored).toEqual(['/.gbrain/']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('ensureLocalGitExclude escapes bracketed subdirs, respects negated rules, and fails soft on outside/missing paths', () => {
    const base = makeGitRepo();
    const repo = join(base, 'repo');
    const bracketDir = join(repo, 'app', '[id]');
    mkdirSync(bracketDir, { recursive: true });
    const excludePath = join(repo, '.git', 'info', 'exclude');
    try {
      writeFileSync(join(bracketDir, '.gbrain-source'), 'bracket-src\n');
      const bracketRes = ensureLocalGitExclude(bracketDir, ['.gbrain-source']);
      expect(bracketRes.excluded).toEqual(['/app/\\[id\\]/.gbrain-source']);
      expect(git(repo, ['status', '--porcelain'])).toBe('');

      writeFileSync(excludePath, '/app/\\[id\\]/.gbrain-source\n/.gbrain-source\n!/.gbrain-source\n');
      writeFileSync(join(repo, '.gbrain-source'), 're-excluded\n');
      const negatedRes = ensureLocalGitExclude(repo, ['.gbrain-source']);
      expect(negatedRes.excluded).toEqual(['/.gbrain-source']);
      expect(git(repo, ['status', '--porcelain'])).toBe('');

      // Idempotency when target is already staged in the index or negated in .gitignore
      git(repo, ['add', '-f', '.gbrain-source']);
      const indexedRes = ensureLocalGitExclude(repo, ['.gbrain-source']);
      expect(indexedRes.excluded).toEqual([]);
      expect(indexedRes.skippedAlreadyIgnored).toEqual(['/.gbrain-source']);
      const linesAfterIndexed = readFileSync(excludePath, 'utf8').split('\n').filter((l) => l.trim() === '/.gbrain-source');
      expect(linesAfterIndexed.length).toBe(2); // original + post-negation; indexed re-run appended nothing

      const outside = ensureLocalGitExclude(repo, [join(base, 'outside.txt'), 'bad\npath']);
      expect(outside.excluded).toEqual([]);
      const missing = ensureLocalGitExclude(join(base, 'does-not-exist'), ['.gbrain-source']);
      expect(missing).toEqual({ excludeFile: null, excluded: [], skippedAlreadyIgnored: [] });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('ensureLocalGitExclude resolves symlinked dir canonically, rejects symlinked info/exclude escape, and treats ls-files pathspecs literally', () => {
    const outerBase = makeGitRepo();
    const realBase = makeGitRepo();
    const outerRepo = join(outerBase, 'repo');
    const realRepo = join(realBase, 'repo');
    try {
      const sub = join(realRepo, 'sub1');
      mkdirSync(sub, { recursive: true });
      const linkInOuter = join(outerRepo, 'sub_link');
      symlinkSync(sub, linkInOuter);
      writeFileSync(join(sub, '.gbrain-source'), 'sub-src\n');

      const outerExcludeBefore = readFileSync(join(outerRepo, '.git', 'info', 'exclude'), 'utf8');
      const res = ensureLocalGitExclude(linkInOuter, [join(linkInOuter, '.gbrain-source')]);
      expect(res.excluded).toEqual(['/sub1/.gbrain-source']);
      // Must NOT leak into outerRepo's .git/info/exclude; must update realRepo's exclude and clean realRepo status.
      expect(readFileSync(join(outerRepo, '.git', 'info', 'exclude'), 'utf8')).toBe(outerExcludeBefore);
      expect(git(realRepo, ['status', '--porcelain'])).toBe('');

      // Reject a symlinked info/exclude pointing outside the repository's git dir,
      // a dangling symlink pointing to a non-existent outside path, and an intra-.git symlink to ../config.
      const escapedTarget = join(outerBase, 'escaped-exclude.txt');
      writeFileSync(escapedTarget, '# outside\n');
      const realExclude = join(realRepo, '.git', 'info', 'exclude');
      rmSync(realExclude, { force: true });
      symlinkSync(escapedTarget, realExclude);
      writeFileSync(join(realRepo, '.gbrain-source'), 'escape-test\n');
      const blocked = ensureLocalGitExclude(realRepo, ['.gbrain-source']);
      expect(blocked.excluded).toEqual([]);
      expect(readFileSync(escapedTarget, 'utf8')).toBe('# outside\n');

      const danglingTarget = join(outerBase, 'dangling-never-create.txt');
      rmSync(realExclude, { force: true });
      symlinkSync(danglingTarget, realExclude);
      expect(ensureLocalGitExclude(realRepo, ['.gbrain-source']).excluded).toEqual([]);
      expect(existsSync(danglingTarget)).toBe(false);

      const configBefore = readFileSync(join(realRepo, '.git', 'config'), 'utf8');
      rmSync(realExclude, { force: true });
      symlinkSync('../config', realExclude);
      expect(ensureLocalGitExclude(realRepo, ['.gbrain-source']).excluded).toEqual([]);
      expect(readFileSync(join(realRepo, '.git', 'config'), 'utf8')).toBe(configBefore);

      // Literal pathspecs in ls-files: tracked app/i/.gbrain-source must NOT block excluding app/[id]/.gbrain-source.
      const trackedSibling = join(outerRepo, 'app', 'i');
      const bracketDir = join(outerRepo, 'app', '[id]');
      mkdirSync(trackedSibling, { recursive: true });
      mkdirSync(bracketDir, { recursive: true });
      writeFileSync(join(trackedSibling, '.gbrain-source'), 'tracked-i\n');
      git(outerRepo, ['add', 'app/i/.gbrain-source']);
      git(outerRepo, ['commit', '-q', '-m', 'track sibling']);
      writeFileSync(join(bracketDir, '.gbrain-source'), 'untracked-bracket\n');
      const litRes = ensureLocalGitExclude(bracketDir, ['.gbrain-source']);
      expect(litRes.excluded).toEqual(['/app/\\[id\\]/.gbrain-source']);
      expect(git(outerRepo, ['status', '--porcelain', '--', 'app'])).toBe('');
    } finally {
      rmSync(outerBase, { recursive: true, force: true });
      rmSync(realBase, { recursive: true, force: true });
    }
  });
});
