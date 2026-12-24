import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

const WORKFLOWS = join(import.meta.dir, '../../.github/workflows');
const gateText = readFileSync(join(WORKFLOWS, 'fix-wave-gate.yml'), 'utf8');
type Step = { id?: string; name?: string; if?: string; uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string>; 'timeout-minutes'?: number; 'continue-on-error'?: boolean };
const gate = load(gateText) as {
  on: Record<string, { branches?: string[]; types: string[]; paths?: string[] }>;
  jobs: Record<string, { 'runs-on': string; 'timeout-minutes': number; permissions: Record<string, string>; 'continue-on-error'?: boolean; steps: Step[] }>;
};
const job = gate.jobs['contributor-gate']!;
const history = job.steps.find(step => step.id === 'history')!;
const rust = job.steps.find(step => step.run?.includes('check-master-preserved.ts'))!;

test('the Rust check runs only inside contributor-gate', () => {
  for (const retired of ['rust-master-preserved.yml', 'rust-master-preserved-base.yml', 'doc-deletion-guard.yml']) {
    expect(existsSync(join(WORKFLOWS, retired)), retired).toBe(false);
  }
});

test('contributor-gate runs master\'s copy of the workflow on every PR, with no path filter', () => {
  expect(Object.keys(gate.on)).toEqual(['pull_request_target']);
  // Every base branch, so a PR moved to master already has its result (test/scripts/fix-wave-gate.test.ts).
  expect(gate.on.pull_request_target!.branches).toBeUndefined();
  expect(gate.on.pull_request_target!.paths).toBeUndefined();
  expect(gate.on.pull_request_target!.types).toEqual(expect.arrayContaining(['opened', 'synchronize', 'reopened']));
  // test/scripts/ci-runner-routing.test.ts runs this expression for our own branches and for forks.
  expect(job['runs-on']).toEndWith(" || 'ubuntu-latest' }}");
  // Every step has its own limit and they fit in the job's, so a hanging step fails by name instead of cancelling the job.
  const limits = job.steps.slice(0, -1).map(step => step['timeout-minutes'] ?? Infinity);
  expect(limits.reduce((sum, limit) => sum + limit, 0)).toBeLessThan(job['timeout-minutes']);
});

test('a failed check fails contributor-gate', () => {
  expect(job['continue-on-error']).toBeUndefined();
  for (const step of job.steps) {
    // Only the first checkout attempt may fail; the second one then decides.
    expect(step['continue-on-error'], step.name ?? step.uses).toBe(step.id === 'checkout' ? true : undefined);
  }
  expect(job.steps.at(-1)!.if).toBe('${{ failure() }}');
});

test('fetches the PR as data, with all of master\'s commits and no other branch', () => {
  expect(history.env).toEqual({ PR_HEAD: '${{ github.event.pull_request.head.sha }}', PR_NUMBER: '${{ github.event.pull_request.number }}' });
  expect(history.run).toContain('set -euo pipefail');
  expect(history.run).toContain('refs/pull/$PR_NUMBER/head');
  // test/scripts/check-master-preserved.test.ts runs this step against a server.
  expect(history.run!.match(/fetch .*\+refs\/heads\/.*/g)).toEqual(['fetch --depth=2147483647 --filter=blob:none origin +refs/heads/master:refs/remotes/origin/master']);
  expect(job.steps.indexOf(history)).toBeLessThan(job.steps.indexOf(rust));
});

test('authoritative base launcher routes both Rust branch families and fails closed', () => {
  expect(rust.env).toEqual({ HEAD_BRANCH: '${{ github.head_ref }}', PR_HEAD: '${{ github.event.pull_request.head.sha }}' });
  expect(rust.run).toContain('--branch "$HEAD_BRANCH"');
  expect(rust.run).toContain('set -euo pipefail');
  expect(rust.run).toContain('show origin/master:scripts/check-master-preserved.ts');
  expect(rust.run).toContain('bun --no-env-file "$checker" --repo "$GITHUB_WORKSPACE" --head "$PR_HEAD"');
  expect(rust.run).toContain('cd "$RUNNER_TEMP"');
  expect(rust.run).toContain('--no-fetch');
  expect(gateText).not.toContain('--bootstrap-policy');
  expect(gateText).not.toContain('secrets.');
  expect(gateText).not.toContain('npm install');
  expect(gateText).not.toContain('bun install');
});

test('no step checks out, switches to or runs a file from the PR', () => {
  for (const step of Object.values(gate.jobs).flatMap(j => j.steps)) {
    expect(step.with?.ref, step.name ?? step.uses).toBeUndefined();
    expect(step.run ?? '').not.toMatch(/\bgit (?:-[cC] \S+ )*(checkout|switch|restore|reset|worktree|merge|pull|cherry-pick|apply|archive|read-tree|checkout-index)(?![\w-])/);
    expect(step.run ?? '').not.toMatch(/\bshow\b[^\n]*(PR_HEAD|FETCH_HEAD|HEAD_BRANCH)/);
  }
});
