/**
 * #11056: `secret_store` doctor check must report warn (unknown health) on
 * permission-denied or non-missing-table read failures, while keeping absent
 * tables (42P01) as ok.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { secretStoreCheck } from '../src/commands/doctor/checks/secret-store.ts';

function runWithError(error: Error) {
  // The store reads go through typed engine members (both engines and the Rust engine serve them), not raw SQL.
  const fail = async () => { throw error; };
  const engine = { countSecretsByRule: fail, listSecretKeysInUse: fail, countUnreferencedSecretEntries: fail } as unknown as BrainEngine;
  return secretStoreCheck({ engine } as unknown as DoctorContext);
}

describe('doctor secret_store read failure (#11056)', () => {
  test('permission denied (42501) reports warn with unknown health, not absent tables', async () => {
    const denied = Object.assign(new Error('permission denied for table secret_store'), { code: '42501' });
    const check = await runWithError(denied);
    expect(check.status).toBe('warn');
    expect(check.fix_unavailable_reason).toBe('check_errored');
    expect(check.message).toContain('Health is unknown');
    expect(check.message).not.toContain('not there yet');
  });

  test('absent secret_store table (42P01) stays ok', async () => {
    const missing = Object.assign(new Error('relation "secret_store" does not exist'), { code: '42P01', table_name: 'secret_store' });
    const check = await runWithError(missing);
    expect(check.status).toBe('ok');
  });

  test('absent secret_store_occurrence table (42P01) stays ok', async () => {
    const missing = Object.assign(new Error('relation "secret_store_occurrence" does not exist'), { code: '42P01', table_name: 'secret_store_occurrence' });
    const check = await runWithError(missing);
    expect(check.status).toBe('ok');
  });
});
