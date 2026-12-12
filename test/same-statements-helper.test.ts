import { describe, expect, test } from 'bun:test';
import { sameStatements } from './helpers/same-statements.ts';

const call = (text: string, params: unknown[] | undefined = []) => ({ text, params });

describe('sameStatements pins SQL byte for byte inside literals and collapses only layout whitespace', () => {
  test('a different run of whitespace between tokens is the same statement', () => {
    sameStatements([call('SELECT a,\n   b FROM t\tWHERE x = $1', ['v'])], [call('SELECT a, b FROM t WHERE x = $1', ['v'])]);
  });

  test('a changed space inside a quoted literal is a different statement', () => {
    expect(() => sameStatements([call("SELECT 'a b' AS c")], [call("SELECT 'a  b' AS c")])).toThrow();
    expect(() => sameStatements([call("SELECT 'a\nb' AS c")], [call("SELECT 'a b' AS c")])).toThrow();
    expect(() => sameStatements([call('SELECT "a b" FROM t')], [call('SELECT "a  b" FROM t')])).toThrow();
  });

  test('a changed space inside a bound value is a different statement', () => {
    expect(() => sameStatements([call('SELECT $1', ['a b'])], [call('SELECT $1', ['a  b'])])).toThrow();
  });

  test('a different literal is a different statement', () => {
    expect(() => sameStatements([call("SELECT 'a'")], [call("SELECT 'b'")])).toThrow();
  });
});
