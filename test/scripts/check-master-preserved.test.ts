import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, symlinkSync, readFileSync, existsSync } from 'node:fs';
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
    writeFileSync(join(root, path), text); git('add', '-f', '--', path); git('commit', '-qm', path);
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
// A routed fixture must reach inspection: no skip line, and no crash (exit 2) hiding behind an absent skip line.
const inspected = (r: { exitCode: number; stdout: Buffer }) => { expect([0, 1]).toContain(r.exitCode); expect(r.stdout.toString()).not.toContain('not a Rust PR'); };
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test('reports both commits against current master content, not intermediate content', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base'); const r = f.run();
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
function trustedPolicy(f: ReturnType<typeof fixture>, headBlob: string | null, headMode: string | null = '100644') {
  f.git('switch', '-q', 'master');
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ path: 'keep.txt', masterBlob: f.git('rev-parse', `${f.second}:keep.txt`), masterMode: '100644', headBlob, headMode: headBlob === null ? null : headMode, masterCommit: f.second, reason: 'Intentional tested adaptation.' }]));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  const policy = f.git('show', 'HEAD:scripts/master-preserved-allowlist.json');
  f.git('switch', '-q', 'part'); f.commit('scripts/master-preserved-allowlist.json', policy);
}
test('fresh cut with a legitimate Rust edit to a shared file passes without an exception', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'Rust adaptation');
  expect(f.run().exitCode).toBe(0);
});
test('deletion exception expires when master changes the path', () => {
  const f = fixture(); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete'); trustedPolicy(f, null);
  expect(f.run().exitCode).toBe(0); f.git('switch', '-q', 'master'); f.commit('keep.txt', 'master three');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); expect(f.run().exitCode).toBe(1);
});
test('stale-copy approval naming only the newest undone commit leaves the older one refused', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base'); trustedPolicy(f, f.git('rev-parse', `${f.base}:keep.txt`));
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(`REVERTED ${f.first}`);
  expect(r.stdout.toString()).not.toContain(`REVERTED ${f.second}`);
});
test('trusted policy explicitly lists a deletion with null candidate blob', () => {
  const f = fixture(); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete'); trustedPolicy(f, null);
  expect(f.run().exitCode).toBe(0);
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
test('a byte-identical rename passes; a rename that also edits content still flags the old path', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master');
  f.commit('docs/handoff/parts-cutter/cut-plan.json', JSON.stringify({ master: f.base }));
  f.git('mv', 'keep.txt', 'renamed.txt'); f.git('commit', '-qm', 'rename'); expect(f.run().exitCode).toBe(0);
  f.commit('renamed.txt', 'master two, edited'); expect(f.run().stdout.toString()).toContain('UNLISTED_DELETION "keep.txt"');
});
for (const kind of ['delete', 'mode', 'symlink'] as const) {
  test(`${kind === 'delete' ? 'rejects unlisted' : 'accepts novel'} ${kind} differences`, () => {
    const f = fixture();
    f.git('merge', '--ff-only', 'master');
    f.commit('docs/handoff/parts-cutter/cut-plan.json', JSON.stringify({ master: f.base }));
    if (kind === 'mode') chmodSync(join(f.root, 'keep.txt'), 0o755);
    else { rmSync(join(f.root, 'keep.txt')); if (kind === 'symlink') symlinkSync('target', join(f.root, 'keep.txt')); }
    f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', kind); expect(f.run().exitCode).toBe(kind === 'delete' ? 1 : 0);
  });
}
test('ignores an untouched stale copy of a path deleted on master', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part');
  expect(f.run().exitCode).toBe(0); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete too'); expect(f.run().exitCode).toBe(0);
});
test('rejects unrelated history instead of skipping', () => {
  const f = fixture(); f.git('switch', '--orphan', 'unrelated'); f.commit('other.txt', 'other');
  expect(f.run().exitCode).toBe(2);
});
test('rejects wildcard exceptions', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.commit('scripts/master-preserved-allowlist.json', JSON.stringify({ '*': 'Too broad' }));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part');
  expect(f.run().exitCode).toBe(2);
});
test('ignores uncommitted allowlist edits', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base'); mkdirSync(join(f.root, 'scripts')); writeFileSync(join(f.root, 'scripts/master-preserved-allowlist.json'), JSON.stringify({ 'keep.txt': 'Not committed' }));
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
test('PR policy changes cannot authorize their own stale copy', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base');
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ path: 'keep.txt', masterBlob: f.git('rev-parse', `${f.second}:keep.txt`), masterMode: '100644', headBlob: f.git('rev-parse', `${f.base}:keep.txt`), headMode: '100644', reason: 'Self authorization' }]));
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('STALE_COPY');
});
test('PR checker replacement is data, never the checker that runs', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base'); f.commit('scripts/check-master-preserved.ts', 'process.exit(0);');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('STALE_COPY');
});
test('missing master files print an explicit unlisted deletion', () => {
  const f = fixture(); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'drop');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('UNLISTED_DELETION');
});
test('base workflow ignores candidate YAML, checker and exception replacements', () => {
  const f = fixture(); f.git('switch', '-q', 'master');
  f.commit('scripts/check-master-preserved.ts', readFileSync(script, 'utf8'));
  f.commit('scripts/master-preserved-allowlist.json', '[]');
  const baseWorkflow = readFileSync(join(import.meta.dir, '../../.github/workflows/rust-master-preserved-base.yml'), 'utf8');
  f.commit('.github/workflows/rust-master-preserved-base.yml', baseWorkflow);
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('remote', 'add', 'origin', f.root);
  f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master');
  f.commit('keep.txt', 'base'); f.commit('scripts/check-master-preserved.ts', 'process.exit(0);');
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify({ 'keep.txt': 'Bypass' }));
  f.commit('.github/workflows/rust-master-preserved-base.yml', 'jobs: { master-preserved: { steps: [{ run: \"exit 0\" }] } }');
  const workflow = require('js-yaml').load(f.git('show', 'master:.github/workflows/rust-master-preserved-base.yml'));
  f.git('update-ref', 'refs/pull/999/head', 'HEAD');
  const temp = mkdtempSync('/var/tmp/master-preserved-runner-'); roots.push(temp);
  const result = Bun.spawnSync(['bash', '-c', workflow.jobs['master-preserved'].steps.at(-1).run], {
    cwd: temp,
    env: { PATH: process.env.PATH!, HOME: temp, HEAD_BRANCH: 'vorflux/part-test', PR_HEAD: f.git('rev-parse', 'HEAD'), PR_NUMBER: '999', RUNNER_TEMP: temp, GITHUB_WORKSPACE: f.root },
  });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain('STALE_COPY "keep.txt"');
  expect(readFileSync(join(temp, 'master-preserved/check-master-preserved.ts'), 'utf8')).toBe(readFileSync(script, 'utf8'));
});
test('base workflow fails closed when master changes its lockfile after the install', () => {
  const f = fixture(); f.git('switch', '-q', 'master');
  f.commit('scripts/check-master-preserved.ts', readFileSync(script, 'utf8')); f.commit('bun.lock', 'one');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('remote', 'add', 'origin', f.root);
  f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base');
  f.git('update-ref', 'refs/pull/999/head', 'HEAD'); const head = f.git('rev-parse', 'HEAD');
  f.git('switch', '-q', 'master'); f.commit('bun.lock', 'two'); f.git('switch', '-q', '--detach', head);
  const workflow = require('js-yaml').load(readFileSync(join(import.meta.dir, '../../.github/workflows/rust-master-preserved-base.yml'), 'utf8'));
  const temp = mkdtempSync('/var/tmp/master-preserved-runner-'); roots.push(temp);
  const result = Bun.spawnSync(['bash', '-c', workflow.jobs['master-preserved'].steps.at(-1).run], {
    cwd: temp, env: { PATH: process.env.PATH!, HOME: temp, HEAD_BRANCH: 'vorflux/part-test', PR_HEAD: head, PR_NUMBER: '999', RUNNER_TEMP: temp, GITHUB_WORKSPACE: f.root },
  });
  expect(result.exitCode).toBe(2); expect(result.stderr.toString()).toContain('master changed its lockfile during this run');
});

