/**
 * Wave 12 W4.3: Git run in a checkout gbrain does not trust must never execute
 * the checkout's own `filter.<driver>.clean|process` config. `git status` runs
 * a clean filter whenever it re-hashes a stat-dirty file, so the reconcile
 * preview's "is the canonical file changed in Git" check uses filter-free
 * plumbing (`hardenedPathDirty`), and `hardenedGitSync` refuses everything but
 * allow-listed plumbing.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertHardenedGitArgs, hardenedGitSync, hardenedPathDirty } from '../src/core/hardened-git.ts';
import { canonicalFileGitDirty } from '../src/core/persistence/reconcile.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function git(root: string, ...args: string[]): string {
  const run = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}

/** A committed checkout holding `note.md` (and whatever `extra` writes before the commit). */
function repo(extra?: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-hardened-git-'));
  dirs.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'writer@example.invalid');
  git(root, 'config', 'user.name', 'Writer Example');
  writeFileSync(join(root, 'note.md'), 'hello\n');
  extra?.(root);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  return root;
}

/** Make the file stat-dirty without changing its bytes, which is what makes `git status` re-hash it. */
function touch(path: string): void {
  const later = new Date(Date.now() + 5_000);
  utimesSync(path, later, later);
}

describe('W4.3: repository filters never run', () => {
  for (const kind of ['clean', 'process'] as const) {
    test(`a ${kind} filter in the checkout's .git/config is not executed by the reconcile dirty check`, () => {
      const root = repo(r => writeFileSync(join(r, '.gitattributes'), 'note.md filter=evil\n'));
      const marker = join(root, '..', `${root.split('/').pop()}-${kind}-ran`);
      git(root, 'config', `filter.evil.${kind}`, `touch ${marker}; cat`);
      touch(join(root, 'note.md'));
      const verdict = canonicalFileGitDirty(root, join(root, 'note.md'));
      expect(existsSync(marker)).toBe(false);
      expect(verdict).toBe(false);
      rmSync(marker, { force: true });
    });
  }

  test('porcelain and converting options are refused before git runs', () => {
    const root = repo();
    for (const args of [['status', '--porcelain'], ['diff'], ['show', 'HEAD'], ['add', '-A'], ['checkout', '--', '.'],
      ['hash-object', '--', 'note.md'], ['cat-file', '--filters', 'HEAD:note.md'], ['cat-file', '--textconv', 'HEAD:note.md'],
      ['diff-index', 'HEAD'], ['diff-index', '--cached', '-p', 'HEAD'],
      ['config', '--get', 'core.symlinks'], ['config', '--bool', '--get', 'core.symlinks'],
      ['config', '--no-includes', '--bool', '--get', '--includes', 'core.symlinks']]) {
      expect(() => hardenedGitSync(root, args, { timeoutMs: 5_000, maxBytes: 1024 })).toThrow(/hardened git refuses/);
    }
    expect(() => assertHardenedGitArgs(['hash-object', '--no-filters', '--', 'note.md'])).not.toThrow();
    expect(() => assertHardenedGitArgs(['diff-index', '--cached', '--quiet', 'HEAD'])).not.toThrow();
    expect(() => assertHardenedGitArgs(['ls-tree', '-r', '-z', 'HEAD'])).not.toThrow();
    expect(() => assertHardenedGitArgs(['config', '--no-includes', '--bool', '--get', 'core.symlinks'])).not.toThrow();
  });
});

