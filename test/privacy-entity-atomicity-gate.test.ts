/** The privacy write/read proof must block the existing access-guards lane. */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

test('the existing access-guards lane requires the real atomicity proof without skip or soft failure', () => {
  const root = join(import.meta.dir, '..');
  const workflow = load(readFileSync(join(root, '.github/workflows/rust-multiuser-selfcheck.yml'), 'utf8')) as any;
  const job = workflow.jobs['access-guards'];
  expect(job.if).toBeUndefined();
  expect(job['continue-on-error']).toBeUndefined();
  const steps = job.steps.filter((s: any) => s.run?.includes('test/privacy-entity-atomicity.test.ts'));
  expect(steps.length).toBe(1);
  expect(steps[0].if).toBeUndefined();
  expect(steps[0]['continue-on-error']).toBeUndefined();
  expect(steps[0].run).toBe('bun test --timeout=180000 test/privacy-entity-atomicity.test.ts');
  expect(steps[0].env).toEqual({ GBRAIN_TEST_RUST_ADDON_REQUIRED: '1', GBRAIN_TEST_RUST_ARM: '1', GBRAIN_TEST_RUST_MU_ARM: 'env' });
  const fixture = readFileSync(join(root, 'test/privacy-entity-atomicity.test.ts'), 'utf8');
  expect(fixture).not.toMatch(/test\.(skip|todo)|skipIf|parityTest\(/);
  expect(fixture).toContain("rerun: 'written'");
  expect(fixture).toContain('expect(got).toEqual(want)');
});