test('base workflow fails closed when master changes package.json dependencies, but not for a version-only change', () => {
  for (const [after, code] of [[{ name: 'x', version: '2.0.0', dependencies: { a: '1.0.0' } }, 0], [{ name: 'x', version: '1.0.0', dependencies: { a: '2.0.0' } }, 2]] as const) {
    const f = fixture(); f.git('switch', '-q', 'master');
    f.commit('scripts/check-master-preserved.ts', readFileSync(script, 'utf8'));
    f.commit('package.json', JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { a: '1.0.0' } }));
    f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('remote', 'add', 'origin', f.root);
    const installed = f.git('rev-parse', 'HEAD');
    f.git('switch', '-q', 'part'); f.git('merge', '-q', '--ff-only', 'master'); f.commit('part.txt', 'harmless');
    f.git('update-ref', 'refs/pull/999/head', 'HEAD'); const head = f.git('rev-parse', 'HEAD');
    f.git('switch', '-q', 'master'); f.commit('package.json', JSON.stringify(after)); f.git('switch', '-q', '--detach', installed);
    const workflow = require('js-yaml').load(readFileSync(join(import.meta.dir, '../../.github/workflows/rust-master-preserved-base.yml'), 'utf8'));
    const temp = mkdtempSync('/var/tmp/master-preserved-runner-'); roots.push(temp);
    const result = Bun.spawnSync(['bash', '-c', workflow.jobs['master-preserved'].steps.at(-1).run], {
      cwd: temp, env: { PATH: process.env.PATH!, HOME: temp, HEAD_BRANCH: 'vorflux/part-test', PR_HEAD: head, PR_NUMBER: '999', RUNNER_TEMP: temp, GITHUB_WORKSPACE: f.root },
    });
    expect(result.exitCode).toBe(code);
    if (code === 2) expect(result.stderr.toString()).toContain('master changed its lockfile during this run');
  }
});

