/**
 * The master-SQL pins compare statements with `sameStatements`: SQL layout may differ, bound values and quoted literals may not.
 */
import { describe, expect, test } from 'bun:test';
import { sameStatements } from './helpers/part7b-74-same-statements.ts';

const same = (a: { text: string; params?: unknown[] }, b: { text: string; params?: unknown[] }) => () => sameStatements([a], [b]);

describe('sameStatements', () => {
  test('ignores SQL layout and bind numbering', () => {
    expect(same({ text: 'SELECT id\n  FROM facts\tWHERE fact = $1 AND source_id = $2', params: ['A claim', 'default'] },
      { text: 'SELECT id FROM facts WHERE fact = $2 AND source_id = $1', params: ['default', 'A claim'] })).not.toThrow();
  });
  test('keeps the IN-to-ANY list binding equivalence', () => {
    expect(same({ text: 'SELECT 1 WHERE source IN ($1, $2)', params: ['a', 'b'] },
      { text: 'SELECT 1 WHERE source = ANY($1::text[])', params: [['a', 'b']] })).not.toThrow();
  });
  test('tells repeated spaces inside a bound value apart', () => {
    expect(same({ text: 'SELECT 1 WHERE fact = $1', params: ['A  claim'] }, { text: 'SELECT 1 WHERE fact = $1', params: ['A claim'] })).toThrow();
  });
  test('tells repeated spaces inside a SQL literal apart', () => {
    expect(same({ text: "SELECT 1 WHERE fact LIKE '%a  b%'" }, { text: "SELECT 1 WHERE fact LIKE '%a b%'" })).toThrow();
  });
  for (const [name, ch] of [['a tab', '\t'], ['U+00A0', '\u00a0'], ['U+FEFF', '\ufeff']] as const) {
    test(`tells ${name} inside a bound value or a literal from a space`, () => {
      expect(same({ text: 'SELECT $1', params: [`a${ch}b`] }, { text: 'SELECT $1', params: ['a b'] })).toThrow();
      expect(same({ text: `SELECT 'a${ch}b'` }, { text: "SELECT 'a b'" })).toThrow();
    });
  }
  test('keeps a doubled quote inside the literal', () => {
    expect(same({ text: "SELECT 'it''s  here'" }, { text: "SELECT 'it''s here'" })).toThrow();
    expect(same({ text: "SELECT  'it''s here' ,\n 1" }, { text: "SELECT 'it''s here' , 1" })).not.toThrow();
  });
});
