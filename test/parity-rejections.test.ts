/**
 * Negative controls for the engine-parity rejection oracle (test/helpers/parity-rejections.ts). A case that uses the
 * oracle must fail when an engine answers an invalid input with a panic-derived `internal_error`, a typed capability
 * refusal or a JavaScript runtime error, even when that error's message reads like the SQL error the case expects.
 */
import { describe, expect, test } from 'bun:test';
import { REFUSAL_MARK, rejectionOf, settleRejection } from './helpers/parity-rejections.ts';

const coded = (message: string, code: unknown) => Object.assign(new Error(message), { code });
const rejecting = (error: unknown) => async (): Promise<never> => { throw error; };

describe('settleRejection fails the case for an error that is not an input rejection', () => {
  test('a panic-derived internal_error with the expected foreign-key message fails', async () => {
    const panic = coded('insert or update on table "take_horizons" violates foreign key constraint "take_horizons_take_id_fkey"', 'internal_error');
    await expect(settleRejection(rejecting(panic))).rejects.toThrow(/panic-derived internal_error/);
  });

  test('a panic-derived internal_error with the expected bigint cast message fails', async () => {
    const panic = coded('invalid input syntax for type bigint: "1.5"', 'internal_error');
    await expect(settleRejection(rejecting(panic))).rejects.toThrow(/panic-derived internal_error/);
  });

  test('a typed capability refusal fails, by code and by the suite mark', async () => {
    await expect(settleRejection(rejecting(coded('no store member', 'engine_capability_missing')))).rejects.toThrow(REFUSAL_MARK);
    await expect(settleRejection(rejecting(new Error(`readPageKind: ${REFUSAL_MARK} (no member)`)))).rejects.toThrow(REFUSAL_MARK);
  });

  test('a JavaScript runtime error fails: an unchecked toISOString on an impossible day is a RangeError, not 22008', async () => {
    const unchecked = async () => new Date('2026-13-01T00:00:00Z').toISOString();
    await expect(settleRejection(unchecked)).rejects.toThrow(/JavaScript RangeError/);
    await expect(settleRejection(rejecting(new TypeError('x is undefined')))).rejects.toThrow(/JavaScript TypeError/);
  });

  test('a code that is not a string fails', async () => {
    await expect(settleRejection(rejecting(coded('odd', 23503)))).rejects.toThrow(/code is not a string/);
  });
});

describe('settleRejection answers an ordinary rejection with its structured code', () => {
  test('a SQLSTATE stays exactly as thrown, with no class-code translation', async () => {
    expect(await settleRejection(rejecting(coded('invalid input syntax for type bigint: "1.5"', '22P02')))).toEqual({ rejected: true, code: '22P02' });
    expect(await settleRejection(rejecting(coded('violates foreign key constraint', 'constraint_violation')))).toEqual({ rejected: true, code: 'constraint_violation' });
    expect(await settleRejection(rejecting(coded('uuid', 'invalid_argument')))).toEqual({ rejected: true, code: 'invalid_argument' });
  });

  test('a plain Error with no code answers code null, and a value answers the value', async () => {
    expect(await settleRejection(rejecting(new Error('readRowTrustTier: unknown table x')))).toEqual({ rejected: true, code: null });
    expect(await settleRejection(async () => null)).toEqual({ value: null });
    expect(await settleRejection(async () => ({ trust_tier: 'agent' }))).toEqual({ value: { trust_tier: 'agent' } });
  });

  test('rejectionOf reads the same rules synchronously', () => {
    expect(rejectionOf(coded('x', '23514'))).toEqual({ code: '23514' });
    expect(() => rejectionOf(coded('new row for relation "take_horizons" violates check constraint "take_horizons_basis_check"', 'internal_error'))).toThrow(/internal_error/);
  });
});
