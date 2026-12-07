/** Approval-only edits must run the native parity suites on pull requests and master pushes. */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const approvalInputs = [
  'test/rust-setup-refused.tsv',
  'test/fixtures/rust-cli-parity-expected-refusals.json',
  'test/helpers/rust-cli-parity-boundaries.ts',
  'test/rust-cli-parity-boundaries.test.ts',
  'test/rust-parity-workflow-inputs.test.ts',
];

test('Rust workflow includes every parity policy input for pull requests and master pushes', () => {
  const workflow = readFileSync(new URL('../.github/workflows/rust-engine.yml', import.meta.url), 'utf8');
  const events = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\n  workflow_dispatch:'));
  const [pullRequest, push] = events.split('\n  push:');
  for (const input of approvalInputs) {
    expect(pullRequest).toContain(`- '${input}'`);
    expect(push).toContain(`- '${input}'`);
  }
});
