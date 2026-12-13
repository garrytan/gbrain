/**
 * Which refusals fail a Rust transaction as a failed statement (src/core/rust-engine/failed-statement.ts `isStatementInputError`).
 *
 *  - Contract: a refusal of a statement's input (SQLSTATE class 22 or 23 in `code`, or the store's `invalid_argument` with the
 *    text of a date or timestamp cast, a range or an int4 refusal) is a statement error whatever member raised it; every other
 *    error (a capability refusal, another `invalid_argument`, the aborted-transaction error, a lock or deadline error) is not.
 *  - Regression: a list of two member names decided this, so a timeline write, a store method or a read that refused its
 *    input left the transaction open on Rust and aborted it on PGLite and Postgres.
 *  - Why existing coverage misses it: the parity case (statement-errors-abort-transaction.test.ts) needs the addon, and
 *    pins the members it names, not the classes; a code the store gives later (an int4 id as 22003) is covered here.
 *  - Seam: the pure classifier; no engine.
 */
import { describe, expect, test } from 'bun:test';
import { isStatementInputError } from '../src/core/rust-engine/failed-statement.ts';

const error = (code: string | undefined, message = 'x') => Object.assign(new Error(message), code === undefined ? {} : { code });

describe('isStatementInputError', () => {
  test.each(['22003', '22007', '22008', '22009', '22021', '22P02', '23503', '23505', '23514', '22012', '23502'])('SQLSTATE %s is a refused statement input', (code) => {
    expect(isStatementInputError(error(code))).toBe(true);
  });

  test.each([
    'invalid input syntax for type date: "not-a-date"',
    'invalid input syntax for type timestamp with time zone: "oops"',
    'date/time field value out of range: "2026-13-01"',
    'value "2147483648" is out of range for type integer',
    'integer out of range',
    'removeTimelineRows: id must be an integer in the int4 range, got 2147483648',
  ])('invalid_argument "%s" is a refused statement input', (message) => {
    expect(isStatementInputError(error('invalid_argument', message))).toBe(true);
  });

  test.each([
    ['invalid_argument', 'insertFact: claim_value must be finite'],
    ['engine_capability_missing', 'value "2147483648" is out of range for type integer'],
    ['invalid_state', 'the transaction is aborted: a statement was refused'],
    ['25P02', 'current transaction is aborted'],
    ['40001', 'could not serialize access'],
    ['40P01', 'deadlock detected'],
    ['57014', 'canceling statement due to statement timeout'],
    ['P0001', 'managed writer guard'],
    ['21000', 'more than one row returned by a subquery'],
    ['24000', 'invalid cursor state'],
    ['2200', 'too short'],
    ['220033', 'too long'],
  ])('%s "%s" is not', (code, message) => {
    expect(isStatementInputError(error(code, message))).toBe(false);
  });

  test('a message with no code, and a non-error, are not', () => {
    expect(isStatementInputError(error(undefined, 'invalid input syntax for type date'))).toBe(false);
    expect(isStatementInputError('22003')).toBe(false);
    expect(isStatementInputError(null)).toBe(false);
    expect(isStatementInputError(undefined)).toBe(false);
  });
});
