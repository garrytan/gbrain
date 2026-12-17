import { expect, test } from 'bun:test';
import { codeIntelOperations } from '../src/core/ops/code-intel.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

const clear = codeIntelOperations.find(op => op.name === 'code_traversal_cache_clear')!;
const ctx = { remote: false, dryRun: true, sourceId: 'default', localSourceImplicit: true } as OperationContext;

async function outcome(params: Record<string, unknown>) {
  try {
    return { value: await clear.handler(ctx, params) as any };
  } catch (error) {
    return { error: error as any };
  }
}

test('an implicit source never authorizes cache deletion', async () => {
  const r = await outcome({});
  expect(r.error?.code).toBe('invalid_params');
});

test('an all-source preview reports a null source', async () => {
  const r = await outcome({ all_sources: true });
  expect(r.value).toMatchObject({ source_id: null, all_sources: true });
});

test('an explicit source previews only that source', async () => {
  const r = await outcome({ source_id: 'willow' });
  expect(r.value).toMatchObject({ source_id: 'willow', all_sources: false });
});
