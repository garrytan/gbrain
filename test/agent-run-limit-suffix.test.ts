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

test('trailing letters on a run limit are rejected naming the flag', () => {
  expect(outcome('--max-turns', '4x')).toContain('--max-turns');
  expect(outcome('--timeout-ms', '75ms')).toContain('--timeout-ms');
});

test('plain integers still set the limits', () => {
  const { flags } = __testing.parseRunFlags(['--max-turns', '4', '--timeout-ms', '75', 'compare leaves']);
  expect(flags.maxTurns).toBe(4);
  expect(flags.timeoutMs).toBe(75);
});
