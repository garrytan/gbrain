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
afterAll(async () => { await engine.disconnect(); });

test('idle scope at or past its lifetime limit warns with zero days; below it stays unknown', async () => {
  const seen: Array<{ used: number; status: string; days: unknown }> = [];
  for (const used of [79, 80, 81]) {
    await engine.executeRaw(`INSERT INTO persistence_counters(key, lifetime_ids) VALUES ('brain', $1)
      ON CONFLICT (key) DO UPDATE SET lifetime_ids = EXCLUDED.lifetime_ids`, [used]);
    const check = await requestGrowthCheck(engine);
    const scope = (check.details as any)?.scopes?.find((s: any) => s.scope === 'brain');
    seen.push({ used, status: check.status, days: scope?.days_to_exhaustion });
  }
  expect(seen).toEqual([
    { used: 79, status: 'ok', days: null },
    { used: 80, status: 'warn', days: 0 },
    { used: 81, status: 'warn', days: 0 },
  ]);
});
