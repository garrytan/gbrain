import { expect, test } from 'bun:test';
import { findPagesOperations } from '../src/core/ops/find-pages.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

test('a supplied empty list fails the same selector check as blank text', async () => {
  const find = findPagesOperations.find(op => op.name === 'find_pages')!;
  const ctx = { remote: false, sourceId: 'default', engine: { findPages: async () => ({ rows: [], total: 0 }) } } as unknown as OperationContext;
  const outcome = async (params: Record<string, unknown>) => {
    try {
      await find.handler(ctx, { pattern: 'saffron', ...params });
      return 'accepted';
    } catch (error) {
      return (error as { code?: string }).code ?? 'error';
    }
  };
  const blank = await outcome({ types: ['  '] });
  const empty = await outcome({ types: [] });
  const omitted = await outcome({});
  expect(blank).not.toBe('accepted');
  expect(empty).toBe(blank);
  expect(omitted).toBe('accepted');
});
