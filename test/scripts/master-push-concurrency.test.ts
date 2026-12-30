/**
 * Master pushes run Test and E2E Tests one at a time: the running run finishes, one more
 * waits, and a newer push replaces the waiting one. Release commits and re-runs keep their
 * own group. A replaced run never executes, so the gitleaks step of the next one has to
 * cover its commits.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';

const root = join(import.meta.dir, '..', '..');
const workflow = (file: string) => load(readFileSync(join(root, '.github/workflows', file), 'utf8')) as {
  name: string; concurrency: { group: string; 'cancel-in-progress': string };
  jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>;
};

const SHA = 'a'.repeat(40);
interface Run { event: string; message?: string; attempt?: string; pr?: number }

function render(value: string, name: string, run: Run): string {
  const context = {
    // GitHub's startsWith ignores case.
    startsWith: (s: string | undefined, prefix: string) => (s ?? '').toLowerCase().startsWith(prefix.toLowerCase()),
    format: (f: string, ...a: unknown[]) => f.replace(/\{(\d+)\}/g, (_, i) => String(a[Number(i)])),
    inputs: run.event === 'workflow_dispatch' ? { native_only: false, race_hunt: false, stress_files: '', stress_base: '', full_corpus: false } : {},
    github: {
      workflow: name, event_name: run.event, sha: SHA, ref: 'refs/heads/master', run_id: '77', run_attempt: run.attempt ?? '1',
      event: { pull_request: run.pr ? { number: run.pr } : {}, head_commit: run.message === undefined ? {} : { message: run.message } },
    },
  };
  return value.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => String(runInNewContext(expression, context, { timeout: 100 }) ?? ''));
}

describe.each(['test.yml', 'e2e.yml'])('%s concurrency', file => {
  const { name, concurrency } = workflow(file);
  const group = (run: Run) => render(concurrency.group, name, run);
  const cancels = (run: Run) => render(concurrency['cancel-in-progress'], name, run);

  test('ordinary master pushes share one group and never cancel the running run', () => {
    for (const message of ['Fix a thing (#12)', 'Verify the release notes (#13)\n\nv0.1 release', 'Release the lock (#14)']) {
      expect(group({ event: 'push', message })).toBe(`${name}-master-full`);
      expect(cancels({ event: 'push', message })).toBe('false');
    }
  });

  test('a release commit and a re-run are keyed by commit, so nothing replaces them', () => {
    for (const message of ['v0.60.894.0 release (#14861)', 'v1.0.0.0 release (#20000)', 'Release v0.60.881.0 (#13140)']) {
      expect(group({ event: 'push', message })).toBe(`${name}-${SHA}`);
    }
    expect(group({ event: 'push', message: 'Fix a thing (#12)', attempt: '2' })).toBe(`${name}-${SHA}`);
  });

  test('pull requests, dispatches and the nightly schedule keep their groups and still cancel', () => {
    expect(group({ event: 'pull_request', pr: 123 })).toBe(`${name}-123`);
    expect(group({ event: 'workflow_dispatch' })).toBe(`${name}-refs/heads/master`);
    expect(group({ event: 'schedule' })).toBe(`${name}-refs/heads/master-nightly`);
    for (const event of ['pull_request', 'workflow_dispatch', 'schedule', 'merge_group']) expect(cancels({ event })).toBe('true');
  });
});

describe('gitleaks commit range', () => {
  const scan = workflow('test.yml').jobs.gitleaks!.steps.find(s => s.name?.startsWith('Scan for secrets'))!.run!;

  function range(event: string, tagged: boolean): { range: string; commits: string[] } {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-gitleaks-range-'));
    try {
      const git = (...args: string[]) => {
        const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.trim();
      };
      const commit = (subject: string) => { git('commit', '-q', '--allow-empty', '-m', subject); return git('rev-parse', 'HEAD'); };
      git('init', '-q');
      commit('released');
      if (tagged) git('tag', 'v0.1.0.0');
      // The run for `replaced` was still waiting when `newest` landed, so it never ran.
      commit('replaced');
      const before = git('rev-parse', 'HEAD');
      const sha = commit('newest');
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'gitleaks'), '#!/bin/sh\nfor a; do last=$a; done\ngit log --format=%s "$last" > scanned\nprintf %s "$last" > range\n');
      chmodSync(join(bin, 'gitleaks'), 0o755);
      const script = scan.replaceAll('${{ github.event_name }}', event).replaceAll('${{ github.sha }}', sha)
        .replaceAll('${{ github.event.before }}', event === 'push' ? before : '').replaceAll(/\$\{\{[^}]*\}\}/g, '');
      const r = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      expect(r.status, r.stderr).toBe(0);
      return { range: readFileSync(join(dir, 'range'), 'utf8'), commits: readFileSync(join(dir, 'scanned'), 'utf8').trim().split('\n') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('a master push scans the commits of replaced runs, back to the last release tag', () => {
    const got = range('push', true);
    expect(got.range.startsWith('v0.1.0.0..')).toBe(true);
    expect(got.commits).toEqual(['newest', 'replaced']);
  });

  test('without a release tag, and on other events, the range is unchanged', () => {
    expect(range('push', false).commits).toEqual(['newest']);
    expect(range('schedule', true).commits).toEqual(['newest']);
  });
});