test('stale exception must name every undone master commit', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base'); trustedPolicy(f, f.git('rev-parse', `${f.base}:keep.txt`));
  f.git('switch', '-q', 'master');
  const row = JSON.parse(f.git('show', 'HEAD:scripts/master-preserved-allowlist.json'))[0];
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ ...row, masterCommit: f.first }]));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); const policy = f.git('show', 'HEAD:scripts/master-preserved-allowlist.json');
  f.git('switch', '-q', 'part'); f.commit('scripts/master-preserved-allowlist.json', policy);
  expect(f.run().exitCode).toBe(1);
  f.git('switch', '-q', 'master');
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ ...row, masterCommit: f.base }]));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); const unrelated = f.git('show', 'HEAD:scripts/master-preserved-allowlist.json');
  f.git('switch', '-q', 'part'); f.commit('scripts/master-preserved-allowlist.json', unrelated);
  expect(f.run().exitCode).toBe(1);
  f.git('switch', '-q', 'master');
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([f.first, f.second].map(masterCommit => ({ ...row, masterCommit }))));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); const full = f.git('show', 'HEAD:scripts/master-preserved-allowlist.json');
  f.git('switch', '-q', 'part'); f.commit('scripts/master-preserved-allowlist.json', full);
  expect(f.run().exitCode).toBe(0);
});
test('reverting a master chmod with the same blob fails and names the chmod commit', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); chmodSync(join(f.root, 'keep.txt'), 0o755);
  f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', 'master chmod'); const chmod = f.git('rev-parse', 'HEAD');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master');
  chmodSync(join(f.root, 'keep.txt'), 0o644); f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', 'old mode');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(chmod);
});
test('a novel Rust mode on an unchanged master blob passes', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); chmodSync(join(f.root, 'keep.txt'), 0o755);
  f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', 'new Rust mode'); expect(f.run().exitCode).toBe(0);
});
test('master-only addition absent from an untouched candidate passes', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.commit('added.txt', 'master addition');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.commit('rust/new.rs', '// new');
  expect(f.run().exitCode).toBe(0);

});
test('a deletion approval does not reactivate when master restores its bound pair', () => {
  const f = fixture(); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete'); trustedPolicy(f, null);
  expect(f.run().exitCode).toBe(0); f.git('switch', '-q', 'master'); f.commit('keep.txt', 'temporary');
  f.commit('keep.txt', 'master two'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('UNLISTED_DELETION');
});
test('a deletion approval expires when a later merge picks a side that hid a master change', () => {
  const f = fixture(); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete'); trustedPolicy(f, null);
  f.git('switch', '-q', 'master'); f.git('branch', 'keepside'); f.commit('keep.txt', 'temporary');
  f.git('switch', '-q', 'keepside'); f.commit('other.txt', 'side work'); f.git('switch', '-q', 'master');
  f.git('merge', '-q', '--no-ff', '--no-commit', 'keepside'); f.git('checkout', 'keepside', '--', 'keep.txt'); f.git('commit', '-qm', 'merge keepside');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('UNLISTED_DELETION');
});
test('a stale copy of side content that a master merge discarded is refused', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('branch', 'side'); f.git('switch', '-q', 'side'); f.commit('keep.txt', 'side x');
  f.git('switch', '-q', 'master'); f.commit('other.txt', 'unrelated'); f.git('merge', '-q', '-s', 'ours', '--no-edit', 'side');
  const merge = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/master', merge);
  f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'side x');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(merge);
});
test('a byte-identical move is not an undo, but a delete of a duplicate or a split still is', () => {
  let f = fixture(); f.git('merge', '--ff-only', 'master'); f.git('mv', 'keep.txt', 'moved.txt'); f.git('commit', '-qm', 'move');
  expect(f.run().exitCode).toBe(0);
  f = fixture(); f.git('switch', '-q', 'master'); f.git('mv', 'keep.txt', 'new.txt'); f.git('commit', '-qm', 'master move');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master');
  f.git('mv', 'new.txt', 'keep.txt'); f.git('commit', '-qm', 'move back'); expect(f.run().exitCode).toBe(0);
  f = fixture(); f.git('switch', '-q', 'master'); f.commit('copy.txt', 'master two'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master'); f.git('rm', '-q', 'keep.txt'); f.git('commit', '-qm', 'drop duplicate');
  let r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('UNLISTED_DELETION "keep.txt"');
  f = fixture(); f.git('merge', '--ff-only', 'master'); f.git('rm', '-q', 'keep.txt'); f.commit('a.txt', 'master'); f.commit('b.txt', ' two');
  r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('UNLISTED_DELETION "keep.txt"');
});
test('one moved copy cannot excuse deleting two identical master paths', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.commit('copy.txt', 'master two'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master'); f.git('rm', '-q', 'keep.txt', 'copy.txt'); f.commit('moved.txt', 'master two');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('UNLISTED_DELETION "keep.txt"'); expect(r.stdout.toString()).toContain('UNLISTED_DELETION "copy.txt"');
});
test('content mainline held earlier still counts as discarded by a later side-picking merge', () => {
  const f = fixture(); f.git('switch', '-q', '-c', 'side', f.first); f.commit('keep.txt', 'side z'); f.commit('keep.txt', 'master one');
  f.git('switch', '-q', 'master'); f.git('merge', '-q', '-s', 'ours', '--no-edit', 'side'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'master one');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('STALE_COPY');
});
test('a master file the stale branch merely lacks cannot excuse restoring a master-deleted path', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('rm', '-q', 'keep.txt'); f.commit('behind.txt', 'master two'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  f.git('switch', '-q', 'part'); f.commit('keep.txt', 'master two');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('STALE_COPY "keep.txt"');
});
test('a side re-add that master discarded does not hide the master deletion from a modified resurrection', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('rm', '-q', 'keep.txt'); f.git('commit', '-qm', 'delete');
  f.git('switch', '-q', '-c', 'side'); f.commit('keep.txt', 'discarded side content');
  f.git('switch', '-q', 'master'); f.git('merge', '-q', '-s', 'ours', '--no-ff', '--no-edit', 'side'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  f.git('switch', '-q', 'part'); f.git('merge', '-q', '--ff-only', 'master'); f.commit('keep.txt', 'novel resurrection');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('STALE_COPY "keep.txt"');
});
test('an escaped import specifier selects inspection instead of skipping', () => {
  const f = fixture(); f.commit('src/eval/example/probe.ts', "import '../../core/rust-engine/addon\\x2dloader.ts';");
  inspected(f.run('--branch', 'fix/plain'));
});
test('a require.resolve call spelled with spaces or optional chaining selects inspection, so a rollback fails', () => {
  for (const call of ['require . resolve', 'require\n  .resolve', 'require?.resolve', 'require?.']) {
    const f = fixture(); f.git('merge', '-q', '--ff-only', 'master'); f.commit('keep.txt', 'base');
    f.commit('src/eval/example/probe.ts', `const addonPath = ${call}('../../core/rust-engine/addon-loader.ts');`);
    const r = f.run('--branch', 'fix/plain'); expect(r.stdout.toString()).not.toContain('not a Rust PR'); expect(r.exitCode).toBe(1);
  }
});
test('a line-continued import specifier selects inspection instead of skipping', () => {
  for (const eol of ['\n', '\r\n']) {
    const f = fixture(); f.commit('src/eval/example/probe.ts', `import '../../core/rust-engine/addon-\\${eol}loader.ts';`);
    inspected(f.run('--branch', 'fix/plain'));
  }
});
test('a later chmod on master does not hide a restored old body, nor a later edit a restored old mode', () => {
  const chmod = (f: ReturnType<typeof fixture>, mode: number, message: string) => { chmodSync(join(f.root, 'keep.txt'), mode); f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', message); return f.git('rev-parse', 'HEAD'); };
  let f = fixture(); f.git('switch', '-q', 'master'); chmod(f, 0o755, 'executable'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  f.git('switch', '-q', 'part'); writeFileSync(join(f.root, 'keep.txt'), 'master one'); chmod(f, 0o755, 'old body');
  let r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(f.second);
  f = fixture(); f.git('switch', '-q', 'master'); const executable = chmod(f, 0o755, 'executable'); f.commit('keep.txt', 'master three'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  f.git('switch', '-q', 'part'); f.commit('keep.txt', 'master three');
  r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(executable);
});
test('a discarded side restore does not hide a later master body or mode change from a component rollback', () => {
  const chmod = (f: ReturnType<typeof fixture>, mode: number, message: string) => { chmodSync(join(f.root, 'keep.txt'), mode); f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', message); return f.git('rev-parse', 'HEAD'); };
  const discardSide = (f: ReturnType<typeof fixture>) => { f.git('switch', '-q', 'side'); f.commit('keep.txt', 'side z'); f.commit('keep.txt', 'master two'); f.git('switch', '-q', 'master'); f.git('merge', '-q', '-s', 'ours', '--no-edit', 'side'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); };
  let f = fixture(); f.git('switch', '-q', 'master'); f.git('branch', 'side'); const body = f.commit('keep.txt', 'master three'); chmod(f, 0o755, 'executable'); discardSide(f);
  writeFileSync(join(f.root, 'keep.txt'), 'master two'); chmod(f, 0o755, 'old body');
  let r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(body);
  f = fixture(); f.git('switch', '-q', 'master'); f.git('branch', 'side'); const executable = chmod(f, 0o755, 'executable'); f.commit('keep.txt', 'master three'); discardSide(f);
  f.commit('keep.txt', 'master three');
  r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(executable);
});
test('a merge that keeps master\'s mode but writes a third body still discards the side mode, so a chmod rollback fails', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('branch', 'side');
  chmodSync(join(f.root, 'keep.txt'), 0o755); f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', 'executable'); const executable = f.git('rev-parse', 'HEAD');
  f.git('switch', '-q', 'side'); f.commit('keep.txt', 'side body'); f.git('switch', '-q', 'master');
  f.git('merge', '-q', '-s', 'ours', '--no-commit', 'side'); writeFileSync(join(f.root, 'keep.txt'), 'third body'); f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', 'merge');
  expect(f.git('ls-files', '-s', 'keep.txt')).toStartWith('100755'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part');
  f.commit('keep.txt', 'novel body'); expect(f.git('ls-files', '-s', 'keep.txt')).toStartWith('100644');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(executable);
});
test('a non-ancestor allowlist row is reported and ignored, not an abort', () => {
  const f = fixture(); f.git('rm', 'keep.txt'); const stray = f.commit('stray.txt', 'not on master'); trustedPolicy(f, null);
  f.git('switch', '-q', 'master'); const row = JSON.parse(f.git('show', 'HEAD:scripts/master-preserved-allowlist.json'))[0];
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ ...row, masterCommit: stray }]));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); const strayOnly = f.git('show', 'HEAD:scripts/master-preserved-allowlist.json');
  f.git('switch', '-q', 'part'); f.commit('scripts/master-preserved-allowlist.json', strayOnly);
  let r = f.run(); expect(r.exitCode).toBe(1);
  expect(r.stdout.toString()).toContain(`IGNORED_EXCEPTION "keep.txt" ${stray}`); expect(r.stdout.toString()).toContain('UNLISTED_DELETION');
  f.git('switch', '-q', 'master'); f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ ...row, masterCommit: stray }, row]));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); const both = f.git('show', 'HEAD:scripts/master-preserved-allowlist.json');
  f.git('switch', '-q', 'part'); f.commit('scripts/master-preserved-allowlist.json', both);
  r = f.run(); expect(r.exitCode).toBe(0); expect(r.stdout.toString()).toContain('IGNORED_EXCEPTION');
});
test('nested repo and nested working directory reject the same stale tree', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base'); mkdirSync(join(f.root, 'nested'));
  const nested = Bun.spawnSync([process.execPath, script, '--no-fetch'], { cwd: join(f.root, 'nested') });
  const explicit = f.run('--repo', join(f.root, 'nested'));
  expect(nested.exitCode).toBe(1); expect(explicit.exitCode).toBe(1);
});
test('a modified resurrection of a post-fork master deletion fails', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'master delete');
  const deletion = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part');
  f.commit('keep.txt', 'novel resurrection'); const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(deletion);
});
test('deletion exception without the current master commit cannot authorize deletion', () => {
  const f = fixture(); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete'); trustedPolicy(f, null);
  f.git('switch', '-q', 'master'); const row = JSON.parse(f.git('show', 'HEAD:scripts/master-preserved-allowlist.json'))[0]; delete row.masterCommit;
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([row])); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  f.git('switch', '-q', 'part'); expect(f.run().exitCode).toBe(1);
});
test('old master blob restored after a rename fails', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('mv', 'keep.txt', 'renamed.txt'); f.git('commit', '-qm', 'rename');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master');
  f.commit('renamed.txt', 'base'); expect(f.run().exitCode).toBe(1);
});
test('side-branch blob merged with no-ff remains protected', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('switch', '-qc', 'side'); f.commit('keep.txt', 'side old');
  f.commit('keep.txt', 'side new'); f.git('switch', '-q', 'master'); f.git('merge', '--no-ff', '--no-edit', 'side');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master');
  f.commit('keep.txt', 'side old'); expect(f.run().exitCode).toBe(1);
});
test('plain branch with a Rust changed path cannot skip an undone master change', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base'); f.commit('rust/new.rs', '// Rust work');
  const r = f.run('--branch', 'fix/foo'); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('REVERTED');
});
test('plain non-Rust branch remains outside this check', () => {
  const f = fixture(); const r = f.run('--branch', 'fix/plain'); expect(r.exitCode).toBe(0);
});
test('split rollback catches old content when one master commit changed content and mode', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.commit('keep.txt', 'before combined');
  writeFileSync(join(f.root, 'keep.txt'), 'combined new'); chmodSync(join(f.root, 'keep.txt'), 0o755);
  f.git('add', '--', 'keep.txt'); f.git('commit', '-qm', 'combined'); const combined = f.git('rev-parse', 'HEAD');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master');
  f.commit('keep.txt', 'before combined'); const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(combined);
});

