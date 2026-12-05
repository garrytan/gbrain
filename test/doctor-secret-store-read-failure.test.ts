import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { secretStoreCheck } from '../src/commands/doctor/checks/secret-store.ts';

function run(error: Error) {
  const engine = { executeRaw: async () => { throw error; } } as unknown as BrainEngine;
  return secretStoreCheck({ engine } as unknown as DoctorContext);
}

test('a denied read does not imply that secret store tables are absent', async () => {
  const denied = Object.assign(new Error('permission denied for table secret_store'), { code: '42501' });
  const check = await run(denied);
  expect(check.status).toBe('warn');
  expect(check.message).toContain('Health is unknown');
  expect(check.message).not.toContain('not there yet');
});

test('an absent secret_store table stays ok', async () => {
  const missing = Object.assign(new Error('relation "secret_store" does not exist'), { code: '42P01', table_name: 'secret_store' });
  expect((await run(missing)).status).toBe('ok');
});
