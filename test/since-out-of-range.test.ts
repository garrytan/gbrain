/**
 * `--since` refuses an instant before 0001-01-01 instead of crashing.
 *
 * A relative age past the JavaScript date range (`99999999999999d`) made parseSince throw a bare
 * `RangeError: Invalid Date`, and one that lands before year 1 (`800000d`) printed as a signed year
 * (`-000164-…`) that the brain's SQL refuses. Both must get the flag's usual parse error, while every
 * age and date from year 1 on keeps parsing.
 */

import { describe, test, expect } from 'bun:test';
import { parseSince } from '../src/core/since.ts';

describe('parseSince refuses instants before 0001-01-01', () => {
  for (const bad of ['99999999999999d', '99999999999999999999d', '9999999999999999h', '800000d', '100000000d']) {
    test(`${bad} is refused with the flag's parse error`, () => {
      expect(() => parseSince(bad)).toThrow(/^--since: could not parse/);
    });
  }

  test('an ISO date in year 0 is refused', () => {
    expect(() => parseSince('0000-06-15')).toThrow(/^--since: could not parse/);
  });

  test('719162 days before 1970 is 0001-01-01, one day more is refused', () => {
    expect(parseSince('719162d', '--since', 0)).toBe('0001-01-01T00:00:00.000Z');
    expect(() => parseSince('719163d', '--since', 0)).toThrow(/^--since: could not parse/);
  });

  test('ordinary ages and dates are unchanged', () => {
    expect(parseSince('7d', '--since', Date.UTC(2026, 11, 13))).toBe('2026-12-06T00:00:00.000Z');
    expect(parseSince('0001-01-01')).toBe('0001-01-01T00:00:00.000Z');
  });
});
