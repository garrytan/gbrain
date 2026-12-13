import { describe, expect, mock, test } from 'bun:test';
import { loadOperation } from '../src/core/operation-load.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { findInvalidParam, normalizeOptionalParams, schemaInvalidParams } from '../src/mcp/validate-params.ts';

const cases = [
  ...['code_callers', 'code_callees', 'code_blast'].map(name => ({
    name, args: { symbol: 'example' }, key: 'source_id', valid: 'default',
  })),
  { name: 'code_flow', args: { entry_point: 'example' }, key: 'source_id', valid: 'default' },
  { name: 'get_backlinks', args: { slug: 'notes/example' }, key: 'type', valid: 'note' },
  { name: 'get_backlinks', args: { slug: 'notes/example', group: 'page' }, key: 'type', valid: 'untyped' },
];

for (const { name, args, key, valid } of cases) {
  const op = (await loadOperation(name))!;
  describe(`${name} ${key}${'group' in args ? ' by page' : ''}`, () => {
    for (const value of ['', ' \t ']) {
      test(`argument validation rejects ${JSON.stringify(value)} instead of dropping it`, () => {
        const params = normalizeOptionalParams(op, { ...args, [key]: value });
        const failure = findInvalidParam(op, params);
        expect(failure?.param).toBe(key);
        expect(schemaInvalidParams(op, failure!, { remote: !op.localOnly }, params).code).toBe('invalid_params');
      });

      test(`direct calls reject ${JSON.stringify(value)} before consulting the engine`, async () => {
        const access = mock(() => { throw new Error('unexpected engine access'); });
        const ctx = { remote: false, sourceId: 'default', engine: new Proxy({}, { get: access }) } as OperationContext;
        await expect(op.handler(ctx, { ...args, [key]: value })).rejects.toMatchObject({ code: 'invalid_params' });
        expect(access).not.toHaveBeenCalled();
      });
    }

    test('omitted, null and valid selectors keep their existing meaning', () => {
      for (const params of [args, { ...args, [key]: valid }]) {
        expect(normalizeOptionalParams(op, params)).toEqual(params);
        expect(findInvalidParam(op, params)).toBeNull();
      }
      expect(normalizeOptionalParams(op, { ...args, [key]: null })).toEqual(args);
    });
  });
}

test('other optional strings still normalize empty strings away', async () => {
  const op = (await loadOperation('get_backlinks'))!;
  expect(normalizeOptionalParams(op, { slug: 'notes/example', cursor: '' }))
    .toEqual({ slug: 'notes/example' });
});