test('modified resurrection requires the exact master deletion commit in trusted policy', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete');
  const deletion = f.git('rev-parse', 'HEAD'); f.git('switch', '-q', 'part'); f.commit('keep.txt', 'intentional restore');
  const blob = f.git('rev-parse', 'HEAD:keep.txt'); f.git('switch', '-q', 'master');
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ path: 'keep.txt', masterBlob: null, masterMode: null, headBlob: blob, headMode: '100644', masterCommit: deletion, reason: 'Approved restoration.' }]));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); const policy = f.git('show', 'HEAD:scripts/master-preserved-allowlist.json'); f.git('switch', '-q', 'part'); f.commit('scripts/master-preserved-allowlist.json', policy); expect(f.run().exitCode).toBe(0);
});
for (const restored of ['master two', 'modified restore']) test(`rename source restoration ${restored} fails with the rename commit`, () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('mv', 'keep.txt', 'moved.txt'); f.git('commit', '-qm', 'rename');
  const rename = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', restored);
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(rename);
});
test('behind-only PR with no overlapping changes passes', () => {
  const f = fixture(); f.commit('rust/new.rs', '// novel'); expect(f.run().exitCode).toBe(0);
});
test('plain branch changing only sql-engine-kind is selected', () => {
  const f = fixture(); f.commit('src/core/sql-engine-kind.ts', '// wiring');
  const r = f.run('--branch', 'fix/foo'); inspected(r);
});
test('unrelated merge keeps an exact trusted deletion exception valid', () => {
  const f = fixture(); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete'); trustedPolicy(f, null);
  f.git('switch', '-q', 'master'); f.git('switch', '-qc', 'unrelated', f.base); f.commit('other.txt', 'other');
  f.git('switch', '-q', 'master'); f.git('merge', '--no-ff', '--no-edit', 'unrelated');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); expect(f.run().exitCode).toBe(0);
});
test('unrelated merge preserves approved resurrection of a deleted master path', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('rm', 'keep.txt'); f.git('commit', '-qm', 'delete');
  const deletion = f.git('rev-parse', 'HEAD'); f.git('switch', '-q', 'part'); f.commit('keep.txt', 'approved restore'); const blob = f.git('rev-parse', 'HEAD:keep.txt');
  f.git('switch', '-q', 'master'); f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ path: 'keep.txt', masterBlob: null, masterMode: null, headBlob: blob, headMode: '100644', masterCommit: deletion, reason: 'Approved restore.' }]));
  f.git('switch', '-qc', 'old-unrelated', f.base); f.commit('unrelated.txt', 'other'); f.git('switch', '-q', 'master'); f.git('merge', '--no-ff', '--no-edit', 'old-unrelated');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); expect(f.run().exitCode).toBe(0);
});
test('plain branch with Rust bootstrap work is selected', () => {
  const f = fixture(); f.commit('scripts/dev/rust-engine-bootstrap.sh', '# bootstrap');
  inspected(f.run('--branch', 'fix/bootstrap'));
});
test('unrelated merge preserves exact trusted stale-copy approval', () => {
  const f = fixture(); f.git('merge', '--ff-only', 'master'); f.commit('keep.txt', 'base'); trustedPolicy(f, f.git('rev-parse', 'HEAD:keep.txt'));
  f.git('switch', '-q', 'master'); const row = JSON.parse(f.git('show', 'HEAD:scripts/master-preserved-allowlist.json'))[0];
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([f.first, f.second].map(masterCommit => ({ ...row, masterCommit }))));
  const policy = f.git('show', 'HEAD:scripts/master-preserved-allowlist.json');
  f.git('switch', '-qc', 'before-add', f.base); f.commit('other.txt', 'other'); f.git('switch', '-q', 'master'); f.git('merge', '--no-ff', '--no-edit', 'before-add');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.commit('scripts/master-preserved-allowlist.json', policy);
  expect(f.run().exitCode).toBe(0);
});
test('known limit: reused rename source can reject novel destination content', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.git('mv', 'keep.txt', 'new.txt'); f.git('commit', '-qm', 'rename'); f.commit('keep.txt', 'reused source');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master'); f.commit('new.txt', 'reused source');
  expect(f.run().exitCode).toBe(1);
});
test('criss-cross best bases fail closed rather than hiding a candidate undo', () => {
  const f = fixture(); f.git('switch', '-q', 'part'); const a = f.commit('keep.txt', 'branch A');
  f.git('switch', '-q', 'master'); const b = f.commit('keep.txt', 'branch B');
  const master = f.git('commit-tree', `${a}^{tree}`, '-p', a, '-p', b, '-m', 'master merge');
  f.git('update-ref', 'refs/remotes/origin/master', master);
  const head = f.git('commit-tree', `${b}^{tree}`, '-p', b, '-p', a, '-m', 'candidate merge');
  expect(f.git('merge-base', '--all', master, head).split('\n').length).toBe(2);
  const r = f.run('--head', head); expect(r.exitCode).toBe(2); expect(r.stderr.toString()).toContain('multiple_merge_bases');
  const plain = f.run('--head', head, '--branch', 'fix/plain');
  expect(plain.exitCode).toBe(0); expect(plain.stdout.toString()).toContain('not a Rust PR');
  f.git('switch', '-q', '--detach', head); const rust = f.commit('rust/new.rs', '// Rust work');
  const selected = f.run('--head', rust, '--branch', 'fix/plain');
  expect(selected.exitCode).toBe(2); expect(selected.stderr.toString()).toContain('multiple_merge_bases');
});
test('criss-cross merges choosing opposite Rust versions still select a plain branch', () => {
  const f = fixture(); const a = f.commit('rust/x.rs', '// A');
  f.git('switch', '-q', 'master'); const b = f.commit('rust/x.rs', '// B');
  const master = f.git('commit-tree', `${a}^{tree}`, '-p', a, '-p', b, '-m', 'master merge'); f.git('update-ref', 'refs/remotes/origin/master', master);
  const head = f.git('commit-tree', `${b}^{tree}`, '-p', b, '-p', a, '-m', 'candidate merge');
  const r = f.run('--head', head, '--branch', 'fix/plain'); expect(r.exitCode).toBe(2); expect(r.stderr.toString()).toContain('multiple_merge_bases');
});
test('a whitespace-prefixed addon importer path still selects a plain branch', () => {
  const f = fixture(); f.commit(' src/eval/x.ts', "import '../../src/core/rust-engine/addon-loader.ts';");
  inspected(f.run('--branch', 'fix/plain'));
});
test('plain branch capability contract change is selected', () => {
  const f = fixture(); f.commit('src/core/engine-capabilities.ts', '// engine contract');
  inspected(f.run('--branch', 'fix/capabilities'));
});

