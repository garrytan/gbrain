import { describe, expect, test } from 'bun:test';
import { mapSettingsError, mapStoreError } from '../src/core/rust-engine/store-errors.ts';

describe('transaction settings store errors', () => {
  test('maps a rollback-only store transaction to Postgres in_failed_sql_transaction', () => {
    const mapped = mapSettingsError(
      Object.assign(new Error('the transaction is aborted: a failed statement left it rollback-only'), { code: 'invalid_state' }),
      'markTransactionReadOnly',
    ) as Error & { code?: string };

    expect(mapped).toMatchObject({
      code: '25P02',
      message: 'current transaction is aborted, commands ignored until end of transaction block',
    });
  });

  test('delegates a non-aborted settings rejection to the general store mapper', () => {
    const error = Object.assign(new Error('store has closed'), { code: 'store_closed' });
    const member = 'markTransactionReadOnly';
    const mapped = mapSettingsError(error, member) as Error & { code?: string };
    const expected = mapStoreError(error, { member }) as Error & { code?: string };

    expect(mapped).toEqual(expected);
    expect(mapped).toMatchObject({ code: 'engine_closed' });
  });
});
