import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

// The count guard for hand-copied JavaScript/Postgres text rules in the Rust store
// (rust/scripts/check-text-rule-counts.mjs). Every case builds a throwaway git checkout, so the guard
// runs the same `git grep` it runs in CI. A case is red on purpose when the guard misses what it names.

const REPO_ROOT = resolve(import.meta.dir, '..');
const SCRIPT = join(REPO_ROOT, 'rust', 'scripts', 'check-text-rule-counts.mjs');
const SRC = 'rust/crates/gbrain-store/src';
const TABLE = 'rust/scripts/text-rule-counts.tsv';
const tempDirs: string[] = [];

setDefaultTimeout(30_000);

// A git that ignores the machine's own configuration, so a global ignore file or sparse setting cannot change a case.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};
delete (GIT_ENV as Record<string, string | undefined>).GIT_DIR;
delete (GIT_ENV as Record<string, string | undefined>).GIT_WORK_TREE;
delete (GIT_ENV as Record<string, string | undefined>).GIT_INDEX_FILE;

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function write(root: string, rel: string, text: string) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** A git checkout holding `files` and, when `table` is given, the count table; every file is staged (tracked). */
function repo(files: Record<string, string>, table: string | null): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-text-rule-counts-'));
  tempDirs.push(root);
  git(root, 'init', '-q');
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  if (table !== null) write(root, TABLE, `path\trule\tcount\tnote\n${table}`);
  git(root, 'add', '-A');
  return root;
}

