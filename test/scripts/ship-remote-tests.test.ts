import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dir, '../../scripts/ship-remote-tests.sh');

interface StubOpts {
  dirty?: boolean;
  failRemoteSha?: boolean;
  failPreDispatch?: boolean;
  dispatchStdout?: string;
  cheapRuns?: Array<{ id: number; status: string; conclusion: string | null; head_sha?: string; html_url?: string }>;
  dispatchRuns?: Array<{ id: number; status: string; conclusion: string | null; head_sha?: string; html_url?: string }>;
  jobs?: Record<number, Array<{ name: string; conclusion: string | null }>>;
  postWatchJobs?: Record<number, Array<{ name: string; conclusion: string | null }>>;
  runListSequence?: Array<Array<{ databaseId: number; headSha?: string; status?: string; createdAt?: string }>>;
  args?: string[];
}

function runShip(opts: StubOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ship-remote-'));
  try {
    const repo = join(dir, 'repo');
    const bin = join(dir, 'bin');
    const log = join(dir, 'gh.log');
    const fixtures = join(dir, 'fixtures.json');
    execFileSync('mkdir', ['-p', repo, bin]);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'feat-branch');
    git('config', 'user.email', 'ci@localhost');
    git('config', 'user.name', 't');
    git('config', 'commit.gpgsign', 'false');
    git('remote', 'add', 'origin', 'https://github.com/acme-example/gbrain.git');
    writeFileSync(join(repo, 'file.txt'), 'clean\n');
    git('add', 'file.txt');
    git('commit', '-q', '-m', 'init');
    const sha = git('rev-parse', 'HEAD');
    if (opts.dirty) writeFileSync(join(repo, 'file.txt'), 'dirty\n');

    writeFileSync(log, '');
    const watchMarker = join(dir, 'watched');
    const pollCounter = join(dir, 'poll.count');
    writeFileSync(pollCounter, '0');
    writeFileSync(fixtures, JSON.stringify({
      cheap: { workflow_runs: (opts.cheapRuns ?? []).map(r => ({ head_sha: sha, ...r })) },
      dispatch: { workflow_runs: (opts.dispatchRuns ?? []).map(r => ({ head_sha: sha, ...r })) },
      jobs: opts.jobs ?? {},
      postWatchJobs: opts.postWatchJobs ?? { 901: [{ name: 'full-suite', conclusion: 'success' }], 505: [{ name: 'full-suite', conclusion: 'success' }] },
      runListSequence: (opts.runListSequence ?? [[{ databaseId: 901, headSha: sha, status: 'queued' }]]).map(arr =>
        arr.map(r => ({ headSha: sha, status: 'queued', ...r })),
      ),
      sha,
    }));

    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${log}"
case "$1" in
  auth) exit 0 ;;
  repo) echo "acme-example/gbrain"; exit 0 ;;
  api)
    path="$2"; [ "$path" = "--paginate" ] && path="$3"
    case "$path" in
      *commits/heads/*)
        ${opts.failRemoteSha ? 'exit 1' : `jq -r '.sha' "${fixtures}"; exit 0`} ;;
      *event=pull_request*) jq '.cheap' "${fixtures}"; exit 0 ;;
      *event=workflow_dispatch*)
        ${opts.failPreDispatch ? 'exit 1' : `jq '.dispatch' "${fixtures}"; exit 0`} ;;
      *actions/runs/*/jobs*)
        id=$(printf '%s' "$path" | sed -E 's|.*runs/([0-9]+)/jobs.*|\\1|')
        if [ -f "${watchMarker}" ]; then
          jq --arg id "$id" '{jobs: (.postWatchJobs[$id] // .jobs[$id] // [])}' "${fixtures}"
        else
          jq --arg id "$id" '{jobs: (.jobs[$id] // [])}' "${fixtures}"
        fi
        exit 0 ;;
    esac
    ;;
  workflow) ${opts.dispatchStdout ? `printf '%s\\n' '${opts.dispatchStdout}'; ` : ''}exit 0 ;;
  run)
    case "$2" in
      list)
        idx=$(cat "${pollCounter}")
        echo $((idx + 1)) > "${pollCounter}"
        has_q=""
        qexpr=""
        prev=""
        for a in "$@"; do
          if [ "$prev" = "-q" ]; then has_q=1; qexpr="$a"; break; fi
          prev="$a"
        done
        data=$(jq --argjson i "$idx" '.runListSequence[if $i < (.runListSequence|length) then $i else ((.runListSequence|length) - 1) end]' "${fixtures}")
        if [ -n "$has_q" ]; then
          printf '%s' "$data" | jq -r "$qexpr"
        else
          printf '%s\n' "$data"
        fi
        exit 0 ;;
      view) echo "https://example.invalid/runs/$3"; exit 0 ;;
      watch) touch "${watchMarker}"; exit 0 ;;
    esac
    ;;
