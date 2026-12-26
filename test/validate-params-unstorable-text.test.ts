import { describe, expect, test } from 'bun:test';
import { findInvalidParam } from '../src/mcp/validate-params.ts';
import { operationsByName } from '../src/core/operations.ts';

const NUL = String.fromCharCode(0);
const HALF = String.fromCharCode(0xd83d);

describe('unstorable text in tool arguments', () => {
  test('NUL in a read slug is an invalid param', () => {
    const f = findInvalidParam(operationsByName.get_page, { slug: `a${NUL}b` });
    expect(f?.param).toBe('slug');
  });
  test('half a surrogate pair in a write is an invalid param', () => {
    const f = findInvalidParam(operationsByName.put_page, { slug: 'a', content: `hello ${HALF}` });
    expect(f?.param).toBe('content');
  });
  test('half a surrogate pair in a read is still accepted', () => {
    expect(findInvalidParam(operationsByName.get_page, { slug: `a${HALF}` })).toBeNull();
  });
});
