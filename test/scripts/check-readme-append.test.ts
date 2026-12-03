/**
 * check:readme-append (scripts/check-readme-append.ts): feature PRs cannot
 * append lines to README.md without an explicit opt-in (a branch-new or
 * branch-modified changelog.d marker or the readme-edit PR label). In-place
 * fixes and trims pass without an override. Fixtures are throwaway git repos.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lineCount, main, parseLabels } from '../../scripts/check-readme-append.ts';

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

describe('check:readme-append', () => {
  test('lineCount counts newline-terminated and non-terminated strings accurately', () => {
    expect(lineCount('')).toBe(0);
    expect(lineCount('a\n')).toBe(1);
    expect(lineCount('a\nb\n')).toBe(2);
    expect(lineCount('a\nb')).toBe(2);
    expect(lineCount('a\r\nb\r\n')).toBe(2);
  });

  test('parseLabels handles JSON arrays and comma-separated lists', () => {
    expect(parseLabels('["readme-edit","documentation"]')).toEqual(['readme-edit', 'documentation']);
    expect(parseLabels('readme-edit, enhancement')).toEqual(['readme-edit', 'enhancement']);
    expect(parseLabels('')).toEqual([]);
    expect(parseLabels(undefined)).toEqual([]);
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

  test('branch-added changelog.d fragment with non-empty readme-edit marker allows growth', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'README.md'), BASE_README + 'Intentional line.\n');
    writeFileSync(
      join(dir, 'changelog.d', 'intentional-readme.md'),
      '**Refresh README intro.**\n\n<!-- readme-edit: intentional docs refresh -->\n',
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

  test('readme-edit PR label via GBRAIN_PR_LABELS or GITHUB_EVENT_PATH allows growth, while unrelated labels do not', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'README.md'), BASE_README + 'Intentional line.\n');

    expect(runGuard(dir, { GBRAIN_PR_LABELS: '["documentation","enhancement"]' }).code).toBe(1);

    const viaEnv = runGuard(dir, { GBRAIN_PR_LABELS: '["readme-edit"]' });
    expect(viaEnv.code).toBe(0);
    expect(viaEnv.out).toContain("allowed by PR label 'readme-edit'");

    const eventFile = join(dir, 'event.json');
    writeFileSync(eventFile, JSON.stringify({ pull_request: { labels: [{ name: 'readme-edit' }] } }));
    const viaEvent = runGuard(dir, { GITHUB_EVENT_PATH: eventFile });
    expect(viaEvent.code).toBe(0);
    expect(viaEvent.out).toContain("allowed by PR label 'readme-edit'");
  });

  test('branch behind origin/master does not false-fail when origin/master shrank README.md', () => {
    const dir = initRepo();
    // Feature branch touches src/ only, never README.md.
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

  test('CLI entrypoint exits 0 on unchanged repo and 1 on appended README', () => {
    const dir = initRepo();
    const scriptPath = join(import.meta.dir, '../../scripts/check-readme-append.ts');
    const ok = spawnSync('bun', [scriptPath], { cwd: dir, encoding: 'utf8' });
    expect(ok.status).toBe(0);

    writeFileSync(join(dir, 'README.md'), BASE_README + 'Appended via CLI test.\n');
    const fail = spawnSync('bun', [scriptPath], { cwd: dir, encoding: 'utf8' });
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

      const childEnv = {
        ...process.env,
        CI: 'true',
        GBRAIN_README_FETCH_TIMEOUT_S: '10',
        GBRAIN_SURFACE_FETCH_TIMEOUT_S: '10',
      };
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
