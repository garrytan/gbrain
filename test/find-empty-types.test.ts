import { describe, expect, test } from 'bun:test';
import { findPagesOperations } from '../src/core/ops/find-pages.ts';
import { opFlagValue } from '../src/cli/op-param-values.ts';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';

describe('#12908 / #12278: CLI gbrain find rejects explicit empty --types while preserving op empty-array contract', () => {
  const findOp = findPagesOperations.find(op => op.name === 'find_pages')!;

  test('CLI opFlagValue rejects --types [] and blank comma lists with invalid_params while accepting valid types', () => {
    const runFlag = (raw: string) => {
      try {
        opFlagValue(findOp, 'types', findOp.params.types, raw, undefined);
        return 'accepted';
      } catch (err) {
        expect(err).toBeInstanceOf(OperationError);
        return (err as OperationError).code;
      }
    };

    expect(runFlag('person')).toBe('accepted');
    expect(runFlag('["person","company"]')).toBe('accepted');
    expect(runFlag('[]')).toBe('invalid_params');
    expect(runFlag('   ')).toBe('invalid_params');
    expect(runFlag(' , ')).toBe('invalid_params');
    expect(runFlag('')).toBe('invalid_params');
  });

  test('find_pages handler keeps omitted and empty-array types unfiltered (#10825) while rejecting blank selectors', async () => {
    const ctx = {
      remote: false,
      sourceId: 'default',
      engine: { findPages: async () => ({ rows: [], total: 0 }) },
    } as unknown as OperationContext;

    const run = async (params: Record<string, unknown>) => {
      try {
        await findOp.handler(ctx, { pattern: 'saffron', ...params });
        return 'accepted';
      } catch (err) {
        return (err as { code?: string }).code ?? 'error';
      }
    };

    expect(await run({})).toBe('accepted');
    expect(await run({ types: [] })).toBe('accepted');
    expect(await run({ types: ['person'] })).toBe('accepted');
    expect(await run({ types: [''] })).toBe('invalid_params');
    expect(await run({ type: ' , ' })).toBe('invalid_params');
  });
});
