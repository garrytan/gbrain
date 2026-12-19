/**
 * `gbrain call <tool> '<json>'` with parameters that are not one JSON object is the caller's mistake.
 *
 * The CHANGELOG's exit-code table promises `gbrain call` invalid parameters exit 2 with the error envelope on stdout
 * (agent contract v1, A1). Parameters that did not parse, or parsed to an array, a string, a number or null, threw a
 * bare Error out of runCall instead: the CLI answered `internal_error`, exit 1, nothing on stdout, and a fix telling
 * the agent to run `gbrain doctor`.
 *
 * Nothing here reaches an engine: the parameters are refused before delegation or connect.
 */
import { describe, test, expect, afterEach } from 'bun:test';
import { runCall } from '../src/commands/call.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';

const noEngine = (async () => { throw new Error('the engine must not be opened for parameters that do not parse'); }) as unknown as BrainEngine;

async function call(args: string[]): Promise<{ outs: string[]; exit: number }> {
  const outs: string[] = [];
  _resetCliExitVerdictForTests();
  await runCall(noEngine, args, async payload => { outs.push(payload); });
  return { outs, exit: currentExitCode() };
}

const prior = process.exitCode;
afterEach(() => { _resetCliExitVerdictForTests(); process.exitCode = prior ?? 0; });

describe('gbrain call: parameters that are not one JSON object', () => {
  for (const [label, json] of [
    ['text that does not parse', '{"slug": "people/alice-example"'],
    ['an array', '[]'],
    ['a string', '"people/alice-example"'],
    ['a number', '42'],
    ['null', 'null'],
  ] as const) {
    test(`${label}: invalid_params on stdout, exit 2`, async () => {
      const { outs, exit } = await call(['get_page', json]);
      expect(outs).toHaveLength(1);
      expect(JSON.parse(outs[0]!)).toMatchObject({ code: 'invalid_params', error: 'invalid_params' });
      expect(exit).toBe(2);
    });
  }
});
