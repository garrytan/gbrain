import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { judge, LIMITS, MIB, newBlobs, readAllowlist, report, type Change } from '../../scripts/check-added-files.ts';

// Value: protects=the repository's size, which every clone and CI job pays for; fails_when=a change adding a file over 5 MiB or more than 25 MiB in all passes without an allowlist entry for those exact bytes, a blob one branch commit adds and a later one removes goes uncounted, or a moved file is counted as new; seam=scripts/check-added-files.ts on throwaway git repositories, a partial clone included, keyless; no_claim=GitHub's merge ref layout

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'added-files-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (files: Record<string, string | null>) => {
    for (const [p, body] of Object.entries(files)) {
      if (body === null) { git('rm', '-q', p); continue; }
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), body);
      git('add', p);
    }
    git('commit', '-q', '-m', 'c');
    return git('rev-parse', 'HEAD');
  };
  return { dir, git, commit, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const change = (path: string, bytes: number, blob = 'a'.repeat(40)): Change => ({ path, blob, bytes, status: 'A' });

describe('added-file size guard', () => {
  test('a file over the per-file limit, or new content over the total, fails; under both passes', () => {
    expect(judge(Array.from({ length: 5 }, (_, i) => change(`f${i}`, 5 * MIB)), {}).ok).toBe(true);
    const big = judge([change('a', 5 * MIB + 1)], {});
    expect(big.ok).toBe(false);
    expect(big.tooLarge.map(c => c.path)).toEqual(['a']);
    const many = judge(Array.from({ length: 6 }, (_, i) => change(`f${i}`, 4.5 * MIB)), {});
    expect([many.ok, many.overTotal, many.tooLarge.length]).toEqual([false, true, 0]);
    expect(report(many).join('\n')).toContain('OVER TOTAL: 27.00 MiB');
    expect(report(big).join('\n')).toContain('receipt-artifacts.ts publish');
    expect(LIMITS).toEqual({ file: 5 * MIB, total: 25 * MIB });
  });

  test('an allowlist entry exempts only the exact path and blob it names', () => {
    const blob = 'b'.repeat(40);
    const allow = { 'docs/x.tgz': { blob, reason: 'a test reads it from the checkout' } };
    expect(judge([change('docs/x.tgz', 40 * MIB, blob)], allow).ok).toBe(true);
    expect(judge([change('docs/x.tgz', 40 * MIB, 'c'.repeat(40))], allow).ok).toBe(false);
    expect(judge([change('docs/y.tgz', 40 * MIB, blob)], allow).ok).toBe(false);
  });

  test('the committed allowlist parses, and a malformed entry is refused rather than ignored', () => {
    expect(typeof readAllowlist()).toBe('object');
    const dir = mkdtempSync(join(tmpdir(), 'allowlist-'));
    try {
      for (const files of [[], { 'a.tgz': { blob: 'xyz', reason: 'because it is needed' } }, { 'a.tgz': { blob: 'a'.repeat(40), reason: '' } }]) {
        writeFileSync(join(dir, 'a.json'), JSON.stringify({ files }));
        expect(() => readAllowlist(join(dir, 'a.json'))).toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('new and rewritten files count with their sizes; moves, copies of a known blob and deletions do not', () => {
    const r = repo();
    try {
      const base = r.commit({ 'keep.txt': 'k', 'old/big.bin': 'x'.repeat(3000), 'gone.txt': 'g', 'edit.txt': 'short' });
      mkdirSync(join(r.dir, 'new'));
      r.git('mv', 'old/big.bin', 'new/big.bin');
      const head = r.commit({ 'copy.bin': 'x'.repeat(3000), 'gone.txt': null, 'edit.txt': 'y'.repeat(500), 'add/one.json': 'z'.repeat(1200) });
      const changes = newBlobs(r.dir, base, head).sort((a, b) => a.path.localeCompare(b.path));
      expect(changes.map(c => [c.path, c.status, c.bytes])).toEqual([['add/one.json', 'A', 1200], ['edit.txt', 'M', 500]]);
      const v = judge(changes, {}, { file: 1000, total: 1500 });
      expect([v.ok, v.tooLarge.map(c => c.path), v.overTotal, v.total]).toEqual([false, ['add/one.json'], true, 1700]);
      expect(newBlobs(r.dir, head, head)).toEqual([]);
    } finally {
      r.done();
    }
  });

  test('a blob a branch commit adds counts even when a later commit removes it, once however many paths hold it', () => {
    const r = repo();
    try {
      const base = r.commit({ 'keep.txt': 'k' });
      r.commit({ 'big.tgz': 'x'.repeat(2000), 'twin.tgz': 'x'.repeat(2000) });
      const head = r.commit({ 'big.tgz': null, 'twin.tgz': null, 'small.txt': 's'.repeat(10) });
      expect(newBlobs(r.dir, base, head).map(c => [c.path, c.status, c.bytes]).sort()).toEqual([['big.tgz', 'A', 2000], ['small.txt', 'A', 10]]);
    } finally {
      r.done();
    }
  });

  test('a merge counts only what its own resolution adds, so merging main in adds nothing', () => {
    const r = repo();
    try {
      const base = r.commit({ 'a.txt': 'a' });
      r.git('checkout', '-q', '-b', 'branch');
      r.commit({ 'b.txt': 'b'.repeat(30) });
      r.git('checkout', '-q', 'main');
      const main = r.commit({ 'main.bin': 'm'.repeat(900) });
      r.git('checkout', '-q', 'branch');
      r.git('merge', '-q', '--no-commit', 'main');
      const head = r.commit({ 'resolved.tgz': 'r'.repeat(400) });
      r.commit({ 'resolved.tgz': null });
      const last = r.git('rev-parse', 'HEAD');
      expect(newBlobs(r.dir, main, last).map(c => [c.path, c.status, c.bytes]).sort()).toEqual([['b.txt', 'A', 30], ['resolved.tgz', 'A', 400]]);
      expect(newBlobs(r.dir, base, head).map(c => c.path).sort()).toEqual(['b.txt', 'main.bin', 'resolved.tgz']);
    } finally {
      r.done();
    }
  });

  test('a symlink replaced by a regular file counts with the size of the file', () => {
    const r = repo();
    try {
      writeFileSync(join(r.dir, 'target.txt'), 't');
      execFileSync('ln', ['-s', 'target.txt', join(r.dir, 'link')]);
      r.git('add', '-A');
      const base = r.commit({});
      rmSync(join(r.dir, 'link'));
      const head = r.commit({ link: 'y'.repeat(700) });
      expect(newBlobs(r.dir, base, head).map(c => [c.path, c.status, c.bytes])).toEqual([['link', 'M', 700]]);
    } finally {
      r.done();
    }
  });

  test('in a blobless partial clone the new blobs are fetched to read their sizes', () => {
    const r = repo();
    const clone = mkdtempSync(join(tmpdir(), 'added-files-clone-'));
    try {
      r.git('config', 'uploadpack.allowFilter', 'true');
      r.git('config', 'uploadpack.allowAnySHA1InWant', 'true');
      const base = r.commit({ 'a.txt': 'a' });
      const head = r.commit({ 'b.bin': 'b'.repeat(4096) });
      execFileSync('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', `file://${r.dir}`, clone], { stdio: 'ignore' });
      expect(newBlobs(clone, base, head).map(c => [c.path, c.bytes])).toEqual([['b.bin', 4096]]);
    } finally {
      r.done();
      rmSync(clone, { recursive: true, force: true });
    }
  });
});
