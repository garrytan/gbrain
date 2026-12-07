import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, symlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const script = join(import.meta.dir, '../../scripts/check-master-preserved.ts');
const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join('/var/tmp', 'master-preserved-'));
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'master');
  git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  const commit = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text); git('add', '--', path); git('commit', '-qm', path);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('keep.txt', 'base');
  git('branch', 'part');
  const first = commit('keep.txt', 'master one');
  const second = commit('keep.txt', 'master two');
  git('update-ref', 'refs/remotes/origin/master', second);
  git('switch', '-q', 'part');
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, script, '--no-fetch', ...args], { cwd: root });
  return { root, git, commit, base, first, second, run };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test('reports both commits against current master content, not intermediate content', () => {
  const f = fixture(); const r = f.run();
  expect(r.exitCode).toBe(1);
  expect(r.stdout.toString()).toContain(f.first);
  expect(r.stdout.toString()).toContain(f.second);
  expect(r.stdout.toString()).toContain('keep.txt');
});
test('accepts current content even when earlier master content differs', () => {
  const f = fixture(); f.commit('keep.txt', 'master two'); expect(f.run().exitCode).toBe(0);
});
test('catches a tree reset after master was merged, without a cut plan', () => {
  const f = fixture(); f.commit('part.txt', 'part'); f.git('merge', '--no-edit', 'master');
  f.commit('keep.txt', 'base'); const r = f.run();
  expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(f.first);
});
test('accepts master plus a harmless commit and a branch with exactly the master tree', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); expect(f.run().exitCode).toBe(0);
  f.commit('part.txt', 'harmless'); expect(f.run().exitCode).toBe(0);
});
test('reads an older cut plan base from the committed PR tree', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master');
  f.commit('docs/handoff/parts-cutter/cut-plan.json', JSON.stringify({ master: f.base }));
  f.commit('keep.txt', 'base'); expect(f.run().exitCode).toBe(1);
});
test('requires exact path exceptions with nonempty reasons', () => {
  const f = fixture(); f.commit('scripts/master-preserved-allowlist.json', JSON.stringify({ 'keep.txt': 'Intentional Rust adaptation.' }));
  expect(f.run().exitCode).toBe(0);
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify({ 'keep.txt': '' }));
  expect(f.run().exitCode).toBe(2);
});
test('fails closed for malformed cut plans and missing base objects', () => {
  const f = fixture(); f.commit('docs/handoff/parts-cutter/cut-plan.json', '{}'); expect(f.run().exitCode).toBe(2);
  f.commit('docs/handoff/parts-cutter/cut-plan.json', JSON.stringify({ master: 'a'.repeat(40) })); expect(f.run().exitCode).toBe(2);
});
test('fails closed when origin/master or a merge base is unavailable', () => {
  const f = fixture(); f.git('update-ref', '-d', 'refs/remotes/origin/master'); expect(f.run().exitCode).toBe(2);
});
test('fails on fetch errors instead of trusting a stale remote ref', () => {
  const f = fixture();
  const r = Bun.spawnSync([process.execPath, script], { cwd: f.root }); expect(r.exitCode).toBe(2);
});
test('detects both sides of a rename', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master');
  f.commit('docs/handoff/parts-cutter/cut-plan.json', JSON.stringify({ master: f.base }));
  f.git('mv', 'keep.txt', 'renamed.txt'); f.git('commit', '-qm', 'rename'); expect(f.run().exitCode).toBe(1);
});
for (const kind of ['delete', 'mode', 'symlink'] as const) {
  test(`detects ${kind} differences`, () => {
    const f = fixture();
    f.git('merge', '--ff-only', 'master');
    f.commit('docs/handoff/parts-cutter/cut-plan.json', JSON.stringify({ master: f.base }));
    if (kind === 'mode') chmodSync(join(f.root, 'keep.txt'), 0o755);
    else { rmSync(join(f.root, 'keep.txt')); if (kind === 'symlink') symlinkSync('target', join(f.root, 'keep.txt')); }
    f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', kind); expect(f.run().exitCode).toBe(1);
  });
}
test('accepts a master deletion, but refuses a resurrected path', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part');
  expect(f.run().exitCode).toBe(1); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete too'); expect(f.run().exitCode).toBe(0);
});
test('rejects unrelated history instead of skipping', () => {
  const f = fixture(); f.git('switch', '--orphan', 'unrelated'); f.commit('other.txt', 'other');
  expect(f.run().exitCode).toBe(2);
});
test('rejects wildcard exceptions', () => {
  const f = fixture(); f.commit('scripts/master-preserved-allowlist.json', JSON.stringify({ '*': 'Too broad' }));
  expect(f.run().exitCode).toBe(2);
});
test('ignores uncommitted allowlist edits', () => {
  const f = fixture(); mkdirSync(join(f.root, 'scripts')); writeFileSync(join(f.root, 'scripts/master-preserved-allowlist.json'), JSON.stringify({ 'keep.txt': 'Not committed' }));
  expect(f.run().exitCode).toBe(1);
});
test('rejects a reset after fast-forwarding master without a cut plan', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base'); expect(f.run().exitCode).toBe(1);
});
test('registers the master preservation guard', () => {
  const manifest = readFileSync(join(import.meta.dir, '../../scripts/guards-manifest.tsv'), 'utf8');
  expect(manifest.split('\n').some((row: string) => row.startsWith('check-master-preserved.ts\t'))).toBe(true);
});
test('rejects a fast-forward reset after later unrelated master progress', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base');
  f.git('switch', '-q', 'master'); const later = f.commit('unrelated.txt', 'new');
  f.git('update-ref', 'refs/remotes/origin/master', later); f.git('switch', '-q', 'part');
  f.git('merge', '--no-edit', 'master'); expect(f.run().exitCode).toBe(1);
});
