/**
 * #11587: `doctor --help` called `--only` unconditionally read-only, while `fence_integrity`
 * persists its scan cursor in op_checkpoints so the next run resumes where it stopped.
 */
import { describe, expect, test } from 'bun:test';
import { help } from '../src/cli/help/doctor.ts';

describe('doctor --only help accuracy (#11587)', () => {
  test('--only names fence_integrity as the lone cursor-persisting exception to read-only', () => {
    const only = help.flags?.find((f) => f.name === '--only');
    expect(only).toBeDefined();
    expect(only?.desc.startsWith('Read-only:')).toBe(false);
    expect(only?.desc).toContain('fence_integrity');
    expect(only?.desc).toContain('scan position');
  });

  test('neighboring read-only flags keep their read-only description', () => {
    const alert = help.flags?.find((f) => f.name === '--alert');
    const plan = help.flags?.find((f) => f.name === '--remediation-plan');
    expect(alert?.desc).toContain('Read-only.');
    expect(plan?.desc.startsWith('Read-only:')).toBe(true);
  });
});