esac
exit 0
`, { mode: 0o755 });

    const res = spawnSync('bash', [SCRIPT, '--no-push', ...(opts.args ?? [])], {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}` },
    });
    const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls, sha };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('scripts/ship-remote-tests.sh dispatch discipline (GST-5050 / R148)', () => {
  test('refuses a dirty working tree before pushing when --no-push is omitted and --force is not passed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-ship-dirty-'));
    try {
      const repo = join(dir, 'repo');
      const bin = join(dir, 'bin');
      execFileSync('mkdir', ['-p', repo, bin]);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'feat-branch');
      git('config', 'user.email', 'ci@localhost');
      git('config', 'user.name', 't');
      git('config', 'commit.gpgsign', 'false');
      writeFileSync(join(repo, 'a.txt'), 'v1\n');
      git('add', 'a.txt');
      git('commit', '-q', '-m', 'init');
      writeFileSync(join(repo, 'a.txt'), 'uncommitted\n');
      writeFileSync(join(bin, 'gh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
      const res = spawnSync('bash', [SCRIPT], { cwd: repo, encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}` } });
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('uncommitted changes');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses to dispatch when cheap-tier pull_request Test already failed on HEAD', () => {
    const r = runShip({ cheapRuns: [{ id: 101, status: 'completed', conclusion: 'failure', html_url: 'https://example.invalid/runs/101' }] });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cheap-tier');
    expect(r.calls.some(c => c.startsWith('workflow run '))).toBe(false);
  });

  test('attaches to an already-active full workflow_dispatch run on HEAD (even with skipped Native-only job), preserves html_url when conclusion is null, and dispatches if diagnostic', () => {
    const activeEarlyFull = runShip({
      dispatchRuns: [{ id: 505, status: 'in_progress', conclusion: null, html_url: 'https://example.invalid/runs/505' }],
      jobs: {
        505: [
          { name: 'changes', conclusion: 'success' },
          { name: 'typecheck', conclusion: null },
          { name: 'Native-only result (full CI not run)', conclusion: 'skipped' },
        ],
      },
      postWatchJobs: { 505: [{ name: 'full-suite', conclusion: 'success' }] },
    });
    expect(activeEarlyFull.status).toBe(0);
    expect(activeEarlyFull.calls.some(c => c.startsWith('workflow run '))).toBe(false);
    expect(activeEarlyFull.calls.some(c => c.startsWith('run watch 505'))).toBe(true);
    expect(activeEarlyFull.stderr).toContain('https://example.invalid/runs/505');

    const activeDiag = runShip({
      dispatchRuns: [{ id: 506, status: 'in_progress', conclusion: null, html_url: 'https://example.invalid/runs/506' }],
      jobs: { 506: [{ name: 'typecheck', conclusion: 'skipped' }, { name: 'stress-changed-tests', conclusion: null }] },
    });
    expect(activeDiag.status).toBe(0);
    expect(activeDiag.calls.some(c => c.startsWith('workflow run test.yml'))).toBe(true);
  });

  test('newer failed full run supersedes an older pass, --force skips pre-dispatch IDs, and post-watch refuses a diagnostic run', () => {
    const newerFailed = runShip({
      dispatchRuns: [
        { id: 610, status: 'completed', conclusion: 'failure', html_url: 'https://example.invalid/runs/610' },
        { id: 606, status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/runs/606' },
      ],
      jobs: {
        610: [{ name: 'typecheck', conclusion: 'success' }, { name: 'full-suite', conclusion: 'failure' }],
        606: [{ name: 'full-suite', conclusion: 'success' }],
      },
      runListSequence: [
        [{ databaseId: 610 }, { databaseId: 606 }],
        [{ databaseId: 902 }, { databaseId: 610 }, { databaseId: 606 }],
      ],
      postWatchJobs: { 902: [{ name: 'full-suite', conclusion: 'success' }] },
    });
    expect(newerFailed.status).toBe(0);
    expect(newerFailed.calls.some(c => c.startsWith('workflow run test.yml'))).toBe(true);
    expect(newerFailed.calls.some(c => c.startsWith('run watch 902'))).toBe(true);

    // --force must not latch onto pre-existing run 606 when poll 0 still shows only 606.
    const forced = runShip({
      dispatchRuns: [{ id: 606, status: 'completed', conclusion: 'success' }],
      jobs: { 606: [{ name: 'full-suite', conclusion: 'success' }] },
      runListSequence: [
        [{ databaseId: 606 }],
        [{ databaseId: 903 }, { databaseId: 606 }],
      ],
      postWatchJobs: { 903: [{ name: 'full-suite', conclusion: 'success' }] },
      args: ['--force'],
    });
    expect(forced.status).toBe(0);
    expect(forced.calls.some(c => c.startsWith('run watch 903'))).toBe(true);
    expect(forced.calls.some(c => c.startsWith('run watch 606'))).toBe(false);

    // Queued run with empty jobs list (e.g. queued native-only dispatch) must NOT be attached blindly; it dispatches fresh.
    const queuedEmpty = runShip({
      dispatchRuns: [{ id: 508, status: 'queued', conclusion: null, html_url: 'https://example.invalid/runs/508' }],
      jobs: { 508: [] },
      runListSequence: [[{ databaseId: 508 }, { databaseId: 904 }]],
      postWatchJobs: { 904: [{ name: 'full-suite', conclusion: 'success' }] },
    });
    expect(queuedEmpty.status).toBe(0);
    expect(queuedEmpty.calls.some(c => c.startsWith('workflow run test.yml'))).toBe(true);
    expect(queuedEmpty.calls.some(c => c.startsWith('run watch 904'))).toBe(true);

    // An attached active run that finishes green without passing full-suite still fails post-watch verification.
    const badPostWatch = runShip({
      dispatchRuns: [{ id: 509, status: 'in_progress', conclusion: null, html_url: 'https://example.invalid/runs/509' }],
      jobs: { 509: [{ name: 'typecheck', conclusion: null }] },
      postWatchJobs: { 509: [{ name: 'Native-only result (full CI not run)', conclusion: 'success' }] },
    });
    expect(badPostWatch.status).not.toBe(0);
    expect(badPostWatch.stderr).toContain('full-suite');
  });

  test('--branch <other> --no-push resolves the selected branch SHA instead of local HEAD', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-ship-branch-'));
    try {
      const repo = join(dir, 'repo');
      const bin = join(dir, 'bin');
      const log = join(dir, 'gh.log');
      execFileSync('mkdir', ['-p', repo, bin]);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'master');
      git('config', 'user.email', 'ci@localhost');
      git('config', 'user.name', 't');
      git('config', 'commit.gpgsign', 'false');
      writeFileSync(join(repo, 'file.txt'), 'base\n');
      git('add', 'file.txt');
      git('commit', '-q', '-m', 'master base');
      const masterSha = git('rev-parse', 'HEAD');
      git('checkout', '-q', '-b', 'feat-branch');
      writeFileSync(join(repo, 'file.txt'), 'feat\n');
      git('add', 'file.txt');
      git('commit', '-q', '-m', 'feat commit');
      const featSha = git('rev-parse', 'HEAD');

      writeFileSync(log, '');
      // Passing run exists ONLY for featSha, NOT masterSha. --branch master --no-push must NOT reuse featSha!
      writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${log}"
case "$1" in
  auth) exit 0 ;;
  repo) echo "acme-example/gbrain"; exit 0 ;;
  api)
    path="$2"; [ "$path" = "--paginate" ] && path="$3"
    case "$path" in
      repos/acme-example/gbrain/commits/heads/master) echo "${masterSha}"; exit 0 ;;
      *workflows/test.yml/runs*head_sha=${featSha}*) echo '{"workflow_runs":[{"id":777,"status":"completed","conclusion":"success","head_sha":"${featSha}","html_url":"https://example.invalid/runs/777"}]}'; exit 0 ;;
      *workflows/test.yml/runs*head_sha=${masterSha}*) echo '{"workflow_runs":[]}'; exit 0 ;;
      *runs/777/jobs*) echo '{"jobs":[{"name":"full-suite","conclusion":"success"}]}'; exit 0 ;;
      *runs/888/jobs*) echo '{"jobs":[{"name":"full-suite","conclusion":"success"}]}'; exit 0 ;;
      *) echo '{"workflow_runs":[]}'; exit 0 ;;
    esac ;;
  workflow) exit 0 ;;
  run)
    case "$2" in
      list) echo '[{"databaseId":888,"headSha":"${masterSha}","status":"queued"}]'; exit 0 ;;
      view) echo "https://example.invalid/runs/888"; exit 0 ;;
      watch) exit 0 ;;
    esac ;;
esac
exit 0
`, { mode: 0o755 });

      const res = spawnSync('bash', [SCRIPT, '--branch', 'master', '--no-push'], {
        cwd: repo,
        encoding: 'utf8',
        env: { PATH: `${bin}:${process.env.PATH}` },
      });
      const calls = readFileSync(log, 'utf8').trim().split('\n');
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).not.toContain('REUSE PASS');
      expect(calls.some(c => c === 'workflow run test.yml --ref master')).toBe(true);
      expect(calls.some(c => c.startsWith('run watch 888'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-full-suite workflows (e.g. upgrade-matrix.yml) always dispatch fresh instead of reusing prior runs with unknown inputs', () => {
    const r = runShip({
      dispatchRuns: [{ id: 612, status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/runs/612' }],
      runListSequence: [[{ databaseId: 612 }, { databaseId: 915 }]],
      args: ['--workflow', 'upgrade-matrix.yml'],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('REUSE PASS');
    expect(r.calls.some(c => c.startsWith('workflow run upgrade-matrix.yml'))).toBe(true);
    expect(r.calls.some(c => c.startsWith('run watch 915'))).toBe(true);
  });

  test('--no-push fails closed instead of falling back to a stale local tracking ref when remote HEAD lookup fails', () => {
    const r = runShip({
      failRemoteSha: true,
      dispatchRuns: [{ id: 606, status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/runs/606' }],
      jobs: { 606: [{ name: 'full-suite', conclusion: 'success' }] },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('could not verify remote HEAD');
    expect(r.stderr).not.toContain('REUSE PASS');
  });

  test('when pre-dispatch run lookup fails, uses returned dispatch URL or createdAt >= DISPATCH_TS and never latches onto an older run', () => {
    // Returned URL from gh workflow run is used directly even when pre-dispatch lookup failed.
    const fromUrl = runShip({
      failPreDispatch: true,
      dispatchStdout: 'https://github.com/acme-example/gbrain/actions/runs/922',
      runListSequence: [[{ databaseId: 612, createdAt: '2020-01-01T00:00:00Z' }]],
      args: ['--force', '--workflow', 'upgrade-matrix.yml'],
    });
    expect(fromUrl.status, fromUrl.stderr).toBe(0);
    expect(fromUrl.calls.some(c => c.startsWith('run watch 922'))).toBe(true);
    expect(fromUrl.calls.some(c => c.startsWith('run watch 612'))).toBe(false);

    // Without a returned URL, ignores pre-dispatch old createdAt run 612 and picks fresh run 923 once registered.
    const fromTs = runShip({
      failPreDispatch: true,
      runListSequence: [
        [{ databaseId: 612, createdAt: '2020-01-01T00:00:00Z' }],
        [{ databaseId: 612, createdAt: '2020-01-01T00:00:00Z' }, { databaseId: 923, createdAt: '2099-01-01T00:00:00Z' }],
      ],
      args: ['--force', '--workflow', 'upgrade-matrix.yml'],
    });
    expect(fromTs.status, fromTs.stderr).toBe(0);
    expect(fromTs.calls.some(c => c.startsWith('run watch 923'))).toBe(true);
    expect(fromTs.calls.some(c => c.startsWith('run watch 612'))).toBe(false);
  });

  test('reuses an already-passed full-suite workflow_dispatch run on HEAD with zero dispatch, but dispatches if only a diagnostic run passed', () => {
    const reused = runShip({
      dispatchRuns: [{ id: 606, status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/runs/606' }],
      jobs: { 606: [{ name: 'full-suite', conclusion: 'success' }] },
    });
    expect(reused.status).toBe(0);
    expect(reused.calls.some(c => c.startsWith('workflow run '))).toBe(false);
    expect(reused.calls.some(c => c.startsWith('run watch '))).toBe(false);
    expect(reused.stderr).toContain('REUSE PASS');

    const diag = runShip({
      dispatchRuns: [{ id: 607, status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/runs/607' }],
      jobs: { 607: [{ name: 'full-suite', conclusion: 'skipped' }] },
    });
    expect(diag.status).toBe(0);
    expect(diag.calls.some(c => c.startsWith('workflow run test.yml'))).toBe(true);
  });

  test('--force bypasses cheap-tier and duplicate guards and dispatches fresh with --interval 30', () => {
    const r = runShip({
      cheapRuns: [{ id: 101, status: 'completed', conclusion: 'failure' }],
      dispatchRuns: [{ id: 606, status: 'completed', conclusion: 'success' }],
      jobs: { 606: [{ name: 'full-suite', conclusion: 'success' }] },
      args: ['--force'],
    });
    expect(r.status).toBe(0);
    expect(r.calls.some(c => c.startsWith('workflow run test.yml'))).toBe(true);
    expect(r.calls.some(c => c.includes('--interval 30'))).toBe(true);
  });
});
