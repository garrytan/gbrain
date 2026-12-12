/**
 * A Rust run of a CLI command that did not answer must fail the parity test unless it is a documented refusal.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: test/rust-cli-parity.serial.test.ts cannot pass a command, or a setup write, that lost Rust support.
 * 2. Fails when: setup selected the Rust engine and a later command reports there is none, a capability refusal names
 *    no member, names a member the unsupported list does not hold, or names a member the store serves (a claimed
 *    command newly refused).
 * 3. Existing coverage: the serial CLI test records these runs in a table and returns; nothing asserted on them.
 * 4. Seams: none. Fabricated CLI runs; no addon, no database.
 */
import { describe, expect, test } from 'bun:test';
import { classifyRustRun, type Run } from './rust-cli-parity-compare.ts';

const run = (stdout: string, exitCode = 0, stderr = ''): Run => ({ exitCode, stdout, stderr });

describe('what the CLI parity test does with a Rust run that did not answer', () => {
  const refusal = (detail: string) => run(JSON.stringify({ code: 'engine_capability_missing', detail }), 1);
  const noEngine = run('', 1, 'Unknown engine type: "rust"');
  // `executeRaw` is a member the Rust engine does not serve; `getPage` is one it does.
  const options = { setupSelectedRust: true, isUnsupportedMember: (member: string) => member === 'executeRaw' };

  test('a run that answered is left to the comparator', () => {
    expect(classifyRustRun(run('{"a":1}'), options)).toEqual({ state: 'ran', member: null, failure: null });
  });

  test('a typed refusal that names a documented unsupported member passes', () => {
    expect(classifyRustRun(refusal('member=executeRaw'), options)).toEqual({ state: 'refused', member: 'executeRaw', failure: null });
  });

  test('NEGATIVE: setup selected Rust, then a command says there is no Rust engine', () => {
    const verdict = classifyRustRun(noEngine, options);
    expect(verdict.state).toBe('no-engine');
    expect(verdict.failure).not.toBeNull();
  });

  test('no-engine before setup selected Rust is reported by the setup test, not here', () => {
    expect(classifyRustRun(noEngine, { ...options, setupSelectedRust: false }).failure).toBeNull();
  });

  test('NEGATIVE: a capability refusal that names no known member', () => {
    const verdict = classifyRustRun(run(JSON.stringify({ code: 'engine_capability_missing' }), 1), options);
    expect(verdict.state).toBe('refused');
    expect(verdict.failure).not.toBeNull();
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
