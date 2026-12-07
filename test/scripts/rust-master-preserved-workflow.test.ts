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
  expect(job.name).toBe('Rust master preserved');
  expect(job['runs-on']).toBe('ubuntu-latest');
  expect(job['timeout-minutes']).toBe(10);
  expect(job.if).toBeUndefined();
});
test('checks the PR head with full history and no persisted credentials', () => {
  const steps = workflow.jobs['master-preserved']!.steps;
  expect(steps[0]!.uses).toBe('actions/checkout@11d5960a326750d5838078e36cf38b85af677262');
  expect(steps[0]!.with).toEqual({ ref: '${{ github.event.pull_request.head.sha }}', 'fetch-depth': 0, 'persist-credentials': false });
  expect(steps[1]!.with!['bun-version']).toBe('1.4.4');
});
test('routes both Rust branch families including the manifest and fails closed', () => {
  const step = workflow.jobs['master-preserved']!.steps.at(-1)!;
  expect(step.env).toEqual({ HEAD_BRANCH: '${{ github.head_ref }}' });
  expect(step.run).toContain('rust-engine/*|vorflux/part*');
  expect(step.run).toContain('set -euo pipefail');
  expect(step.run).toContain('bun scripts/check-master-preserved.ts');
  expect(text).not.toContain('--no-fetch');
  expect(text).not.toContain('continue-on-error');
  expect(text).not.toContain('secrets.');
});