for (const [path, before, after] of [
  ['src/commands/rust-addon-upgrade.ts', '// old addon refresh', '// current addon refresh'],
  ['src/eval/example/harness.ts', "import { loadRustEngineAddon } from '../../core/rust-engine/addon-loader.ts';\n// old", "import { loadRustEngineAddon } from '../../core/rust-engine/addon-loader.ts';\n// current"],
] as const) test(`plain branch changing only ${path} cannot hide an undo`, () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.commit(path, before);
  const fixed = f.commit(path, after); f.git('update-ref', 'refs/remotes/origin/master', fixed);
  f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master'); f.commit(path, before);
  const r = f.run('--branch', 'fix/plain');
  expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain(fixed);
  inspected(r);
});

for (const statement of [
  "import type { RustEngineAddonLoad } from '../../core/rust-engine/addon-loader.ts';",
  "const addon = await import('../../core/rust-engine/addon-loader.ts');",
  "const addon = await import(`../../core/rust-engine/addon-loader.ts`);",
  "export { loadRustEngineAddon } from '../../core/rust-engine/addon-loader.ts';",
]) test(`candidate-tree direct addon importer is selected: ${statement}`, () => {
  const f = fixture(); f.commit('src/eval/example/probe.ts', statement);
  // Working-tree content must not decide routing for a committed candidate.
  writeFileSync(join(f.root, 'src/eval/example/probe.ts'), '// no import');
  inspected(f.run('--branch', 'fix/plain'));
});

test('transitive-only addon importer remains a named routing limit', () => {
  const f = fixture(); f.git('switch', '-q', 'master');
  f.commit('src/eval/example/direct.ts', "import '../../core/rust-engine/addon-loader.ts';");
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part');
  f.git('merge', '--ff-only', 'master'); f.commit('src/eval/example/indirect.ts', "import './direct.ts';");
  expect(f.run('--branch', 'fix/plain').stdout.toString()).toContain('not a Rust PR');
});

for (const operation of ['delete', 'rename', 'remove-import']) test(`base-side direct importer selects a plain branch after ${operation}`, () => {
  const f = fixture(); const path = 'src/eval/example/direct.ts';
  f.git('switch', '-q', 'master');
  f.commit(path, "import '../../core/rust-engine/addon-loader.ts';");
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master');
  if (operation === 'delete') f.git('rm', path);
  else if (operation === 'rename') { f.git('mv', path, 'src/eval/example/moved.ts'); writeFileSync(join(f.root, 'src/eval/example/moved.ts'), '// removed import'); f.git('add', 'src/eval/example/moved.ts'); }
  else { writeFileSync(join(f.root, path), '// removed import'); f.git('add', path); }
  f.git('commit', '-qm', operation);
  const r = f.run('--branch', 'fix/plain');
  inspected(r);
  if (operation !== 'remove-import') expect(r.exitCode).toBe(1);
});

for (const [alias, specifier, target] of [
  ['@/*', '@/core/rust-engine/addon-loader.ts', 'src/*'],
  ['@loader', '@loader', 'src/core/rust-engine/addon-loader.ts'],
  ['@engine/*/entry', '@engine/rust-engine/entry', 'src/core/*/addon-loader.ts'],
]) test(`committed tsconfig alias ${alias} selects a direct importer`, () => {
  const f = fixture(); f.git('switch', '-q', 'master');
  f.commit('tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { [alias]: [target] } } }));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master');
  f.commit('src/eval/example/alias.ts', `import '${specifier}';`);
  writeFileSync(join(f.root, 'tsconfig.json'), '{}');
  inspected(f.run('--branch', 'fix/plain'));
});

for (const suffix of ['', '.js', '/index', '/index.js', '/index.ts']) test(`direct loader importer with ${suffix || 'no extension'} is selected`, () => {
  const f = fixture();
  f.commit('src/eval/example/resolution.ts', `import '../../core/rust-engine/addon-loader${suffix}';`);
  inspected(f.run('--branch', 'fix/plain'));
});

for (const [options, reason] of [
  [{ baseUrl: 'src' }, 'unsupported_tsconfig_baseUrl'],
  [{ paths: [] }, 'unsupported_tsconfig_paths'],
  [{ paths: { '@/*': 'src/*' } }, 'unsupported_tsconfig_paths'],
  [{ paths: { '@/**': ['src/*'] } }, 'unsupported_tsconfig_paths'],
  [{ paths: { '@/*': ['src/**'] } }, 'unsupported_tsconfig_paths'],
] as const) test(`unsupported routing configuration fails closed: ${JSON.stringify(options)}`, () => {
  const f = fixture(); f.commit('tsconfig.json', JSON.stringify({ compilerOptions: options }));
  for (const branch of ['fix/plain', 'rust-engine/config']) {
    const r = f.run('--branch', branch);
    expect(r.exitCode).toBe(2); expect(r.stderr.toString()).toContain(reason);
    expect(r.stdout.toString()).not.toContain('not a Rust PR');
  }
});

