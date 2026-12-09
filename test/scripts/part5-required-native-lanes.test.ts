import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/rust-addon-required.yml', import.meta.url), 'utf8');

test('Part 5 required native lanes enable the PostgreSQL arm before Bun starts', () => {
  for (const name of ['typed-belief-privacy', 'legacy-digest', 'legacy-secrets', 'legacy-product', 'reachable-historical', 'jobs-product']) {
    const line = workflow.split('\n').find(line => line.trimStart().startsWith(`lane part5-${name} `));
    expect(line, name).toBeDefined();
    expect(line, name).toContain('"$pg ');
  }
});

test('Part 5 jobs product lane cannot silently skip its product flag', () => {
  const line = workflow.split('\n').find(line => line.trimStart().startsWith('lane part5-jobs-product '));
  expect(line).toContain('all:25');
  expect(line).toContain('PART5_REFUSAL_JOBS_PRODUCT=1');
});
