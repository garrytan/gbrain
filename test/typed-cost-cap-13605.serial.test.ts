/**
 * A spending limit the user typed holds. `--max-cost-usd` is one of its spellings for every paid command, and
 * `gbrain skillopt --all --max-usd off` lifts the cap of each skill, not the ceiling of the whole run.
 * Serial: mock.module replaces the optimizer, which would call a model.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { embedSlugTarget } from '../src/commands/embed-slug-args.ts';
import { derivedCapExhaustedError, parseConsentFlags, requireConsent } from '../src/core/consent.ts';
import { noteEmbedCostStop } from '../src/core/embed-cost-cap.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-typed-cap-'));
for (const name of ['a', 'b', 'c']) {
  mkdirSync(join(home, name));
  writeFileSync(join(home, name, 'skillopt-benchmark.jsonl'), '{}\n');
}
const given: Array<{ cap: number; source: string }> = [];
let spends: number[] = [];
const orchestrator = await import('../src/core/skillopt/orchestrator.ts');
mock.module('../src/core/skillopt/orchestrator.ts', () => ({
  ...orchestrator,
  runSkillOpt: async ({ maxCostUsd, maxCostSource }: { maxCostUsd: number; maxCostSource: string }) => {
    const spent = spends[given.length] ?? maxCostUsd;
    given.push({ cap: maxCostUsd, source: maxCostSource });
    return { outcome: 'no_improvement', receipt: { final_cost_usd: spent } };
  },
}));
afterAll(() => { mock.restore(); rmSync(home, { recursive: true, force: true }); });

describe('--max-cost-usd', () => {
  const run = (args: string[]) => requireConsent({ command: 'embed', effects: ['paid'], actor: 'agent', what: 'Embed', why: 'It costs money.', risk: 'Spends money.',
    user_message: 'OK?', argv: ['gbrain', 'embed', ...args], est_usd: 20, args } as never, { interactive: false, preapprovals: {}, note: () => {} });

  for (const flag of ['--max-usd', '--max-cost', '--max-cost-usd']) {
    test(`${flag} is the limit of the run, also next to --yes`, async () => {
      for (const args of [[flag, '1.50'], [`${flag}=1.50`]]) {
        expect(await run(['--stale', '--yes', ...args])).toMatchObject({ cap_usd: 1.5, cap_source: 'user' });
        expect(await run(['--stale', ...args])).toMatchObject({ cap_usd: 1.5, via: 'max_usd' });
      }
      for (const value of ['1,50', '$1', '0']) await expect(run(['--stale', '--yes', flag, value])).rejects.toThrow(`${flag} must be an amount in USD above 0`);
      expect(parseConsentFlags([flag, 'off'])).toMatchObject({ maxUsd: null, unreadableCap: null });
    });

    test(`${flag} and its amount are not read as a page name, and a command that goes on leaves them out`, () => {
      expect(embedSlugTarget([flag, '1', 'people/alice-example'])).toBe('people/alice-example');
      const stop: Record<string, unknown> = {};
      noteEmbedCostStop(stop as never, { reason: 'cost', cap: 1, spent: 1 } as never, ['--stale', '--yes', flag, '1', '--source', 'notes', `${flag}=1`]);
      expect(stop.resume_command).toBe('gbrain embed --stale --source notes');
      expect(derivedCapExhaustedError({ command: 'embed', argv: ['gbrain', 'embed', '--stale', flag, '1'], spentUsd: 1, capUsd: 1 }).fix?.argv)
        .toEqual(['gbrain', 'embed', '--stale', '--max-usd', '2.00']);
    });
  }
});

describe('gbrain skillopt --all', () => {
  const all = async (...flags: string[]) => {
    const { runSkillOptCommand } = await import('../src/commands/skillopt.ts');
    const { exit, stderr } = process;
    const write = stderr.write;
    process.exit = (() => { throw new Error('exit'); }) as never;
    stderr.write = () => true;
    try {
      await expect(runSkillOptCommand({ kind: 'pglite', getConfig: async () => null } as never, ['--all', '--skills-dir', home, '--no-mutate', ...flags])).rejects.toThrow('exit');
    } finally { process.exit = exit; stderr.write = write; }
    return given.map(run => run.cap);
  };
  beforeEach(() => { given.length = 0; spends = []; });

  test('without a cap per skill, each skill gets what is left of the ceiling', async () => {
    spends = [2, 0.5];
    expect(await all('--max-usd', 'off', '--brain-wide-max-cost-usd', '3')).toEqual([3, 1, 0.5]);
    expect(given[0]!.source).toBe('user');
  });

  test('the ceiling of $10 holds too, as a default one', async () => {
    expect(await all('--no-max-cost')).toEqual([10]);
    expect(given[0]!.source).toBe('default');
  });

  test('a cap per skill still applies below the ceiling', async () => {
    expect(await all('--max-usd', '2', '--brain-wide-max-cost-usd', '5')).toEqual([2, 2, 1]);
  });
});
