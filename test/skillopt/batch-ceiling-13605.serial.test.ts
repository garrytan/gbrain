/**
 * #13605: `gbrain skillopt --all --max-usd off` lifts the cap of each skill,
 * not the ceiling of the whole run. Each skill has to get what is left of it.
 * Serial: mock.module replaces the optimizer, which would call a model.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const skillsDir = mkdtempSync(join(tmpdir(), 'gbrain-skillopt-ceiling-'));
for (const name of ['a', 'b', 'c']) {
  mkdirSync(join(skillsDir, name));
  writeFileSync(join(skillsDir, name, 'skillopt-benchmark.jsonl'), '{}\n');
}
const given: number[] = [];
let spends: number[] = [];
mock.module('../../src/core/skillopt/orchestrator.ts', () => ({
  runSkillOpt: async ({ maxCostUsd }: { maxCostUsd: number }) => {
    const spent = spends[given.length] ?? maxCostUsd;
    given.push(maxCostUsd);
    return { outcome: 'no_improvement', receipt: { final_cost_usd: spent } };
  },
}));
const { runBatchAll } = await import('../../src/core/skillopt/batch.ts');
const batch = (perSkillMaxCostUsd: number, brainWideMaxCostUsd: number) => runBatchAll({
  engine: {}, skillsDir, perSkillMaxCostUsd, brainWideMaxCostUsd, optimizerModel: 'example:m', targetModel: 'example:m', judgeModel: 'example:m',
} as unknown as Parameters<typeof runBatchAll>[0]);

beforeEach(() => { given.length = 0; spends = []; });
afterAll(() => { mock.restore(); rmSync(skillsDir, { recursive: true, force: true }); });

test('without a cap per skill, each skill gets what is left of the ceiling', async () => {
  spends = [2, 0.5];
  await batch(0, 3);
  expect(given).toEqual([3, 1, 0.5]);
});

test('without a cap per skill, a spent ceiling stops the run', async () => {
  expect(await batch(0, 3)).toMatchObject({ skills_run: 1, cumulative_cost_usd: 3, brain_wide_cap_reached: true });
});

test('a cap per skill still applies below the ceiling', async () => {
  await batch(2, 5);
  expect(given).toEqual([2, 2, 1]);
});
