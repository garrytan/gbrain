import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildChecks } from '../src/commands/doctor.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('an unreadable counter table keeps the successful connection check', async () => {
  const args = ['--only', 'connection,sync_soak_counters', '--budget-ms', '0', '--json'];
  const before = await buildChecks(engine, args);
  expect(before.find(c => c.name === 'sync_soak_counters')?.status).toBe('ok');
  await engine.executeRaw('DROP TABLE op_checkpoints CASCADE');
  const results = await buildChecks(engine, args).catch(() => [] as Awaited<ReturnType<typeof buildChecks>>);
  expect(results.find(c => c.name === 'connection')?.status).toBe('ok');
  expect(results.find(c => c.name === 'sync_soak_counters')).toMatchObject({ status: 'warn', details: { health: 'unknown' } });
});
