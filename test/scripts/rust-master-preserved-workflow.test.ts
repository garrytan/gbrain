import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

const baseText = readFileSync(join(import.meta.dir, '../../.github/workflows/rust-master-preserved-base.yml'), 'utf8');
const base = load(baseText) as {
  on: { pull_request_target: { branches: string[]; types: string[]; paths?: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, { name: string; 'runs-on': string; 'timeout-minutes': number; if?: string;
    steps: { uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> }[] }>;
};

test('duplicate advisory pull_request workflow remains retired', () => {
  expect(existsSync(join(import.meta.dir, '../../.github/workflows/rust-master-preserved.yml'))).toBe(false);
});

test('one stable base check runs on every master PR; only a text edit skips it', () => {
  expect(base.on).toEqual({ pull_request_target: { branches: ['master'], types: ['opened', 'synchronize', 'reopened', 'edited', 'ready_for_review'] } });
  expect(base.permissions).toEqual({ contents: 'read' });
  expect(Object.keys(base.jobs)).toEqual(['master-preserved']);
  const job = base.jobs['master-preserved']!;
  // test/scripts/ci-text-edit-events.test.ts evaluates the name and the condition.
  expect(job.name).toContain("|| 'Rust master preserved (base)' }}");
  expect(job['runs-on']).toBe('ubicloud-standard-2-ubuntu-2404');
  expect(job['timeout-minutes']).toBe(10);
  expect(job.if).toBe("${{ github.event.action != 'edited' || github.event.changes.base.ref.from }}");
});

test('checks the PR head with full history and no persisted credentials', () => {
  const steps = base.jobs['master-preserved']!.steps;
  expect(steps[0]!.uses).toBe('actions/checkout@11d5960a326750d5838078e36cf38b85af677262');
  expect(steps[0]!.with).toEqual({ ref: 'master', 'fetch-depth': 0, 'persist-credentials': false });
  expect(steps[1]!.uses).toBe('oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6');
  expect(steps[1]!.with!['bun-version']).toBe('1.4.4');
});

test('authoritative base launcher routes both Rust branch families and fails closed', () => {
  const step = base.jobs['master-preserved']!.steps.at(-1)!;
  expect(step.env).toEqual({ HEAD_BRANCH: '${{ github.head_ref }}', PR_HEAD: '${{ github.event.pull_request.head.sha }}', PR_NUMBER: '${{ github.event.pull_request.number }}' });
  expect(step.run).toContain('--branch "$HEAD_BRANCH"');
  expect(step.run).toContain('set -euo pipefail');
  expect(step.run).toContain('git show origin/master:scripts/check-master-preserved.ts');
  expect(step.run).not.toContain('git show "$PR_HEAD":');
  expect(step.run).toContain('bun --no-env-file "$checker" --repo "$GITHUB_WORKSPACE" --head "$PR_HEAD"');
  expect(step.run).toContain('cd "$RUNNER_TEMP"');
  expect(step.run).toContain('--no-fetch');
  expect(step.run).toContain('refs/pull/$PR_NUMBER/head');
  expect((step.run!.match(/git fetch --no-tags origin \+refs\/heads\/master/g) ?? []).length).toBe(1);
  expect(baseText).not.toContain('continue-on-error');
  expect(baseText).not.toContain('--bootstrap-policy');
  expect(baseText).not.toContain('secrets.');
  expect(baseText).not.toContain('npm install');
  expect(baseText).not.toContain('bun install');
});
