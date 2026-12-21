import { describe, expect, test } from 'bun:test';
import { findPagesOperations } from '../src/core/ops/find-pages.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

describe('#12908: find_pages rejects explicit empty types array', () => {
  test('types=[] throws invalid_params just like blank type string while omitted types succeeds', async () => {
    const findOp = findPagesOperations.find(op => op.name === 'find_pages')!;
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
    expect(await run({ types: ['person'] })).toBe('accepted');
    expect(await run({ types: '' })).toBe('invalid_params');
    expect(await run({ types: [] })).toBe('invalid_params');
    expect(await run({ type: [] })).toBe('invalid_params');
  });
});
