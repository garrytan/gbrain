/**
 * entity_identity_link must reject an explicit null source_id, like its
 * sibling entity_identity_unlink, instead of treating it as omission.
 */
import { describe, test, expect } from 'bun:test';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/operations.ts';

const ctx = { remote: false, dryRun: true, sourceId: 'routed-src' } as unknown as OperationContext;

async function run(name: string, params: Record<string, unknown>) {
  try {
    return { result: await operationsByName[name]!.handler(ctx, params), error: null as unknown };
  } catch (error) {
    return { result: null, error };
  }
}

describe('entity_identity_link source_id handling', () => {
  test('explicit null source_id is rejected', async () => {
    const out = await run('entity_identity_link', { entity_id: 'group-a', slug: 'companies/example', source_id: null });
    expect(out.result).toBeNull();
    expect((out.error as { code?: string } | null)?.code).toBe('invalid_params');
  });

  test('omitted source_id still uses the routed source', async () => {
    const out = await run('entity_identity_link', { entity_id: 'group-a', slug: 'companies/example' });
    expect(out.error).toBeNull();
    expect((out.result as { source_id: string }).source_id).toBe('routed-src');
  });

  test('sibling unlink rejects explicit null', async () => {
    const out = await run('entity_identity_unlink', { entity_id: 'group-a', slug: 'companies/example', source_id: null });
    expect((out.error as { code?: string } | null)?.code).toBe('invalid_params');
  });
});