function run(root: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...GIT_ENV, GBRAIN_GUARD_ROOT: root },
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const row = (file: string, rule: string, count: number, note = '') => `${SRC}/${file}\t${rule}\t${count}\t${note}\n`;

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('text-rule count guard: what counts', () => {
  it('passes when every row equals the real count, counting each use and each of the three rules', () => {
    const root = repo(
      {
        [`${SRC}/a.rs`]: 'fn f(s: &str) { let _ = (s.trim(), s.trim()); }\nfn g(s: &str) -> String { s.to_lowercase() }\n',
        [`${SRC}/nested/deep/b.rs`]: 'fn h(c: char) -> bool { c.is_whitespace() && char::is_whitespace(c) }\n',
      },
      row('a.rs', 'str-trim', 2) + row('a.rs', 'to-lowercase', 1) + row('nested/deep/b.rs', 'is-whitespace', 2),
    );
    const r = run(root);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
  });

  it('does not count trim variants, other crates, tests directories, non-Rust files or untracked files', () => {
    const root = repo(
      {
        [`${SRC}/a.rs`]: 's.trim_start(); s.trim_end(); s.trim_matches(\'x\'); s.trim(\'x\'); s.to_lowercase_ascii(); s.is_ascii_whitespace();\n',
        [`${SRC}/notes.txt`]: 's.trim() s.to_lowercase() is_whitespace\n',
        'rust/crates/gbrain-store/tests/t.rs': 's.trim()\n',
        'rust/crates/other/src/o.rs': 's.trim()\n',
      },
      '',
    );
    write(root, `${SRC}/untracked.rs`, 's.trim()\n');
    expect(run(root).code).toBe(0);
  });

  it('counts a call in a comment or string the same as code, so a mention needs a row too', () => {
    const root = repo({ [`${SRC}/a.rs`]: '// avoid .trim() here\nconst S: &str = ".to_lowercase()";\n' }, '');
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${SRC}/a.rs`);
  });

  it('keeps paths that differ only by a backslash apart', () => {
    const root = repo(
      { [`${SRC}/a/b.rs`]: 's.trim(); s.trim();\n', [`${SRC}/a\\b.rs`]: 's.trim();\n' },
      row('a/b.rs', 'str-trim', 2) + row('a\\b.rs', 'str-trim', 1),
    );
    expect(run(root).code).toBe(0);
    const wrong = repo(
      { [`${SRC}/a/b.rs`]: 's.trim(); s.trim();\n', [`${SRC}/a\\b.rs`]: 's.trim();\n' },
      row('a/b.rs', 'str-trim', 1) + row('a\\b.rs', 'str-trim', 1),
    );
    const r = run(wrong);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('rose');
  });

  it('reads paths with non-ASCII names verbatim', () => {
    const root = repo({ [`${SRC}/é.rs`]: 's.trim();\n' }, row('é.rs', 'str-trim', 1));
    expect(run(root).code).toBe(0);
  });
});

describe('text-rule count guard: it fails when the table and the tree disagree', () => {
  it('fails when a count rises above its row', () => {
    const root = repo({ [`${SRC}/a.rs`]: 's.trim(); s.trim(); s.trim();\n' }, row('a.rs', 'str-trim', 2));
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${SRC}/a.rs str-trim`);
    expect(r.stderr).toContain('rose from 2 to 3');
  });

  it('fails when a row is higher than the real count (stale-high)', () => {
    const root = repo({ [`${SRC}/a.rs`]: 's.trim();\n' }, row('a.rs', 'str-trim', 3));
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${SRC}/a.rs str-trim`);
    expect(r.stderr).toContain('stale-high');
    expect(r.stderr).toContain('table says 3, actual 1');
  });

  it('fails on a new file that has a call and no row', () => {
    const root = repo(
      { [`${SRC}/a.rs`]: 's.trim();\n', [`${SRC}/new.rs`]: 's.to_lowercase();\n' },
      row('a.rs', 'str-trim', 1),
    );
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${SRC}/new.rs to-lowercase`);
    expect(r.stderr).toContain('no row in the table');
  });

  it('fails on a renamed file: the old name is stale and the new name has no row', () => {
    const root = repo({ [`${SRC}/old.rs`]: 's.trim();\n' }, row('old.rs', 'str-trim', 1));
    expect(run(root).code).toBe(0);
    git(root, 'mv', `${SRC}/old.rs`, `${SRC}/renamed.rs`);
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${SRC}/old.rs str-trim`);
    expect(r.stderr).toContain(`${SRC}/renamed.rs str-trim`);
  });

  it('fails on a deleted file whose row is still in the table', () => {
    const root = repo(
      { [`${SRC}/a.rs`]: 's.trim();\n', [`${SRC}/gone.rs`]: 's.to_lowercase();\n' },
      row('a.rs', 'str-trim', 1) + row('gone.rs', 'to-lowercase', 1),
    );
    expect(run(root).code).toBe(0);
    git(root, 'rm', '-q', '-f', `${SRC}/gone.rs`);
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${SRC}/gone.rs to-lowercase`);
    expect(r.stderr).toContain('table says 1, actual 0');
  });

  it('fails when a file loses its last call but keeps its row', () => {
    const root = repo({ [`${SRC}/a.rs`]: 'fn f() {}\n' }, row('a.rs', 'str-trim', 1));
    const r = run(root);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('stale-high');
  });

  it('reports every disagreement in one run, in path order', () => {
    const root = repo(
      { [`${SRC}/b.rs`]: 's.trim(); s.trim();\n', [`${SRC}/a.rs`]: 's.to_lowercase();\n' },
      row('b.rs', 'str-trim', 1) + row('z.rs', 'str-trim', 1),
    );
    const r = run(root);
    expect(r.code).toBe(1);
    const a = r.stderr.indexOf(`${SRC}/a.rs`);
    const b = r.stderr.indexOf(`${SRC}/b.rs`);
    const z = r.stderr.indexOf(`${SRC}/z.rs`);
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    expect(z).toBeGreaterThan(b);
  });
});

