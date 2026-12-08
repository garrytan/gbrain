import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

const text = readFileSync(join(import.meta.dir, '../../.github/workflows/rust-master-preserved.yml'), 'utf8');
const workflow = load(text) as {
  on: { pull_request: { branches: string[]; types: string[]; paths?: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, { name: string; 'runs-on': string; 'timeout-minutes': number; if?: string;
    steps: { uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> }[] }>;
};

test('one stable check runs on every master PR without path or job skips', () => {
  expect(workflow.on).toEqual({ pull_request: { branches: ['master'], types: ['opened', 'synchronize', 'reopened', 'edited', 'ready_for_review'] } });
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(Object.keys(workflow.jobs)).toEqual(['master-preserved']);
  const job = workflow.jobs['master-preserved']!;
  expect(job.name).toBe('Rust master preserved (advisory)');
  expect(job['runs-on']).toBe('ubuntu-latest');
  expect(job['timeout-minutes']).toBe(10);
  expect(job.if).toBeUndefined();
});
test('checks the PR head with full history and no persisted credentials', () => {
  const steps = workflow.jobs['master-preserved']!.steps;
  expect(steps[0]!.uses).toBe('actions/checkout@11d5960a326750d5838078e36cf38b85af677262');
  expect(steps[0]!.with).toEqual({ ref: 'master', 'fetch-depth': 0, 'persist-credentials': false });
  expect(steps[1]!.with!['bun-version']).toBe('1.4.4');
});
test('routes both Rust branch families including the manifest and fails closed', () => {
  const step = workflow.jobs['master-preserved']!.steps.at(-1)!;
  expect(step.env).toEqual({ HEAD_BRANCH: '${{ github.head_ref }}', PR_HEAD: '${{ github.event.pull_request.head.sha }}', PR_NUMBER: '${{ github.event.pull_request.number }}' });
  expect(step.run).toContain('--branch \"$HEAD_BRANCH\"');
  expect(step.run).toContain('set -euo pipefail');
  expect(step.run).toContain('git show origin/master:scripts/check-master-preserved.ts');
  expect(step.run).toContain('git diff --quiet HEAD origin/master -- bun.lock && [[ "$(deps HEAD)" = "$(deps origin/master)" ]]; } || {');
  expect(step.run).not.toContain('-- package.json bun.lock');
  expect(step.run).toContain('ln -s "$GITHUB_WORKSPACE/node_modules" "$dir/node_modules"');
  expect(step.run).toContain('[[ \"$PR_NUMBER\" = 11220 ]]');
  expect(step.run).toContain('bun --no-env-file \"$checker\" --repo \"$GITHUB_WORKSPACE\" --head \"$PR_HEAD\"');
  expect(step.run).toContain('cd \"$RUNNER_TEMP\"');
  expect(step.run).toContain('--no-fetch');
  expect(step.run).toContain('refs/pull/$PR_NUMBER/head');
  expect((step.run!.match(/git fetch --no-tags origin \+refs\/heads\/master/g) ?? []).length).toBe(1);
  expect(text).not.toContain('continue-on-error');
  expect(text).not.toContain('secrets.');
});

test('authoritative launcher uses only the base event and read-only permissions', () => {
  const baseText = readFileSync(join(import.meta.dir, '../../.github/workflows/rust-master-preserved-base.yml'), 'utf8');
  const base = load(baseText) as Omit<typeof workflow, 'on'> & {
    on: { pull_request_target: { branches: string[]; types: string[]; paths?: string[] } };
  };
  expect(base.on).toEqual({ pull_request_target: { branches: ['master'], types: ['opened', 'synchronize', 'reopened', 'edited', 'ready_for_review'] } });
  expect(base.permissions).toEqual({ contents: 'read' });
  const job = base.jobs['master-preserved']!;
  expect(job.name).toBe('Rust master preserved (base)');
  expect(job.steps[0]!.with).toEqual({ ref: 'master', 'fetch-depth': 0, 'persist-credentials': false });
  const run = job.steps.at(-1)!.run!;
  expect(run).toContain('git show origin/master:scripts/check-master-preserved.ts');
  expect(run).toContain('git diff --quiet HEAD origin/master -- bun.lock && [[ "$(deps HEAD)" = "$(deps origin/master)" ]]; } || {');
  expect(run).not.toContain('-- package.json bun.lock');
  expect(run).toContain('ln -s "$GITHUB_WORKSPACE/node_modules" "$dir/node_modules"');
  expect(run).not.toContain('git show "$PR_HEAD":');
  expect(baseText).not.toContain('--bootstrap-policy');
  expect(baseText).not.toContain('secrets.');
  expect(baseText).not.toContain('npm install');
  expect(baseText).not.toContain('bun install');
  expect(baseText).not.toContain('bun add');
});

test('both launchers install only master\'s frozen lockfile, without scripts, before fetching the candidate', () => {
  for (const file of ['rust-master-preserved.yml', 'rust-master-preserved-base.yml']) {
    const steps = (load(readFileSync(join(import.meta.dir, '../../.github/workflows', file), 'utf8')) as typeof workflow).jobs['master-preserved']!.steps;
    expect(steps.map(step => step.uses?.split('@')[0] ?? step.run?.split('\n')[0])).toEqual(['actions/checkout', 'oven-sh/setup-bun', 'bun scripts/ci-bun-install.ts --frozen-lockfile --ignore-scripts', 'set -euo pipefail']);
    expect(steps[2]).not.toHaveProperty('working-directory');
    expect(steps[2]).not.toHaveProperty('env');
  }
});
