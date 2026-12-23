/**
 * check:readme-append (scripts/check-readme-append.ts) and shared shallow-clone
 * fetch serialization (scripts/lib/git-merge-base.ts): feature PRs cannot
 * append lines to README.md without an explicit opt-in (a branch-new or
 * branch-modified changelog.d marker). In-place fixes and trims pass without
 * an override. Fixtures are throwaway git repos.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lineCount, main, README_EDIT_MARKER } from '../../scripts/check-readme-append.ts';
import { resolveMergeBase, withShallowFetchLock } from '../../scripts/lib/git-merge-base.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const BASE_README = [
  '# GBrain',
  '',
  'Shared, cited memory over plain Markdown.',
  '',
  '## Quickstart',
  'gbrain search "pricing"',
  '',
].join('\n');

function initRepo(readme = BASE_README): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-readme-append-'));
  dirs.push(dir);
  git(dir, 'init', '-q', '-b', 'master');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  writeFileSync(join(dir, 'README.md'), readme);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'index.ts'), 'export const ok = true;\n');
  mkdirSync(join(dir, 'changelog.d'), { recursive: true });
  writeFileSync(join(dir, 'changelog.d', 'README.md'), '# changelog.d\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'master');
  git(dir, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'feature-branch');
  return dir;
}

function runGuard(dir: string, env: Record<string, string> = {}): { code: number; out: string } {
  const lines: string[] = [];
  const code = main({ cwd: dir, env, log: (line) => lines.push(line) });
  return { code, out: lines.join('\n') };
}

function cleanCliEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return {
    ...process.env,
    CI: '',
    GBRAIN_README_BASE_REF: '',
    GBRAIN_README_FETCH_TIMEOUT_S: '',
    GBRAIN_SURFACE_BASE_REF: '',
    GBRAIN_SURFACE_FETCH_TIMEOUT_S: '',
    GITHUB_EVENT_PATH: '',
    GBRAIN_PR_LABELS: '',
    ...extra,
  };
}

describe('check:readme-append', () => {
  test('lineCount counts newline-terminated and non-terminated strings accurately', () => {
    expect(lineCount('')).toBe(0);
    expect(lineCount('a\n')).toBe(1);
    expect(lineCount('a\nb\n')).toBe(2);
    expect(lineCount('a\nb')).toBe(2);
    expect(lineCount('a\r\nb\r\n')).toBe(2);
  });

  test('README_EDIT_MARKER accepts issue refs and Unicode reasons, rejects blank or punctuation-only markers', () => {
    expect(README_EDIT_MARKER.test('<!-- readme-edit: #123 documents the new install -->')).toBe(true);
    expect(README_EDIT_MARKER.test('<!-- readme-edit: 日本語の説明 -->')).toBe(true);
    expect(README_EDIT_MARKER.test('<!-- readme-edit: update quickstart -->')).toBe(true);
    expect(README_EDIT_MARKER.test('<!-- readme-edit: -->')).toBe(false);
    expect(README_EDIT_MARKER.test('<!-- readme-edit:   -->')).toBe(false);
    expect(README_EDIT_MARKER.test('<!-- readme-edit: --- -->')).toBe(false);
    expect(README_EDIT_MARKER.test('<!-- readme-edit: --> trailing text')).toBe(false);
  });

  test('feature PR that does not touch README.md passes', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'src', 'index.ts'), 'export const ok = false;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'feature change');
    const r = runGuard(dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain('ok');
  });

  test('in-place README edit (same line count) and trim (fewer lines) pass without override', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'README.md'), BASE_README.replace('"pricing"', '"roadmap"'));
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-q', '-m', 'in-place update');
    expect(runGuard(dir).code).toBe(0);

    const trimmed = BASE_README.split('\n').slice(0, -2).join('\n') + '\n';
    writeFileSync(join(dir, 'README.md'), trimmed);
    const r = runGuard(dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain('net -1');
  });

  test('feature PR appending lines to README.md fails with actionable message', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'src', 'index.ts'), 'export const feature = 1;\n');
    writeFileSync(join(dir, 'README.md'), BASE_README + '\n## New Feature\n- Look at this feature.\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'add feature and append readme');
    const r = runGuard(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: README.md grew by +3 line(s)');
    expect(r.out).toContain('feature PRs must not append lines to README.md');
    expect(r.out).toContain('<!-- readme-edit: <reason> -->');
  });

  test('uncommitted lines appended to README.md also fail', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'README.md'), BASE_README + 'Extra trailing line.\n');
    const r = runGuard(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain('grew by +1 line(s)');
  });

  test('branch-added changelog.d fragment with non-empty readme-edit marker (including #issue ref) allows growth', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'README.md'), BASE_README + 'Intentional line.\n');
    writeFileSync(
      join(dir, 'changelog.d', 'intentional-readme.md'),
      '**Refresh README intro.**\n\n<!-- readme-edit: #123 intentional docs refresh -->\n',
    );
    const r = runGuard(dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain('allowed by changelog.d/intentional-readme.md');
  });

  test('empty readme-edit marker without a reason is refused', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'README.md'), BASE_README + 'Sneaky line.\n');
    writeFileSync(
      join(dir, 'changelog.d', 'empty-marker.md'),
      '**Feature.**\n\n<!-- readme-edit:   -->\n<!-- readme-edit: --- -->\n',
    );
    const r = runGuard(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: README.md grew by +1 line(s)');
  });

  test('inherited readme-edit marker already on merge base does not exempt a later PR', () => {
    const dir = initRepo();
    git(dir, 'checkout', '-q', 'master');
    writeFileSync(
      join(dir, 'changelog.d', 'prior-pr.md'),
      '**Earlier README update.**\n\n<!-- readme-edit: earlier PR refresh -->\n',
    );
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'prior PR on master');
    git(dir, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'later-feature');
    writeFileSync(join(dir, 'src', 'index.ts'), 'export const later = true;\n');
    writeFileSync(join(dir, 'README.md'), BASE_README + 'Appended on later PR.\n');
    const r = runGuard(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: README.md grew by +1 line(s)');
  });

  test('partial clone: unreadable base blob for an inherited fragment fails closed in CI and does not bypass guard', () => {
    const origin = initRepo();
    git(origin, 'config', 'uploadpack.allowFilter', 'true');
    git(origin, 'checkout', '-q', 'master');
    writeFileSync(
      join(origin, 'changelog.d', 'prior-pr.md'),
      '**Earlier README update.**\n\n<!-- readme-edit: earlier PR refresh -->\n',
    );
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'prior PR with marker on master');
    git(origin, 'checkout', '-q', '-b', 'later-branch');
    // Modify prior-pr.md on later-branch so checkout fetches later-branch's blob, NOT master's blob,
    // while README.md stays identical to master so base:README.md IS cached locally.
    writeFileSync(
      join(origin, 'changelog.d', 'prior-pr.md'),
      '**Earlier README update (edited).**\n\n<!-- readme-edit: earlier PR refresh -->\n',
    );
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'touch inherited fragment');

    // Clone with --filter=blob:none and then sever origin so lazy blob fetch of master:changelog.d/prior-pr.md fails.
    const partial = mkdtempSync(join(tmpdir(), 'gbrain-readme-partial-'));
    dirs.push(partial);
    git(partial, 'clone', '-q', '--filter=blob:none', '--branch', 'later-branch', `file://${origin}`, '.');
    git(partial, 'fetch', '-q', '--no-tags', '--filter=blob:none', 'origin', '+refs/heads/master:refs/remotes/origin/master');
    git(partial, 'remote', 'set-url', 'origin', 'file:///nonexistent-remote-path');
    writeFileSync(join(partial, 'README.md'), BASE_README + 'Appended on partial clone.\n');

    // Confirm base:README.md is readable while base:changelog.d/prior-pr.md is genuinely missing.
    expect(spawnSync('git', ['show', 'origin/master:README.md'], { cwd: partial, encoding: 'utf8' }).status).toBe(0);
    expect(spawnSync('git', ['show', 'origin/master:changelog.d/prior-pr.md'], { cwd: partial, encoding: 'utf8' }).status).not.toBe(0);

    const rCi = runGuard(partial, { CI: 'true' });
    expect(rCi.code).toBe(1);
    expect(rCi.out).toContain('cannot read');
    expect(rCi.out).toContain('changelog.d/prior-pr.md');

    const rLocal = runGuard(partial);
    expect(rLocal.code).toBe(1);
    expect(rLocal.out).toContain('FAIL: README.md grew by +1 line(s)');
  });

  test('branch behind origin/master does not false-fail when origin/master shrank README.md', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'src', 'index.ts'), 'export const untouchedReadme = 1;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'feature commit');

    // Meanwhile master trims README.md by 2 lines.
    git(dir, 'checkout', '-q', 'master');
    writeFileSync(join(dir, 'README.md'), '# GBrain\n\nShorter.\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-q', '-m', 'trim readme on master');
    git(dir, 'update-ref', 'refs/remotes/origin/master', 'HEAD');

    git(dir, 'checkout', '-q', 'feature-branch');
    const r = runGuard(dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain('unchanged since merge base');
  });

  test('missing README.md fails', () => {
    const dir = initRepo();
    unlinkSync(join(dir, 'README.md'));
    const r = runGuard(dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain('README.md is missing');
  });

  test('missing base ref fails under CI and skips locally with GBRAIN_CHECK_SKIPPED', () => {
    const dir = initRepo();
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/master');
    expect(runGuard(dir, { CI: 'true' }).code).toBe(1);
    const local = runGuard(dir);
    expect(local.code).toBe(0);
    expect(local.out).toContain('GBRAIN_CHECK_SKIPPED');
  });

  test('CLI entrypoint exits 0 on unchanged repo and 1 on appended README with isolated env', () => {
    const dir = initRepo();
    const scriptPath = join(import.meta.dir, '../../scripts/check-readme-append.ts');
    const ok = spawnSync('bun', [scriptPath], { cwd: dir, env: cleanCliEnv(), encoding: 'utf8' });
    expect(ok.status).toBe(0);

    writeFileSync(join(dir, 'README.md'), BASE_README + 'Appended via CLI test.\n');
    const fail = spawnSync('bun', [scriptPath], { cwd: dir, env: cleanCliEnv(), encoding: 'utf8' });
    expect(fail.status).toBe(1);
    expect(fail.stdout).toContain('FAIL: README.md grew by +1 line(s)');
  });

  test('shallow clone: merge-commit HEAD with origin/master as parent resolves without fetch', () => {
    const origin = initRepo();
    git(origin, 'checkout', '-q', 'master');
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(origin, 'src', `m${i}.ts`), `export const m = ${i};\n`);
      git(origin, 'add', '-A');
      git(origin, 'commit', '-q', '-m', `master ${i}`);
    }
    git(origin, 'checkout', '-q', '-b', 'pr-branch', 'HEAD~2');
    writeFileSync(join(origin, 'src', 'feat.ts'), 'export const feat = 1;\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'feat');
    git(origin, 'merge', '-q', '--no-edit', 'master');

    const shallow = mkdtempSync(join(tmpdir(), 'gbrain-readme-shallow-merge-'));
    dirs.push(shallow);
    git(shallow, 'clone', '-q', '--depth=1', '--branch', 'pr-branch', `file://${origin}`, '.');
    git(shallow, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', '+refs/heads/master:refs/remotes/origin/master');
    // Remove origin URL so any network fetch would fail — proves parent shortcut skips fetch.
    git(shallow, 'remote', 'set-url', 'origin', 'file:///nonexistent-remote-path');

    writeFileSync(join(shallow, 'README.md'), BASE_README + 'Appended on shallow merge.\n');
    const fail = runGuard(shallow, { CI: 'true', GBRAIN_README_FETCH_TIMEOUT_S: '5' });
    expect(fail.code).toBe(1);
    expect(fail.out).toContain('FAIL: README.md grew by +1 line(s)');
  });

  test('shallow clone: commit message body containing "parent <origin/master-sha>" does not spoof merge-base', () => {
    const origin = initRepo();
    git(origin, 'checkout', '-q', 'master');
    writeFileSync(join(origin, 'src', 'm1.ts'), 'export const m = 1;\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'base commit');
    git(origin, 'checkout', '-q', '-b', 'spoof-branch');
    writeFileSync(join(origin, 'src', 'b1.ts'), 'export const b = 1;\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'branch commit 1');

    // Advance master with a much larger README.md, then try to spoof master's SHA in branch commit message.
    git(origin, 'checkout', '-q', 'master');
    writeFileSync(join(origin, 'README.md'), BASE_README + 'M1\nM2\nM3\nM4\nM5\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'master grew readme');
    const masterTip = git(origin, 'rev-parse', 'HEAD').trim();

    git(origin, 'checkout', '-q', 'spoof-branch');
    writeFileSync(join(origin, 'README.md'), BASE_README + 'Appended on spoof branch.\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', `spoof body\n\nparent ${masterTip}`);

    const shallow = mkdtempSync(join(tmpdir(), 'gbrain-readme-shallow-spoof-'));
    dirs.push(shallow);
    git(shallow, 'clone', '-q', '--depth=1', '--branch', 'spoof-branch', `file://${origin}`, '.');
    git(shallow, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', '+refs/heads/master:refs/remotes/origin/master');

    // If commit message body were parsed as parent header, base would falsely be masterTip (+5 lines) and branch (+1 line) would pass.
    // Parsing %P strictly deepens to the real merge base (BASE_README) and catches the +1 line append!
    const fail = runGuard(shallow, { CI: 'true', GBRAIN_README_FETCH_TIMEOUT_S: '5' });
    expect(fail.code).toBe(1);
    expect(fail.out).toContain('FAIL: README.md grew by +1 line(s)');
  });

  test('shallow clone: a merge commit that origin has replaced since resolves through its parents', () => {
    const origin = initRepo();
    git(origin, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
    const commitOn = (branch: string, file: string, text: string) => {
      git(origin, 'checkout', '-q', branch);
      writeFileSync(join(origin, file), text);
      git(origin, 'add', '-A');
      git(origin, 'commit', '-q', '-m', `${branch} ${file}`);
    };
    commitOn('feature-branch', 'src/f1.ts', 'export const f = 1;\n');
    commitOn('feature-branch', 'README.md', BASE_README + 'Appended on a branch.\n');
    commitOn('master', 'src/m1.ts', 'export const m = 1;\n');
    const testedMaster = git(origin, 'rev-parse', 'master').trim();
    git(origin, 'checkout', '-q', '--detach', 'master');
    git(origin, 'merge', '-q', '--no-ff', '-m', 'pull request merge', 'feature-branch');
    const merge = git(origin, 'rev-parse', 'HEAD').trim();
    git(origin, 'update-ref', 'refs/pull/1/merge', merge);
    commitOn('master', 'README.md', BASE_README + 'M1\nM2\nM3\n');

    const shallow = mkdtempSync(join(tmpdir(), 'gbrain-readme-shallow-replaced-'));
    dirs.push(shallow);
    git(shallow, 'init', '-q');
    // Protocol 2 serves any commit from a local origin; 0 refuses one that no ref leads to.
    git(shallow, 'config', 'protocol.version', '0');
    git(shallow, 'remote', 'add', 'origin', `file://${origin}`);
    git(shallow, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', merge);
    git(shallow, 'checkout', '-q', '--detach', merge);
    git(origin, 'update-ref', '-d', 'refs/pull/1/merge');
    git(shallow, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', '+refs/heads/master:refs/remotes/origin/master');

    expect(resolveMergeBase({ root: shallow, ref: 'origin/master', timeoutSeconds: 10 })).toEqual({ ok: true, base: testedMaster });
    // A second guard on the same clone resolves without fetching again.
    git(shallow, 'remote', 'set-url', 'origin', 'file:///nonexistent-remote-path');
    const fail = runGuard(shallow, { CI: 'true', GBRAIN_README_FETCH_TIMEOUT_S: '5' });
    expect(fail.code).toBe(1);
    expect(fail.out).toContain('FAIL: README.md grew by +1 line(s)');
  });

  test('shallow clone: a merge commit that master already contains is its own merge base', () => {
    const origin = initRepo();
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'on the branch');
    git(origin, 'checkout', '-q', 'master');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'on master');
    git(origin, 'merge', '-q', '--no-ff', '-m', 'merge kept on master', 'feature-branch');
    const merge = git(origin, 'rev-parse', 'HEAD').trim();
    git(origin, 'branch', 'tested', merge);
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'later 1');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'later 2');

    const shallow = mkdtempSync(join(tmpdir(), 'gbrain-readme-shallow-contained-'));
    dirs.push(shallow);
    git(shallow, 'clone', '-q', '--depth=1', '--branch', 'tested', `file://${origin}`, '.');
    git(shallow, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', '+refs/heads/master:refs/remotes/origin/master');

    expect(resolveMergeBase({ root: shallow, ref: 'origin/master', timeoutSeconds: 10 })).toEqual({ ok: true, base: merge });
  });

  test('withShallowFetchLock protects a live owner regardless of mtime and reclaims a dead owner safely', () => {
    const dir = initRepo();
    const lockDir = join(dir, '.git', 'gbrain-deepen.lock');
    mkdirSync(lockDir, { recursive: true });
    const liveOwnerFile = join(lockDir, 'owner-live-test');
    writeFileSync(liveOwnerFile, `${process.pid}\n`, 'utf8');
    const oldTime = new Date(Date.now() - 600_000);
    utimesSync(liveOwnerFile, oldTime, oldTime);
    utimesSync(lockDir, oldTime, oldTime);

    // Live PID lock must NOT be stolen even with an ancient mtime.
    const blocked = withShallowFetchLock(dir, 1, () => 'should-not-run');
    expect(blocked.acquired).toBe(false);
    expect(existsSync(liveOwnerFile)).toBe(true);

    // Replace with a dead PID owner file and confirm atomic reclamation succeeds and cleans up afterward.
    unlinkSync(liveOwnerFile);
    writeFileSync(join(lockDir, 'owner-dead-test'), '99999999\n', 'utf8');
    const acquired = withShallowFetchLock(dir, 2, () => 'reclaimed');
    expect(acquired).toEqual({ acquired: true, value: 'reclaimed' });
    expect(existsSync(lockDir)).toBe(false);
  });

  test('shallow clone: branch off master deepens cleanly and concurrent check-public-surface + check-readme-append do not race on shallow.lock', async () => {
    const origin = initRepo();
    git(origin, 'checkout', '-q', 'master');
    for (let i = 1; i <= 5; i++) {
      writeFileSync(join(origin, 'src', `base${i}.ts`), `export const b = ${i};\n`);
      git(origin, 'add', '-A');
      git(origin, 'commit', '-q', '-m', `base ${i}`);
    }
    git(origin, 'checkout', '-q', '-b', 'deep-branch');
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(origin, 'src', `branch${i}.ts`), `export const f = ${i};\n`);
      git(origin, 'add', '-A');
      git(origin, 'commit', '-q', '-m', `branch ${i}`);
    }
    writeFileSync(join(origin, 'README.md'), BASE_README + 'Appended on shallow branch.\n');
    writeFileSync(
      join(origin, 'changelog.d', 'deep-branch.md'),
      '**Allow README growth.**\n\n<!-- readme-edit: shallow deepen test -->\n',
    );
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'append readme with opt-in');
    git(origin, 'checkout', '-q', 'master');
    writeFileSync(join(origin, 'src', 'later.ts'), 'export const later = 1;\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'master moved');

    const readmeScript = join(import.meta.dir, '../../scripts/check-readme-append.ts');
    const surfaceScript = join(import.meta.dir, '../../scripts/check-public-surface.ts');

    // Run 3 parallel iterations simulating verify's concurrent pool on a depth-1 clone.
    for (let iter = 0; iter < 3; iter++) {
      const shallow = mkdtempSync(join(tmpdir(), `gbrain-readme-shallow-race-${iter}-`));
      dirs.push(shallow);
      git(shallow, 'clone', '-q', '--depth=1', '--branch', 'deep-branch', `file://${origin}`, '.');
      git(shallow, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', '+refs/heads/master:refs/remotes/origin/master');

      const childEnv = cleanCliEnv({
        CI: 'true',
        GBRAIN_README_FETCH_TIMEOUT_S: '10',
        GBRAIN_SURFACE_FETCH_TIMEOUT_S: '10',
      });
      const p1 = Bun.spawn(['bun', readmeScript], { cwd: shallow, env: childEnv, stdout: 'pipe', stderr: 'pipe' });
      const p2 = Bun.spawn(['bun', surfaceScript], { cwd: shallow, env: childEnv, stdout: 'pipe', stderr: 'pipe' });
      const [c1, o1, e1, c2, o2, e2] = await Promise.all([
        p1.exited,
        new Response(p1.stdout).text(),
        new Response(p1.stderr).text(),
        p2.exited,
        new Response(p2.stdout).text(),
        new Response(p2.stderr).text(),
      ]);
      expect(c1, `readme-append iter ${iter}: ${o1}\n${e1}`).toBe(0);
      expect(o1).toContain('allowed by changelog.d/deep-branch.md');
      // Surface check must resolve merge-base (never fail with shallow.lock or no merge base).
      expect(o2 + e2).not.toContain('shallow.lock');
      expect(o2 + e2).not.toContain('no merge base');
      expect(c2, `public-surface iter ${iter}: ${o2}\n${e2}`).toBe(0);
    }
  });
});