describe('text-rule count guard: setup errors exit 2 and never go quiet', () => {
  it('refuses a missing table', () => {
    const root = repo({ [`${SRC}/a.rs`]: 'fn f() {}\n' }, null);
    expect(run(root).code).toBe(2);
  });

  it('names a malformed row by line number and never prints its text', () => {
    const root = repo({ [`${SRC}/a.rs`]: 's.trim();\n' }, `${SRC}/a.rs\tstr-trim\tSECRET-TOKEN-xyz\t\n`);
    const r = run(root);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('line 2');
    expect(r.stdout + r.stderr).not.toContain('SECRET-TOKEN');
  });

  it('refuses a row with a zero or negative count, an unknown rule, a path outside src, or a duplicate', () => {
    const base = { [`${SRC}/a.rs`]: 's.trim();\n' };
    for (const bad of [
      row('a.rs', 'str-trim', 0),
      `${SRC}/a.rs\tstr-trim\t-1\t\n`,
      `${SRC}/a.rs\tstr-trim\t01\t\n`,
      `${SRC}/a.rs\tfloat-print\t1\t\n`,
      'rust/crates/other/src/o.rs\tstr-trim\t1\t\n',
      `${SRC}/notes.txt\tstr-trim\t1\t\n`,
      row('a.rs', 'str-trim', 1) + row('a.rs', 'str-trim', 1),
      `${SRC}/a.rs\tstr-trim\n`,
      `${SRC}/a.rs\tstr-trim\t1\tnote\textra\n`,
    ]) {
      const r = run(repo(base, bad));
      expect(r.code).toBe(2);
    }
  });

  it('refuses a table with Windows line endings', () => {
    const root = repo({ [`${SRC}/a.rs`]: 's.trim();\n' }, `${SRC}/a.rs\tstr-trim\t1\t\r\n`);
    expect(run(root).code).toBe(2);
  });

  it.skipIf(process.platform === 'win32')('refuses a table that is a symbolic link and never prints its target', () => {
    const root = repo({ [`${SRC}/a.rs`]: 's.trim();\n' }, null);
    write(root, 'elsewhere.tsv', `${SRC}/a.rs\tstr-trim\tSECRET-TOKEN-xyz\n`);
    mkdirSync(dirname(join(root, TABLE)), { recursive: true });
    symlinkSync(join(root, 'elsewhere.tsv'), join(root, TABLE));
    git(root, 'add', '-A');
    const r = run(root);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).not.toContain('SECRET-TOKEN');
  });

  it.skipIf(process.platform === 'win32')('refuses a tracked symbolic link under src, because rustc would still compile it', () => {
    const root = repo({ 'elsewhere.rs': 's.trim();\n' }, '');
    mkdirSync(join(root, SRC), { recursive: true });
    symlinkSync(join(root, 'elsewhere.rs'), join(root, `${SRC}/linked.rs`));
    git(root, 'add', '-A');
    const r = run(root);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('symbolic link');
  });

  it('refuses a sparse checkout, where files can be missing from the tree', () => {
    const root = repo({ [`${SRC}/a.rs`]: 's.trim();\n' }, row('a.rs', 'str-trim', 1));
    git(root, 'update-index', '--skip-worktree', `${SRC}/a.rs`);
    const r = run(root);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('sparse');
  });

  it('refuses a tracked path with a tab or a line break in its name', () => {
    const root = repo({ [`${SRC}/we\tird.rs`]: 's.trim();\n' }, '');
    const r = run(root);
    expect(r.code).toBe(2);
    const root2 = repo({ [`${SRC}/we\nird.rs`]: 's.trim();\n' }, '');
    expect(run(root2).code).toBe(2);
  });

  it('refuses a folder that is not a git checkout, and a folder inside one', () => {
    const plain = mkdtempSync(join(tmpdir(), 'gbrain-text-rule-counts-'));
    tempDirs.push(plain);
    write(plain, `${SRC}/a.rs`, 's.trim();\n');
    write(plain, TABLE, 'path\trule\tcount\tnote\n');
    expect(run(plain).code).toBe(2);
    const outer = repo({ [`${SRC}/a.rs`]: 's.trim();\n' }, row('a.rs', 'str-trim', 1));
    expect(run(join(outer, 'rust')).code).toBe(2);
  });

  it('refuses unknown or repeated arguments instead of ignoring them', () => {
    const root = repo({ [`${SRC}/a.rs`]: 'fn f() {}\n' }, '');
    expect(run(root, '--write').code).toBe(2);
    expect(run(root, `--root=${root}`).code).toBe(2);
    expect(run(root, '--counts', '--counts').code).toBe(2);
    expect(run(root, 'extra').code).toBe(2);
  });
});

describe('text-rule count guard: --counts', () => {
  it('prints every nonzero count as table rows and changes nothing', () => {
    const root = repo(
      { [`${SRC}/b.rs`]: 's.trim(); s.to_lowercase();\n', [`${SRC}/a.rs`]: 'c.is_whitespace();\n' },
      '',
    );
    const before = git(root, 'status', '--porcelain');
    const r = run(root, '--counts');
    expect(r.code).toBe(0);
    expect(r.stdout.split('\n').filter(Boolean)).toEqual([
      `${SRC}/a.rs\tis-whitespace\t1`,
      `${SRC}/b.rs\tstr-trim\t1`,
      `${SRC}/b.rs\tto-lowercase\t1`,
    ]);
    expect(git(root, 'status', '--porcelain')).toBe(before);
  });
});