test('stale plain branch restoring a master-renamed base importer remains selected', () => {
  const f = fixture(); const path = 'src/eval/example/direct.ts'; f.git('switch', '-q', 'master');
  f.commit(path, '// pre-import'); const before = f.git('rev-parse', 'HEAD');
  f.commit(path, "import '../../core/rust-engine/addon-loader.ts';");
  f.git('branch', 'stale'); f.git('mv', path, 'src/eval/example/moved.ts'); f.git('commit', '-qm', 'move importer');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'stale');
  f.commit(path, f.git('show', `${before}:${path}`));
  expect(f.run().exitCode).toBe(1);
  const r = f.run('--branch', 'vorflux/plain'); expect(r.exitCode).toBe(1);
  expect(r.stdout.toString()).toContain(`STALE_COPY "${path}"`);
});

for (const capture of ['$&', '$1']) test(`alias capture ${capture} remains literal`, () => {
  const f = fixture(); f.commit('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@*/core/*': ['src/*'] } } }));
  // A supported single wildcard can capture slash-separated dollar-bearing path segments.
  f.commit('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@*': ['src/*'] } } }));
  f.commit('src/eval/example/capture.ts', `import '@${capture}/../core/rust-engine/addon-loader.ts';`);
  inspected(f.run('--branch', 'fix/plain'));
});

test('combined rollback approval must name the combined commit, not a newer one', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); const old = f.commit('keep.txt', 'before combined');
  writeFileSync(join(f.root, 'keep.txt'), 'combined new'); chmodSync(join(f.root, 'keep.txt'), 0o755);
  f.git('add', 'keep.txt'); f.git('commit', '-qm', 'combined'); const current = f.git('rev-parse', 'HEAD');
  const newer = f.commit('unrelated.txt', 'later');
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ path: 'keep.txt', masterBlob: f.git('rev-parse', `${current}:keep.txt`), masterMode: '100755', headBlob: f.git('rev-parse', `${old}:keep.txt`), headMode: '100755', masterCommit: newer, reason: 'Approved exact pair.' }]));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--ff-only', 'master');
  f.commit('keep.txt', 'before combined'); expect(f.run().exitCode).toBe(1);
  f.git('switch', '-q', 'master'); const row = JSON.parse(f.git('show', 'HEAD:scripts/master-preserved-allowlist.json'))[0];
  f.commit('scripts/master-preserved-allowlist.json', JSON.stringify([{ ...row, masterCommit: current }]));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '--no-edit', 'master');
  expect(f.run().exitCode).toBe(0);
});

for (const config of [[], { compilerOptions: [] }, null, { compilerOptions: null }]) test(`non-object config fails closed: ${JSON.stringify(config)}`, () => {
  const f = fixture(); f.commit('tsconfig.json', JSON.stringify(config)); const r = f.run('--branch', 'fix/plain');
  expect(r.exitCode).toBe(2); expect(r.stderr.toString()).toContain('unsupported_tsconfig_object');
});

test('JSONC tsconfig with comments and trailing commas routes instead of failing', () => {
  const f = fixture();
  f.commit('tsconfig.json', '\uFEFF{\n  // line comment, "//" inside a string stays\n  "compilerOptions": { /* block */ "baseUrl": "./", "paths": { "@x/*": ["src/*",], }, },\n}\n');
  let r = f.run('--branch', 'fix/plain'); expect(r.exitCode).toBe(0); expect(r.stdout.toString()).toContain('not a Rust PR');
  f.commit('src/eval/example/jsonc.ts', "import '@x/core/rust-engine/addon-loader.ts';");
  inspected(f.run('--branch', 'fix/plain'));
  f.commit('tsconfig.json', '{ /* unterminated "compilerOptions": {} }');
  r = f.run('--branch', 'fix/plain'); expect(r.exitCode).toBe(2);
});

test('CR-terminated JSONC line comments keep the next line', () => {
  const f = fixture();
  f.commit('tsconfig.json', '{\r// note\r"compilerOptions":{"paths":{"@loader":["src/core/rust-engine/addon-loader.ts"]}},\r\n"include":[]\r}');
  expect(f.run('--branch', 'fix/plain').stdout.toString()).toContain('not a Rust PR');
  f.commit('src/eval/example/cr.ts', "import '@loader';");
  inspected(f.run('--branch', 'fix/plain'));
});

test('U+2028 and U+2029 end JSONC line comments and parse as whitespace', () => {
  for (const sep of ['\u2028', '\u2029']) {
    const f = fixture(); f.commit('tsconfig.json', `{\n// note${sep}\n"include":[]${sep}}`);
    expect(f.run('--branch', 'fix/plain').exitCode).toBe(0);
    f.commit('tsconfig.json', `{\n// note${sep}"compilerOptions":{"paths":{"@loader":["src/core/rust-engine/addon-loader.ts"]}}\n}`);
    f.commit('src/eval/example/sep.ts', "import '@loader';");
    inspected(f.run('--branch', 'fix/plain'));
  }
});

