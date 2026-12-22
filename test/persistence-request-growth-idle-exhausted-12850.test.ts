/**
 * #12850: persistence_request_growth must report days_to_exhaustion=0 and warn when used >= limit
 * even on an idle scope whose 7-day admission rate is 0.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { requestGrowthCheck } from '../src/commands/doctor/checks/persistence-requests.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('persistence.limits.brain_lifetime_ids', '80');
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

test('idle scope at or past lifetime limit warns with days_to_exhaustion=0; below limit stays ok/null', async () => {
  const results: Array<{ used: number; status: string; days: unknown; hasCmd: boolean }> = [];
  for (const used of [79, 80, 81]) {
    await engine.executeRaw(
      `INSERT INTO persistence_counters(key, lifetime_ids) VALUES ('brain', $1)
       ON CONFLICT (key) DO UPDATE SET lifetime_ids = EXCLUDED.lifetime_ids`,
      [used],
    );
    const check = await requestGrowthCheck(engine);
    const details = check.details as { scopes?: Array<{ scope: string; days_to_exhaustion: number | null; per_day: number }>; commands?: string[] };
    const brain = details?.scopes?.find((s) => s.scope === 'brain');
    expect(brain?.per_day).toBe(0);
    results.push({
      used,
      status: check.status,
      days: brain?.days_to_exhaustion,
      hasCmd: (details?.commands ?? []).some((c) => c.includes('persistence.limits.brain_lifetime_ids')),
    });
  }
  expect(results).toEqual([
    { used: 79, status: 'ok', days: null, hasCmd: false },
    { used: 80, status: 'warn', days: 0, hasCmd: true },
    { used: 81, status: 'warn', days: 0, hasCmd: true },
  ]);
});
