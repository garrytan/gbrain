import { describe, expect, test } from 'bun:test';
import { operations } from '../src/core/operations.ts';
import { validateParams } from '../src/mcp/validate-params.ts';

describe('validateParams numeric range', () => {
  const list = operations.find(o => o.name === 'list_pages')!;
  const job = operations.find(o => o.name === 'get_job')!;

  test('number beyond the safe-integer range is refused, naming the parameter', () => {
    expect(String(validateParams(list, { offset: 1e21 }))).toContain('"offset"');
    expect(String(validateParams(job, { id: 1e21 }))).toContain('"id"');
  });

  test('ordinary and fractional numbers still pass', () => {
    expect(validateParams(list, { offset: 1.5 })).toBeNull();
    expect(validateParams(list, { offset: 10 })).toBeNull();
  });
});
