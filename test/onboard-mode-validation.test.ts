import { expect, test } from 'bun:test';
import { skilloptOperations } from '../src/core/ops/skillopt.ts';

test('run_onboard rejects unknown modes before the spending cap check', async () => {
  const op = skilloptOperations.find((o) => o.name === 'run_onboard')!;
  async function errorFor(mode: string) {
    try {
      await op.handler({ remote: false, engine: {} } as unknown as Parameters<typeof op.handler>[0], { mode });
      return undefined;
    } catch (error) {
      return error as { code?: string; message?: string };
    }
  }
  const auto = await errorFor('auto');
  expect(auto?.message).toContain('max_usd');
  const err = await errorFor('chek');
  expect(err?.code).toBe('invalid_params');
  expect(err?.message).not.toContain('max_usd');
  expect(err?.message).toMatch(/check.*auto.*auto-with-prompt/);
});
