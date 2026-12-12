/**
 * The page-mutation pipeline's request-identity check (persistence/journal.ts assertPageRequestIdentity) reads the
 * lifecycle receipt of (principal, request id) through the typed `readTopologyChange` member, never raw SQL, so an engine
 * that serves the member and refuses raw SQL (the Rust engine) can admit a page write.
 */
import { describe, expect, test } from 'bun:test';
import { assertPageRequestIdentity } from '../src/core/persistence/journal.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { Principal } from '../src/core/persistence/model.ts';

const REQUEST = '3f1c1b6e-8a5a-4d36-9c53-2b1d6a1c9e01';
const PRINCIPAL_ID = '9a7d0f52-61c4-4f0a-8d0e-0a3f6f6c2b10';

/** An engine that serves only the typed member and refuses every raw-SQL call, as the Rust engine does. */
function memberOnly(row: Record<string, unknown> | null, seen: Array<[string, string]>) {
  return {
    readTopologyChange: async (principalId: string, requestId: string) => { seen.push([principalId, requestId]); return row; },
    executeRaw: async () => { throw new Error('does not support executeRaw yet (raw_sql capability)'); },
  } as unknown as Pick<BrainEngine, 'readTopologyChange'> & Parameters<typeof assertPageRequestIdentity>[0];
}
const principal = (kind: string) => ({ kind, id: PRINCIPAL_ID }) as unknown as Principal;

describe('assertPageRequestIdentity reads the lifecycle receipt through the typed member', () => {
  test('a request id a topology change used is refused as a lifecycle id', async () => {
    const seen: Array<[string, string]> = [];
    await expect(assertPageRequestIdentity(memberOnly({ id: 'x' }, seen), principal('local_cli'), REQUEST)).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(seen).toEqual([[PRINCIPAL_ID, REQUEST]]);
  });

  test('a request id no topology change used passes', async () => {
    const seen: Array<[string, string]> = [];
    await expect(assertPageRequestIdentity(memberOnly(null, seen), principal('local_cli'), REQUEST)).resolves.toBeUndefined();
    expect(seen).toEqual([[PRINCIPAL_ID, REQUEST]]);
  });

  test('only a local writer is checked', async () => {
    const seen: Array<[string, string]> = [];
    await expect(assertPageRequestIdentity(memberOnly({ id: 'x' }, seen), principal('remote_token'), REQUEST)).resolves.toBeUndefined();
    expect(seen).toEqual([]);
  });
});
