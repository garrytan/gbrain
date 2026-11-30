import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BASE_PATTERNS, listedPaths, manifestPaths, PATHS_FILE, patterns } from '../../scripts/ci-sparse-checkout.ts';

// Value: protects=the files CI's jobs can read after the sparse blobless checkout; fails_when=a pinned artifact or listed receipt is left out, a report directory's other files come along, or a listed path no longer exists; seam=scripts/ci-sparse-checkout.ts patterns applied by git to a throwaway repository, keyless; no_claim=which receipts each test reads (CI's ENOENT failures say that)

const root = join(import.meta.dir, '../..');

describe('CI sparse checkout', () => {
  test('git checks out root files, code, every Markdown file, pinned artifacts and listed paths, and leaves other receipts out', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-sparse-'));
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      git('init', '-q');
      const files = [
        'package.json', 'eval/runner/a.ts', 'eval/data/w/world.json', 'test/eval/a.test.ts', 'docs/README.md', 'docs/receipts-manifest.json',
        'docs/benchmarks/2026-01-01-x.md', 'docs/benchmarks/preregistrations.json',
        'docs/benchmarks/2026-01-01-x/summary.json', 'docs/benchmarks/2026-01-01-x/cells/a/receipt.tgz', 'docs/benchmarks/2026-01-01-x/notes.md',
        'docs/benchmarks/2026-01-02-y/rows.jsonl.gz', 'docs/benchmarks/2026-01-02-y/fixture/one.json', 'docs/benchmarks/2026-01-02-y/fixture/two.json',
      ];
      for (const f of files) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), f);
      }
      git('add', '.');
      git('commit', '-q', '-m', 'c');
      const set = patterns(['docs/benchmarks/2026-01-01-x/summary.json', 'docs/benchmarks/2026-01-02-y/fixture/']);
      execFileSync('git', ['-C', dir, 'sparse-checkout', 'set', '--no-cone', '--stdin'], { input: `${set.join('\n')}\n`, stdio: ['pipe', 'ignore', 'pipe'] });
      const present = files.filter(f => existsSync(join(dir, f)));
      expect(present).toEqual([
        'package.json', 'eval/runner/a.ts', 'eval/data/w/world.json', 'test/eval/a.test.ts', 'docs/README.md', 'docs/receipts-manifest.json',
        'docs/benchmarks/2026-01-01-x.md', 'docs/benchmarks/preregistrations.json',
        'docs/benchmarks/2026-01-01-x/summary.json', 'docs/benchmarks/2026-01-01-x/notes.md',
        'docs/benchmarks/2026-01-02-y/fixture/one.json', 'docs/benchmarks/2026-01-02-y/fixture/two.json',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('patterns anchor every path, drop repeats and keep the base patterns first', () => {
    expect(patterns(['b/c.json', 'a/', 'b/c.json'])).toEqual([...BASE_PATTERNS, '/a/', '/b/c.json']);
    expect(manifestPaths({ entries: [{ status: 'covered', artifact_path: 'x/y.json' }, { status: 'disclosed-gap', artifact_path: null }] })).toEqual(['x/y.json']);
  });

  test('the path list takes plain repository paths only, so no line can widen the checkout with a glob or escape the tree', () => {
    expect(listedPaths('# comment\ndocs/a.json  # why\n\ndocs/b/\n')).toEqual(['docs/a.json', 'docs/b/']);
    for (const bad of ['/docs/a', 'docs/../x', 'docs/*.json', '!docs/a', 'docs/[ab]']) expect(() => listedPaths(bad)).toThrow(/plain repository-relative path/);
  });

  test('apply fails when a pinned artifact is not checked out, such as a name with a glob character, instead of skipping it', () => {
    for (const [name, code] of [['a[1].json', 1], ['a1.json', 0]] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'ci-sparse-apply-'));
      const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
      try {
        git('init', '-q');
        const artifact = `docs/benchmarks/2026-01-01-x/${name}`;
        const files: Record<string, string> = {
          'scripts/ci-sparse-checkout.ts': readFileSync(join(root, 'scripts/ci-sparse-checkout.ts'), 'utf8'),
          'scripts/ci-sparse-paths.txt': '# none\n',
          'docs/receipts-manifest.json': JSON.stringify({ entries: [{ status: 'covered', artifact_path: artifact }] }),
          [artifact]: '{}',
        };
        for (const [f, body] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, f)), { recursive: true });
          writeFileSync(join(dir, f), body);
        }
        git('add', '.');
        git('commit', '-q', '-m', 'c');
        const p = Bun.spawnSync([process.execPath, join(dir, 'scripts/ci-sparse-checkout.ts'), 'apply', '--force'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
        expect([name, p.exitCode]).toEqual([name, code]);
        if (code) expect(p.stderr.toString()).toContain(artifact);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('every listed path and every pinned artifact is tracked here and contains no character git would read as a pattern', () => {
    const listed = listedPaths(readFileSync(PATHS_FILE, 'utf8'));
    const pinned = manifestPaths(JSON.parse(readFileSync(join(root, 'docs/receipts-manifest.json'), 'utf8')));
    expect(listed.length).toBeGreaterThan(0);
    const tracked = new Set(execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0'));
    const dirs = new Set([...tracked].flatMap(f => f.split('/').slice(0, -1).map((_, i, parts) => `${parts.slice(0, i + 1).join('/')}/`)));
    for (const p of [...listed, ...pinned]) {
      expect({ p, tracked: tracked.has(p) || dirs.has(p) }).toEqual({ p, tracked: true });
      expect(p).not.toMatch(/[*?[\]\\!#\s]/);
    }
  });
});
