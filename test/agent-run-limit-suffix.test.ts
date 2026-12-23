import { expect, test } from 'bun:test';
import { __testing } from '../src/commands/agent.ts';

function outcome(option: string, value: string): string {
  try {
    __testing.parseRunFlags([option, value, 'compare leaves']);
    return 'accepted';
  } catch (error) {
    return error instanceof Error ? error.message : 'unknown';
  }
}

test('malformed, zero, negative, float, and unsafe integer run limits are rejected naming the flag (#12979)', () => {
  for (const flag of ['--max-turns', '--timeout-ms']) {
    for (const bad of ['4x', '75ms', '1.5', '0', '-1', '1e3', '99999999999999999999']) {
      const msg = outcome(flag, bad);
      expect(msg).not.toBe('accepted');
      expect(msg).toContain(flag);
    }
  }
});

test('positive integers still set the limits (#12979)', () => {
  const { flags } = __testing.parseRunFlags(['--max-turns', '4', '--timeout-ms', '75', 'compare leaves']);
  expect(flags.maxTurns).toBe(4);
  expect(flags.timeoutMs).toBe(75);
});