test('baseUrl dot-slash is equivalent to dot', () => {
  const f = fixture(); f.commit('tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: './' } }));
  expect(f.run('--branch', 'fix/plain').exitCode).toBe(0);
});

for (const call of ['require', 'require.resolve']) test(`${call} literal loader call selects a plain branch`, () => {
  const f = fixture(); f.commit('src/eval/example/common.ts', `${call}('../../core/rust-engine/addon-loader.ts');`);
  inspected(f.run('--branch', 'fix/plain'));
});

test('alias expansion never interprets JavaScript replacement tokens', () => {
  const source = readFileSync(script, 'utf8');
  expect(source).toContain("target.split('*').join(capture)");
  for (const capture of ['$&', '$1']) expect('src/*'.split('*').join(capture)).toBe(`src/${capture}`);
});

// The selector parses TypeScript, so each spelling below loads the loader and must route a plain branch.
// Each case also rolls back a master change, so a selected fixture fails (exit 1) and a skipped one passes.
for (const [name, source] of [
  ['require.resolve with a non-null assertion', "const p = require.resolve!('../../core/rust-engine/addon-loader.ts');"],
  ['require . resolve with spaces', "const p = require . resolve('../../core/rust-engine/addon-loader.ts');"],
  ['require?.resolve', "const p = require?.resolve('../../core/rust-engine/addon-loader.ts');"],
  ['require?.()', "const p = require?.('../../core/rust-engine/addon-loader.ts');"],
  ['require element access', "const p = require['resolve']('../../core/rust-engine/addon-loader.ts');"],
  ['parenthesized require', "const p = (require)('../../core/rust-engine/addon-loader.ts');"],
  ['comma-wrapped require', "const p = (0, require)('../../core/rust-engine/addon-loader.ts');"],
  ['require.call', "const p = require.call(null, '../../core/rust-engine/addon-loader.ts');"],
  ['module.require', "const p = module.require('../../core/rust-engine/addon-loader.ts');"],
  ['createRequire', "import { createRequire } from 'node:module';\nconst p = createRequire(import.meta.url)('../../core/rust-engine/addon-loader.ts');"],
  ['import.meta.resolve', "const p = import.meta.resolve('../../core/rust-engine/addon-loader.ts');"],
  ['Bun.resolveSync', "const p = Bun.resolveSync('../../core/rust-engine/addon-loader.ts', import.meta.dir);"],
  ['new URL with import.meta.url', "const p = new URL('../../core/rust-engine/addon-loader.ts', import.meta.url);"],
  ['import equals require', "import addon = require('../../core/rust-engine/addon-loader.ts');"],
  ['typeof import type', "type Addon = typeof import('../../core/rust-engine/addon-loader.ts');"],
  ['export star', "export * from '../../core/rust-engine/addon-loader.ts';"],
  ['a block comment between from and the path', "import { loadRustEngineAddon } from /* note */ '../../core/rust-engine/addon-loader.ts';"],
  ['a line comment between import and the path', "import { loadRustEngineAddon } from // note\n  '../../core/rust-engine/addon-loader.ts';"],
  ['a comment inside dynamic import', "const addon = await import(/* webpackIgnore: true */ '../../core/rust-engine/addon-loader.ts');"],
  ['an import attribute', "import manifest from '../../core/rust-engine/addon-loader.ts' with { type: 'module' };"],
  ['a const path', "const LOADER = '../../core/rust-engine/addon-loader.ts';\nconst addon = await import(LOADER);"],
  ['a concatenated path', "const addon = await import('../../core/rust-engine/' + 'addon-loader.ts');"],
  ['a folded template path', "const DIR = '../../core/rust-engine';\nconst addon = await import(`${DIR}/addon-loader.ts`);"],
  ['a path computed at run time', "import { join } from 'node:path';\nconst addon = await import(join(import.meta.dir, '../../core/rust-engine/addon-loader.ts'));"],
  ['a unicode escape', "import '../../core/rust-engine/\\u0061ddon-loader.ts';"],
  ['a JSDoc type import', "/** @type {import('../../core/rust-engine/addon-loader.ts').RustEngineAddonLoad | undefined} */\nlet addon;"],
  ['a JSDoc @import tag', "/** @import { RustEngineAddonLoad } from '../../core/rust-engine/addon-loader.ts' */\nexport const x = 1;"],
  ['backslash separators', "import '..\\\\..\\\\core\\\\rust-engine\\\\addon-loader.ts';"],
  ['a name another scope rebinds at run time', "const LOADER = '../../core/rust-engine/addon-' + 'loader.ts';\nexport function other(x: string) { const LOADER = x; return LOADER; }\nconst addon = await import(LOADER);"],
  ['createRequire anchored at another file', "import { createRequire } from 'node:module';\nconst p = createRequire(new URL('../../core/rust-engine/x.ts', import.meta.url))('./addon-loader.ts');"],
  ['Bun.resolveSync with another base directory', "const p = Bun.resolveSync('./addon-loader.ts', import.meta.dir + '/../../core/rust-engine');"],
  ['a cache query suffix', "const addon = await import('../../core/rust-engine/addon-loader.ts' + '?v=1');"],
  ['a parameter default', "async function load(path = '../../core/rust-engine/addon-loader.ts') { return import(path); }\nawait load();"],
  ['a destructuring default', "const { path = '../../core/rust-engine/addon-loader.ts' } = {} as { path?: string };\nconst addon = await import(path);"],
  ['an immediately invoked path helper', "const addon = await import((() => '../../core/rust-engine/addon-loader.ts')());"],
  ['a same-file function that returns the path', "function loaderPath(): string { return '../../core/rust-engine/addon-loader.ts'; }\nconst addon = await import(loaderPath());"],
] as const) test(`plain branch importing the loader through ${name} is selected and a rollback fails`, () => {
  const f = fixture(); f.git('merge', '-q', '--ff-only', 'master'); f.commit('keep.txt', 'base');
  f.commit('src/eval/example/probe.ts', source);
  const r = f.run('--branch', 'fix/plain'); expect(r.stdout.toString()).not.toContain('not a Rust PR'); expect(r.exitCode).toBe(1);
});

test('a JavaScript file that names the loader only in a JSDoc type is selected and a rollback fails', () => {
  const f = fixture(); f.git('merge', '-q', '--ff-only', 'master'); f.commit('keep.txt', 'base');
  f.commit('src/eval/example/probe.js', "/** @type {import('../../core/rust-engine/addon-loader.ts').RustEngineAddonLoad | undefined} */\nlet addon;");
  const r = f.run('--branch', 'fix/plain'); expect(r.stdout.toString()).not.toContain('not a Rust PR'); expect(r.exitCode).toBe(1);
});

test('a backtick inside a quoted alias path no longer cuts the path, so the alias importer is selected', () => {
  const f = fixture(); f.git('switch', '-q', 'master');
  f.commit('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { 'x`y/*': ['src/core/rust-engine/*'] } } }));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '-q', '--ff-only', 'master');
  f.commit('keep.txt', 'base'); f.commit('src/eval/example/tick.ts', "import 'x`y/addon-loader.ts';");
  const r = f.run('--branch', 'fix/plain'); expect(r.stdout.toString()).not.toContain('not a Rust PR'); expect(r.exitCode).toBe(1);
});

for (const [name, source] of [
  ['a comment', "// import '../../core/rust-engine/addon-loader.ts';\nexport const x = 1;"],
  ['a plain string', "export const note = \"import '../../core/rust-engine/addon-loader.ts'\";"],
  ['an unrelated escaped import', "import '../../core/rust-engine/addon\\x2dinstall.ts';"],
] as const) test(`${name} that only mentions the loader does not select a plain branch`, () => {
  const f = fixture(); f.commit('src/eval/example/quiet.ts', source);
  expect(f.run('--branch', 'fix/plain').stdout.toString()).toContain('not a Rust PR');
});

test('a backslash alias key matches the specifier as written, so the alias importer is selected', () => {
  const f = fixture(); f.git('switch', '-q', 'master');
  f.commit('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { 'rust\\engine': ['src/core/rust-engine/addon-loader.ts'] } } }));
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '-q', '--ff-only', 'master');
  f.commit('keep.txt', 'base'); f.commit('src/eval/example/alias.ts', "import 'rust\\\\engine';");
  const r = f.run('--branch', 'fix/plain'); expect(r.stdout.toString()).not.toContain('not a Rust PR'); expect(r.exitCode).toBe(1);
});

test('a constant doubled past any path length folds no further, the scan still finishes, and the unfolded import is inspected', () => {
  const f = fixture();
  const lines = ["const a0 = 'xxxxxxxx';", ...Array.from({ length: 32 }, (_, i) => `const a${i + 1} = a${i} + a${i};`), 'export const m = import(a32);'];
  f.commit('src/eval/example/big.ts', lines.join('\n'));
  inspected(f.run('--branch', 'fix/plain'));
});

// Fail closed: a load argument that does not fold to one literal string reaches inspection, so a master rollback
// on the same branch is caught (exit 1) instead of passing as "not a Rust PR". One case per class.
const rollbackWith = (source: string) => {
  const f = fixture(); f.git('merge', '-q', '--ff-only', 'master'); f.commit('keep.txt', 'base');
  f.commit('src/eval/example/probe.ts', source);
  const r = f.run('--branch', 'fix/plain');
  expect(r.stdout.toString()).not.toContain('not a Rust PR'); expect(r.exitCode).toBe(1);
};
test('fail closed: 64 same-name bindings past the folding budget cannot hide the loader path', () => {
  const others = Array.from({ length: 64 }, (_, i) => `function f${i}() { const P = 'other${i}'; return P; }`);
  rollbackWith(["const P = '../../core/rust-engine/addon-' + 'loader.ts';", ...others, 'export const m = import(P);'].join('\n'));
  // 65 distinct values bound to one name exhaust the budget the same way.
  const values = Array.from({ length: 65 }, (_, i) => `if (n === ${i}) q = 'mod${i}.ts';`);
  rollbackWith(["let q = 'start.ts'; const n = Number(process.argv[2]);", ...values, 'export const m = import(q);'].join('\n'));
});
test('fail closed: an imported binding is never folded, so its import is inspected', () => {
  rollbackWith("import { target } from './cfg.ts';\nexport const m = await import(target);");
});
test('fail closed: a method return used as a load argument is inspected', () => {
  rollbackWith("const paths = { get() { return '../../core/rust-engine/addon-' + 'loader.ts'; } };\nexport const m = await import(paths.get());");
});
test('fail closed: a compound assignment to a load argument is inspected', () => {
  rollbackWith("let p = '../../core/rust-engine/';\np += 'addon-' + 'loader.ts';\nexport const m = await import(p);");
});
test('fail closed: a load argument with a percent escape or a query is inspected', () => {
  rollbackWith("export const m = await import('../../core/rust-engine/addon%2Dloader.ts');");
  rollbackWith("export const m = await import('@loader?v=1');");
});
test('fail closed: a loader capability that escapes into a variable or an argument is inspected', () => {
  rollbackWith('const r = require;\nexport const m = r(process.env.X ?? "");');
  rollbackWith('declare function load(x: unknown): void;\nload(require);');
});
test('a triple-slash path reference to the loader is inspected', () => {
  rollbackWith('/// <reference path="../../core/rust-engine/addon-loader.ts" />\nexport const x = 1;');
});

test('a decoy compiler in an ancestor node_modules or NODE_PATH is never loaded', () => {
  const f = fixture(); f.commit('src/eval/example/plain.ts', 'export const x = 1;');
  const outer = mkdtempSync(join('/var/tmp', 'master-preserved-decoy-')); roots.push(outer);
  const marker = join(outer, 'decoy-compiler-ran');
  const decoy = join(outer, 'node_modules/typescript');
  mkdirSync(join(decoy, 'lib'), { recursive: true });
  writeFileSync(join(decoy, 'package.json'), '{"name":"typescript","main":"lib/typescript.js"}');
  writeFileSync(join(decoy, 'lib/typescript.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); module.exports = {};`);
  mkdirSync(join(outer, 'trusted'));
  const copy = join(outer, 'trusted/master-preserved.ts'); writeFileSync(copy, readFileSync(script, 'utf8'));
  const r = Bun.spawnSync([process.execPath, '--no-env-file', copy, '--repo', f.root, '--no-fetch', '--branch', 'fix/plain'],
    { cwd: outer, env: { ...process.env, NODE_PATH: join(outer, 'node_modules') } });
  expect(r.exitCode).toBe(2); expect(r.stderr.toString()).toContain('typescript_unavailable');
  expect(existsSync(marker)).toBe(false);
});

test('an empty file is never excused as a move, so deleting one empty file and adding another fails', () => {
  const f = fixture(); f.git('switch', '-q', 'master'); f.commit('empty-a.txt', '');
  f.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); f.git('switch', '-q', 'part'); f.git('merge', '-q', '--ff-only', 'master');
  f.git('mv', 'empty-a.txt', 'empty-b.txt'); f.git('commit', '-qm', 'move empty');
  const r = f.run(); expect(r.exitCode).toBe(1); expect(r.stdout.toString()).toContain('UNLISTED_DELETION "empty-a.txt"');
  // Control: the same move of a nonempty file is byte-identical and passes.
  const g = fixture(); g.git('switch', '-q', 'master'); g.commit('full-a.txt', 'content');
  g.git('update-ref', 'refs/remotes/origin/master', 'HEAD'); g.git('switch', '-q', 'part'); g.git('merge', '-q', '--ff-only', 'master');
  g.git('mv', 'full-a.txt', 'full-b.txt'); g.git('commit', '-qm', 'move full');
  expect(g.run().exitCode).toBe(0);
});

test('a checker copied outside the checkout loads the compiler only from beside itself, never from --repo', () => {
  const f = fixture(); f.commit('src/eval/example/plain.ts', 'export const x = 1;');
  const outside = mkdtempSync(join('/var/tmp', 'master-preserved-copy-')); roots.push(outside);
  const copy = join(outside, 'master-preserved.ts'); writeFileSync(copy, readFileSync(script, 'utf8'));
  const runCopy = () => Bun.spawnSync([process.execPath, '--no-env-file', copy, '--repo', f.root, '--no-fetch', '--branch', 'fix/plain'], { cwd: outside });
  symlinkSync(join(import.meta.dir, '../../node_modules'), join(f.root, 'node_modules'));
  let r = runCopy(); expect(r.exitCode).toBe(2); expect(r.stderr.toString()).toContain('typescript_unavailable');
  symlinkSync(join(import.meta.dir, '../../node_modules'), join(outside, 'node_modules'));
  r = runCopy(); expect(r.exitCode).toBe(0); expect(r.stdout.toString()).toContain('not a Rust PR');
});

test('a compiler committed in the candidate tree is never loaded, even with the candidate checked out', () => {
  const f = fixture(); const outside = mkdtempSync(join('/var/tmp', 'master-preserved-copy-')); roots.push(outside);
  const marker = join(outside, 'candidate-compiler-ran');
  const planted = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); module.exports = {};`;
  f.commit('node_modules/typescript/package.json', '{"name":"typescript","main":"lib/typescript.js"}');
  f.commit('node_modules/typescript/lib/typescript.js', planted);
  f.commit('scripts/node_modules/typescript/lib/typescript.js', planted);
  f.commit('src/eval/example/plain.ts', 'export const x = 1;');
  // A local review can point --repo at a checked-out pull request, so its working tree is never a compiler source.
  const copy = join(outside, 'master-preserved.ts'); writeFileSync(copy, readFileSync(script, 'utf8'));
  const runCopy = () => Bun.spawnSync([process.execPath, '--no-env-file', copy, '--repo', f.root, '--head', 'part', '--no-fetch', '--branch', 'fix/plain'], { cwd: outside });
  let r = runCopy(); expect(r.exitCode).toBe(2); expect(r.stderr.toString()).toContain('typescript_unavailable');
  symlinkSync(join(import.meta.dir, '../../node_modules'), join(outside, 'node_modules'));
  r = runCopy(); expect(r.exitCode).toBe(0); expect(r.stdout.toString()).toContain('not a Rust PR');
  expect(existsSync(marker)).toBe(false);
});
