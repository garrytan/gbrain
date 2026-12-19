/**
 * #11587: `doctor --help` called `--only` read-only, but `fence_integrity` saves its census position in
 * op_checkpoints on every run (the next run resumes from it; the check's own fix text says so).
 *
 * 1. Protects: the `--only` help names the one check that writes, so an agent told "read-only" is not misled.
 * 2. Fails when: the help again promises read-only without the exception.
 * 3. Real seam: the curated help spec the CLI prints. Synthetic data only.
 */
import { expect, test } from 'bun:test';
import { help } from '../src/cli/help/doctor.ts';

test('--only help names fence_integrity as the exception to read-only', () => {
  const only = help.flags?.find((f) => f.name === '--only');
  expect(only?.desc).toContain('fence_integrity');
  expect(only?.desc).toContain('scan position');
  expect(only?.desc.startsWith('Read-only:')).toBe(false);
});
