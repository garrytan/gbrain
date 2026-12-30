import { describe, test, expect } from 'bun:test';
import { chunkerStamp, GRAMMAR_REVISIONS } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';

const STAMP_BEFORE_KOTLIN_TYPE_ALIAS = '8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1';

describe('Kotlin type alias emission rule carries a grammar revision', () => {
  test('kotlin carries grammar revision 1', () => {
    expect(GRAMMAR_REVISIONS.kotlin).toBe(1);
  });

  test('chunkerStamp differs from pre-alias stamp and drifts only for kotlin', () => {
    expect(chunkerStamp()).not.toBe(STAMP_BEFORE_KOTLIN_TYPE_ALIAS);
    expect(grammarOnlyDrift(STAMP_BEFORE_KOTLIN_TYPE_ALIAS, chunkerStamp())).toEqual(new Set(['kotlin']));
  });
});
