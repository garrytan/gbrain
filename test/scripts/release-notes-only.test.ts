/** scripts/release-notes-only.ts: which heads may land without the full suites (docs/ci-event-parity.md#release-notes-only). */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { landingDiff, unproven, type CheckRun } from '../../scripts/release-notes-only.ts';

let repo = '';
let home = '';
const git = (...args: string[]) => {
  const run = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
};
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const commit = (message: string) => {
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};
/** A branch from master with `change` applied, and its head. */
let branches = 0;
const branch = (change: () => void, from = 'master') => {
  git('checkout', '-q', '-b', `b${++branches}`, from);
  change();
  return commit('change');
};

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'gbrain-notes-only-'));
  home = mkdtempSync(join(tmpdir(), 'gbrain-notes-only-home-'));
  git('init', '-q', '-b', 'master');
  write('changelog.d/README.md', 'How fragments work.\n');
  write('changelog.d/old.md', '**An older note.**\n\nThe body of the older note, long enough to be seen as a rename.\n');
  write('behavior-changes.d/a.md', '---\nkind: fix\n---\nText.\n');
  write('src/a.ts', 'export const a = 1;\n');
  commit('base');
});
afterAll(() => [repo, home].forEach(dir => rmSync(dir, { recursive: true, force: true })));

describe('what landing would change', () => {
  test('added, edited and folded-away fragments are notes only', () => {
    const head = branch(() => {
      write('changelog.d/new.md', '**New.**\n');
      write('changelog.d/old.md', '**An older note, edited.**\n');
    });
    expect(landingDiff(repo, 'master', head)).toEqual({ notesOnly: true, tree: git('rev-parse', `${head}^{tree}`), files: ['changelog.d/new.md', 'changelog.d/old.md'] });
    expect(landingDiff(repo, 'master', branch(() => rmSync(join(repo, 'changelog.d/old.md')))).notesOnly).toBe(true);
    expect(landingDiff(repo, 'master', branch(() => renameSync(join(repo, 'changelog.d/old.md'), join(repo, 'changelog.d/renamed.md')))).notesOnly).toBe(true);
  });

  const note = () => write('changelog.d/new.md', '**New.**\n');
  const full: Array<[string, () => void, string]> = [
    ['one other file', () => { note(); write('src/a.ts', 'export const a = 2;\n'); }, 'src/a.ts'],
    ['a new file elsewhere', () => { note(); write('docs/x.md', 'x\n'); }, 'docs/x.md'],
    ['a deletion outside the folder', () => { note(); rmSync(join(repo, 'src/a.ts')); }, 'src/a.ts'],
    ['a rename into the folder', () => renameSync(join(repo, 'src/a.ts'), join(repo, 'changelog.d/a.md')), 'src/a.ts'],
    ['a rename out of the folder', () => renameSync(join(repo, 'changelog.d/old.md'), join(repo, 'src/old.md')), 'src/old.md'],
    ['a behavior-changes.d row', () => { note(); write('behavior-changes.d/b.md', '---\nkind: fix\n---\nText.\n'); }, 'behavior-changes.d/b.md'],
    ['CHANGELOG.md', () => { note(); write('CHANGELOG.md', '# x\n'); }, 'CHANGELOG.md'],
    ['the folder README', () => write('changelog.d/README.md', 'Other rules.\n'), 'changelog.d/README.md'],
    ['a nested file', () => write('changelog.d/sub/x.md', 'x\n'), 'changelog.d/sub/x.md'],
    ['a file that is not Markdown', () => write('changelog.d/x.ts', 'x\n'), 'changelog.d/x.ts'],
    ['a symlink', () => symlinkSync('../src/a.ts', join(repo, 'changelog.d/link.md')), 'changelog.d/link.md is not a plain file'],
    ['an executable', () => { note(); chmodSync(join(repo, 'changelog.d/new.md'), 0o755); }, 'changelog.d/new.md is not a plain file'],
  ];
  for (const [name, change, why] of full) {
    test(`${name} needs the full suites`, () => {
      const diff = landingDiff(repo, 'master', branch(change));
      expect(diff.notesOnly).toBe(false);
      expect((diff as { why: string }).why).toContain(why);
    });
  }

  test('code from an earlier push still counts when the last push is notes only', () => {
    const code = branch(() => write('src/a.ts', 'export const a = 3;\n'));
    const head = branch(note, code);
    expect(landingDiff(repo, 'master', head)).toEqual({ notesOnly: false, why: 'src/a.ts is not a changelog.d release note' });
  });

  test('a head without current master, a conflict, no change and an unknown commit need the full suites', () => {
    const behind = branch(note);
    git('checkout', '-q', '-b', 'moved', 'master');
    write('src/b.ts', 'export const b = 1;\n');
    write('changelog.d/new.md', '**Other.**\n');
    const moved = commit('master moved');
    expect((landingDiff(repo, moved, behind) as { why: string }).why).toContain('does not merge cleanly');
    const clean = branch(() => write('changelog.d/clean.md', '**Clean.**\n'));
    expect((landingDiff(repo, moved, clean) as { why: string }).why).toContain('does not contain current master');
    expect(landingDiff(repo, 'master', 'master').notesOnly).toBe(false);
    expect(landingDiff(repo, 'master', '0'.repeat(40)).notesOnly).toBe(false);
  });

  test('the CLI exits 3 for a code change and 0 for notes, before it asks GitHub anything', () => {
    const cli = (head: string) => spawnSync('bun', [join(import.meta.dir, '../../scripts/release-notes-only.ts'), '--head', head, '--master', 'master', '--diff-only'], { cwd: repo, encoding: 'utf8' });
    expect(cli(branch(note)).status).toBe(0);
    const code = cli(branch(() => write('src/a.ts', 'export const a = 4;\n')));
    expect([code.status, code.stdout.startsWith('FULL_SUITES ')]).toEqual([3, true]);
    expect(cli('no-such-commit').status).toBe(2);
  });
});

