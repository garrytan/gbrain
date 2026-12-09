/** Contract: database clocks are parseable UTC instants; statement timeout rejects unsafe inputs and accepts local nonnegative values. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('database clock returns a current UTC instant without freezing between reads', {
  methods: ['readDatabaseClock'],
}, async engine => {
  const before = Date.now();
  const first = await engine.readDatabaseClock();
  const second = await engine.readDatabaseClock();
  expect(first).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  expect(Number.isFinite(Date.parse(first))).toBe(true);
  expect(Date.parse(first)).toBeGreaterThanOrEqual(before - 1000);
  expect(Date.parse(second)).toBeGreaterThanOrEqual(Date.parse(first));
  expect(Date.parse(second)).toBeLessThanOrEqual(Date.now() + 1000);
  return 'current UTC clock';
});
parityTest('local statement timeout rejects unsafe inputs and accepts zero and positive values', {
  methods: ['setLocalStatementTimeout'],
}, async engine => {
  for (const ms of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(engine.setLocalStatementTimeout(ms)).rejects.toThrow('non-negative integer');
  }
  await engine.setLocalStatementTimeout(10000);
  await engine.setLocalStatementTimeout(0);
  return 'validated local timeout';
});