describe('W4.3: hardenedPathDirty matches git status without running it', () => {
  test('unchanged, touched-only and modified files', () => {
    const root = repo();
    expect(hardenedPathDirty(root, 'note.md')).toBe(false);
    touch(join(root, 'note.md'));
    expect(hardenedPathDirty(root, 'note.md')).toBe(false);
    writeFileSync(join(root, 'note.md'), 'changed\n');
    expect(hardenedPathDirty(root, 'note.md')).toBe(true);
  });

  test('a staged change whose file equals the index but not HEAD is dirty', () => {
    const root = repo();
    writeFileSync(join(root, 'note.md'), 'staged\n');
    git(root, 'add', 'note.md');
    expect(hardenedPathDirty(root, 'note.md')).toBe(true);
  });

  test('a staged add, a staged delete kept on disk, an untracked file and an ignored file', () => {
    const root = repo(r => writeFileSync(join(r, '.gitignore'), 'ignored.md\n'));
    writeFileSync(join(root, 'added.md'), 'new\n');
    git(root, 'add', 'added.md');
    expect(hardenedPathDirty(root, 'added.md')).toBe(true);
    git(root, 'rm', '-q', '--cached', 'note.md');
    expect(hardenedPathDirty(root, 'note.md')).toBe(true);
    writeFileSync(join(root, 'loose.md'), 'loose\n');
    expect(hardenedPathDirty(root, 'loose.md')).toBe(true);
    writeFileSync(join(root, 'ignored.md'), 'ignored\n');
    expect(hardenedPathDirty(root, 'ignored.md')).toBe(false);
  });

  test('an unborn HEAD makes an indexed file dirty (it is a staged add)', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-hardened-git-unborn-'));
    dirs.push(root);
    git(root, 'init', '-q');
    writeFileSync(join(root, 'note.md'), 'hello\n');
    git(root, 'add', 'note.md');
    expect(hardenedPathDirty(root, 'note.md')).toBe(true);
  });

  test('an executable-bit-only change is unknown (core.filemode is repository config)', () => {
    const root = repo();
    chmodSync(join(root, 'note.md'), 0o755);
    expect(hardenedPathDirty(root, 'note.md')).toBeNull();
  });

  test('CRLF working-tree bytes under core.autocrlf, and a conversion attribute, are unknown rather than dirty', () => {
    const root = repo();
    git(root, 'config', 'core.autocrlf', 'true');
    writeFileSync(join(root, 'note.md'), 'hello\r\n');
    expect(hardenedPathDirty(root, 'note.md')).toBeNull();
    const lfs = repo(r => writeFileSync(join(r, '.gitattributes'), 'note.md filter=lfs diff=lfs merge=lfs -text\n'));
    writeFileSync(join(lfs, 'note.md'), 'real bytes behind a pointer\n');
    expect(hardenedPathDirty(lfs, 'note.md')).toBeNull();
  });

  test('a directory that is not a Git checkout is unknown', () => {
    const plain = mkdtempSync(join(tmpdir(), 'gbrain-hardened-git-plain-'));
    dirs.push(plain);
    mkdirSync(join(plain, 'sub'));
    writeFileSync(join(plain, 'sub', 'note.md'), 'x\n');
    expect(hardenedPathDirty(join(plain, 'sub'), 'note.md')).toBeNull();
  });
});

describe('wave 13: exact options and literal pathspecs', () => {
  test('options outside the allow-list refuse; every current call shape passes', () => {
    for (const args of [['cat-file', '--textc', 'HEAD:note.md'], ['cat-file', '--filt', 'HEAD:note.md'], ['cat-file', '-p', 'HEAD:note.md'],
      ['ls-files', '--with-tree=HEAD'], ['rev-parse', '--git-path', 'hooks'], ['ls-tree', '--format=%(objectname)', 'HEAD'],
      ['hash-object', '--no-filters', '--path=x', '--', 'note.md'], ['diff-index', '--cached', '--ext', 'HEAD']]) {
      expect(() => assertHardenedGitArgs(args)).toThrow(/hardened git refuses/);
    }
    for (const args of [['rev-parse', '--show-toplevel'], ['rev-parse', '--absolute-git-dir'], ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
      ['rev-parse', '--show-object-format'], ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], ['ls-tree', '-r', '-l', '-z', '--full-tree', 'abc'],
      ['ls-tree', '-r', '-l', '-z', '--full-tree', 'abc', '--', ':(literal)a.md'], ['cat-file', 'blob', 'abc'], ['ls-files', '--stage', '-z'],
      ['ls-files', '--others', '--exclude-standard', '-z'], ['ls-files', '-z', '--cached', '--stage'], ['ls-files', '-z', '--others', '--exclude-standard'],
      ['ls-files', '-s', '--eol', '-z', '--', ':(literal)a.md'], ['ls-files', '-z', '--others', '--exclude-standard', '--', ':(literal)a.md'],
      ['diff-index', '--cached', '--quiet', 'HEAD', '--', ':(literal)a.md'], ['hash-object', '--no-filters', '--', '-odd.md'],
      ['check-attr', '-z', 'filter', 'text', 'eol', 'working-tree-encoding', '--', 'a.md']]) {
      expect(() => assertHardenedGitArgs(args)).not.toThrow();
    }
  });

  test('a refused option never reaches git, so repository config cannot run', () => {
    const root = repo(r => writeFileSync(join(r, '.gitattributes'), 'note.md diff=evil\n'));
    const marker = join(root, '..', `${root.split('/').pop()}-textconv-ran`);
    git(root, 'config', 'diff.evil.textconv', `sh -c 'touch ${marker}; cat "$1"' -`);
    expect(() => hardenedGitSync(root, ['cat-file', '--textc', 'HEAD:note.md'], { timeoutMs: 5_000, maxBytes: 1024 })).toThrow(/hardened git refuses/);
    expect(existsSync(marker)).toBe(false);
  });

  test('G2: glob characters in a path are literal', () => {
    const root = repo(r => writeFileSync(join(r, '[ab].md'), 'bracket\n'));
    writeFileSync(join(root, 'a.md'), 'staged\n');
    git(root, 'add', 'a.md');
    expect(hardenedPathDirty(root, '[ab].md')).toBe(false);
    const star = repo(r => writeFileSync(join(r, '*.md'), 'star\n'));
    writeFileSync(join(star, 'other.md'), 'untracked\n');
    expect(hardenedPathDirty(star, '*.md')).toBe(false);
    expect(hardenedPathDirty(root, 'a.md')).toBe(true);
  });
});