test('the CLI approves only against the master GitHub has now', () => {
  const head = branch(() => write('changelog.d/tip.md', '**Tip.**\n'));
  const tip = git('rev-parse', 'master');
  const bin = mkdtempSync(join(home, 'bin-'));
  const ok = (id: number, name: string) => ({ id, name, status: 'completed', conclusion: 'success', app: { id: 15368 } });
  const checks = [ok(1, 'verify'), ok(2, 'cheap-tier (full suite not run)'), ok(3, 'enumeration and census tests (1/1)')];
  const rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'verify', integration_id: 15368 }] } }];
  const run = (now: string | null) => {
    writeFileSync(join(bin, 'gh'), [
      '#!/bin/sh',
      'case "$*" in',
      `*rules/branches/master*) echo '${JSON.stringify(rules)}' ;;`,
      `*check-runs*) echo '${JSON.stringify({ total_count: checks.length, check_runs: checks })}' ;;`,
      `*git/ref/heads/master*) echo '${JSON.stringify(now ? { object: { sha: now } } : {})}' ;;`,
      '*) exit 1 ;;',
      'esac',
    ].join('\n'));
    chmodSync(join(bin, 'gh'), 0o755);
    const { GH_TOKEN: _gh, GITHUB_TOKEN: _github, ...env } = process.env;
    return spawnSync(process.execPath, [join(import.meta.dir, '../../scripts/release-notes-only.ts'), '--head', head, '--master', 'master'], { cwd: repo, encoding: 'utf8', env: { ...env, PATH: `${bin}:${process.env.PATH}` } });
  };
  const current = run(tip);
  expect([current.status, current.stdout.startsWith('RELEASE_NOTES_ONLY ')]).toEqual([0, true]);
  const stale = run('1'.repeat(40));
  expect([stale.status, stale.stdout.includes('fetch it and run this again')]).toEqual([4, true]);
  expect(run(null).status).toBe(4);
});

describe('the checks that must really have passed', () => {
  const required = [{ context: 'verify', integration_id: 15368 }, { context: 'typecheck', integration_id: 15368 }];
  let id = 0;
  const run = (name: string, conclusion: string | null = 'success', over: Partial<CheckRun> = {}): CheckRun => ({ id: ++id, name, status: conclusion ? 'completed' : 'in_progress', conclusion, app: { id: 15368 }, ...over });
  const census = (n: number) => Array.from({ length: n }, (_, i) => run(`enumeration and census tests (${i + 1}/${n})`));
  const green = () => [run('verify'), run('typecheck'), run('cheap-tier (full suite not run)'), ...census(2)];

  test('all green passes, and the newest run of a check decides', () => {
    expect(unproven(required, green())).toEqual([]);
    expect(unproven(required, [run('verify', 'failure'), ...green()])).toEqual([]);
    expect(unproven(required, [...green(), run('verify', 'failure')])).toEqual(['verify: failure']);
  });

  test('a skipped, running, missing or foreign check is never a pass', () => {
    expect(unproven(required, [...green(), run('verify', 'skipped')])).toEqual(['verify: skipped']);
    expect(unproven(required, [...green(), run('typecheck', null)])).toEqual(['typecheck: in_progress']);
    expect(unproven(required, [...green(), run('verify', 'success', { app: { id: 1 } })])).toEqual(['verify: reported by app 1, not 15368']);
    expect(unproven(required, [])).toHaveLength(4);
    expect(unproven([], green())).toEqual(['the master ruleset names no required check']);
  });

  test('every census shard counts', () => {
    const runs = [run('verify'), run('typecheck'), run('cheap-tier (full suite not run)')];
    expect(unproven(required, runs)).toEqual(['enumeration and census tests: missing']);
    expect(unproven(required, [...runs, census(3)[0]!])).toEqual(['enumeration and census tests (2/3): missing', 'enumeration and census tests (3/3): missing']);
    expect(unproven(required, [...runs, ...census(2), ...census(3)])).toEqual(['enumeration and census tests: more than one shard count']);
  });

  test('test.yml still reports the names this script requires', () => {
    const jobs = (loadYaml(readFileSync(join(import.meta.dir, '../../.github/workflows/test.yml'), 'utf8')) as { jobs: Record<string, { name?: string }> }).jobs;
    expect(jobs['cheap-tier']!.name).toBe('cheap-tier (full suite not run)');
    expect(jobs['enumeration-census-tests']!.name).toMatch(/^enumeration and census tests \(\$\{\{ matrix\.shard \}\}\/\d+\)$/);
  });
});
