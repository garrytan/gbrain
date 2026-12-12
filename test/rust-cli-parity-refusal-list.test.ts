/**
 * A typed refusal in a Rust CLI run must name a member of the documented unsupported list.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: test/rust-cli-parity.serial.test.ts cannot pass a command that was newly refused.
 * 2. Fails when: a capability refusal names a member the unsupported list does not hold, or a member the store serves.
 * 3. Existing coverage: test/rust-cli-parity-refusals.test.ts covers the other ways a run can fail to answer.
 * 4. Seams: none. Fabricated CLI runs; no addon, no database.
 */
import { describe, expect, test } from 'bun:test';
import { classifyRustRun, type Run } from './rust-cli-parity-compare.ts';

const run = (stdout: string, exitCode = 0): Run => ({ exitCode, stdout, stderr: '' });

describe('what the CLI parity test does with a refusal that names a member', () => {
  const refusal = (detail: string) => run(JSON.stringify({ code: 'engine_capability_missing', detail }), 1);
  // `executeRaw` is a member the Rust engine does not serve; `getPage` is one it does.
  const options = { setupSelectedRust: true, isUnsupportedMember: (member: string) => member === 'executeRaw' };

  test('a member of the documented unsupported list passes', () => {
    expect(classifyRustRun(refusal('member=executeRaw'), options).failure).toBeNull();
  });

  test('NEGATIVE: a refusal that names a member the documented list does not hold', () => {
    const verdict = classifyRustRun(refusal('member=notAMember'), options);
    expect(verdict.failure).not.toBeNull();
  });

  test('NEGATIVE: a claimed command newly refused (the refusal names a member the store serves)', () => {
    const verdict = classifyRustRun(refusal('member=getPage'), options);
    expect(verdict.state).toBe('refused');
    expect(verdict.failure).not.toBeNull();
  });
});
