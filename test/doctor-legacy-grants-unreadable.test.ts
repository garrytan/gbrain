import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildChecks } from '../src/commands/doctor.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw('CREATE ROLE report_reader');
  await engine.executeRaw('GRANT USAGE ON SCHEMA public TO report_reader');
  await engine.executeRaw('GRANT SELECT ON ALL TABLES IN SCHEMA public TO report_reader');
  await engine.executeRaw('REVOKE SELECT ON access_tokens FROM report_reader');
});
afterAll(async () => { await engine.disconnect(); });

test('an unreadable grant table warns and keeps the connection result', async () => {
  const names = 'connection,legacy_token_grant_shape';
  await engine.executeRaw('SET ROLE report_reader');
  let checks: Array<{ name: string; status: string; message: string }> = [];
  try {
    checks = (await buildChecks(engine, ['--only', names, '--json']).catch(() => [])) as typeof checks;
  } finally {
    await engine.executeRaw('RESET ROLE');
  }
  expect(checks).toContainEqual(expect.objectContaining({ name: 'connection', status: 'ok' }));
  expect(checks).toContainEqual(expect.objectContaining({
    name: 'legacy_token_grant_shape', status: 'warn', message: expect.stringContaining('permission denied'),
  }));
});
