/**
 * `--since` refuses out-of-range instants instead of throwing RangeError or emitting signed years that SQL rejects.
 */
import { describe, expect, test } from 'bun:test';
import { parseSince } from '../src/core/since.ts';

describe('parseSince refuses out-of-range instants', () => {
  for (const bad of ['99999999999999d', '99999999999999999999d', '9999999999999999h', '800000d', '100000000d']) {
    test(`${bad} throws the flag parse error`, () => {
      expect(() => parseSince(bad)).toThrow(/^--since: could not parse/);
    });
  }

  for (const badIso of ['0000-06-15', '0001-01-01T00:00:00+02:00', '9999-12-31T23:59:59-02:00']) {
    test(`ISO instant ${badIso} outside 0001..9999 UTC is refused`, () => {
      expect(() => parseSince(badIso)).toThrow(/^--since: could not parse/);
    });
  }

  test('exact year-1 boundary accepts 0001-01-01 and refuses one day earlier', () => {
    expect(parseSince('719162d', '--since', 0)).toBe('0001-01-01T00:00:00.000Z');
    expect(() => parseSince('719163d', '--since', 0)).toThrow(/^--since: could not parse/);
  });

  test('ordinary ages and valid boundary ISO instants still parse', () => {
    expect(parseSince('7d', '--since', Date.UTC(2026, 11, 13))).toBe('2026-12-06T00:00:00.000Z');
    expect(parseSince('0001-01-01')).toBe('0001-01-01T00:00:00.000Z');
    expect(parseSince('9999-12-31T23:59:59.999Z')).toBe('9999-12-31T23:59:59.999Z');
  });
});
