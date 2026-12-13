import { describe, expect, test } from 'bun:test';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';
import { routeCodeIntelScope } from '../src/core/ops/context.ts';

describe('code graph source selector validation', () => {
  test('rejects an explicit empty source id for every graph operation', async () => {
    const ctx = { remote: false, sourceId: 'default' } as OperationContext;
    const failures: unknown[] = [];
    for (const op of ['code_callers', 'code_callees', 'code_blast', 'code_flow']) {
      expect(await routeCodeIntelScope(ctx, 'default', false, op)).toEqual({ allSources: false, sourceId: 'default' });
      try {
        await routeCodeIntelScope(ctx, '', false, op);
      } catch (error) {
        failures.push(error);
      }
    }
    expect(failures).toHaveLength(4);
    expect(failures.every((error: any) => error instanceof OperationError && error.code === 'invalid_params')).toBe(true);
  });
});
