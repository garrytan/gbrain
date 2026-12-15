/**
 * The Rust store adapters of part 7b group t (7.5 takes, versions and receipt reads): the arguments they refuse before
 * dispatching to the store, the payloads they send, and the one native read readContentReceiptBinding makes for its join.
 */
import { expect, test } from 'bun:test';
import * as adapters from '../src/core/rust-engine/store-members/part7b-7375-t.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';

type Calls = Array<{ method: string; args: unknown[] }>;
/** A brain that records every napi call and answers each method from `answers`; any other method fails the test. */
function fakeBrain(answers: Record<string, unknown> = {}): { brain: StoreBrain; calls: Calls } {
  const calls: Calls = [];
  const brain = new Proxy({}, { get: (_t, method: string) => async (...args: unknown[]) => {
    calls.push({ method, args });
    if (!(method in answers)) throw new Error(`unexpected store call ${method}`);
    return answers[method];
  } }) as unknown as StoreBrain;
  return { brain, calls };
}
const refusal = (run: () => unknown) => expect(Promise.resolve().then(run)).rejects.toMatchObject({ code: 'engine_capability_missing' });

const INT4 = 2147483648;
test('an id or row number past 32 bits, or not an integer, is refused before the store is reached', async () => {
  const { brain, calls } = fakeBrain();
  await refusal(() => adapters.listTakePointers(brain, INT4));
  await refusal(() => adapters.listTakePointers(brain, 1.5));
  await refusal(() => adapters.listTakeSupersedeReceipts(brain, 'default', Number.NaN, 'notes/a'));
  await refusal(() => adapters.readTakeRowTier(brain, 1, INT4));
  await refusal(() => adapters.readTakeRowTier(brain, -INT4 - 1, 1));
  await refusal(() => adapters.readArchivedVersionBody(brain, INT4, 'receipt'));
  await refusal(() => adapters.readVersionContent(brain, 1, INT4));
  await refusal(() => adapters.listAcceptedTakeRemovals(brain, ['default'], 1.5));
  expect(calls).toEqual([]);
});

test('valid arguments reach the store with the payload its napi method takes', async () => {
  const { brain, calls } = fakeBrain({ listAcceptedTakeRemovals: [], listTakePointers: [], listTakeSupersedeReceipts: [], listTakeSupersessionCandidates: [],
    readTakeRowTier: null, readArchivedVersionBody: null, readVersionContent: null, pingStoreWith: null, getConfig: 'locked' });
  await adapters.listAcceptedTakeRemovals(brain, ['a', 'b'], null);
  await adapters.listTakePointers(brain, 3);
  await adapters.listTakeSupersedeReceipts(brain, 'default', 3, 'notes/a');
  await adapters.listTakeSupersessionCandidates(brain, ['a']);
  await adapters.readTakeRowTier(brain, 3, 2);
  await adapters.readArchivedVersionBody(brain, 3, 'receipt');
  await adapters.readVersionContent(brain, 5, 3);
  expect(await adapters.readConfigForUpdate(brain, 'key')).toBe('locked');
  expect(calls).toEqual([
    { method: 'listAcceptedTakeRemovals', args: [{ sourceIds: ['a', 'b'], proposalId: null }] },
    { method: 'listTakePointers', args: [3] },
    { method: 'listTakeSupersedeReceipts', args: ['default', 3, 'notes/a'] },
    { method: 'listTakeSupersessionCandidates', args: [['a']] },
    { method: 'readTakeRowTier', args: [3, 2] },
    { method: 'readArchivedVersionBody', args: [{ pageId: 3, receiptId: 'receipt' }] },
    { method: 'readVersionContent', args: [{ versionId: 5, pageId: 3 }] },
    // readConfigForUpdate first takes the write path once, so a read-only transaction refuses it as SELECT FOR UPDATE.
    { method: 'pingStoreWith', args: [['key'], true] },
    { method: 'getConfig', args: ['key'] },
  ]);
});

test('readContentReceiptBinding makes one native read for the whole join and answers its row, or no row, as the store gave it', async () => {
  // The store reads the source, brain identity, config, worktree and host bindings and the manifest under one snapshot
  // (rust/crates/gbrain-store/src/persistence/worktrees.rs); a missing piece is its null, covered by
  // rust/crates/gbrain-store/src/facts/single_snapshot_tests.rs and test/engine-parity/part7b-7375-t.test.ts.
  const row = { incarnation: 'aaaaaaaa-0000-4000-8000-000000000001', brain_id: 'brain-1', key: 'shared_skills.content.v1.owned.aaaaaaaa-0000-4000-8000-000000000001',
    value: '{"version":1}', owner_host_id: 'h1', manifest: { digest: 'd', file_count: 1 }, worktree_root: '/srv/owned', relative_path: 'skills/' };
  const found = fakeBrain({ readContentReceiptBinding: row });
  expect(await adapters.readContentReceiptBinding(found.brain, 'owned')).toEqual(row);
  expect(found.calls).toEqual([{ method: 'readContentReceiptBinding', args: ['owned'] }]);
  const missing = fakeBrain({ readContentReceiptBinding: null });
  expect(await adapters.readContentReceiptBinding(missing.brain, 'owned')).toBeNull();
  expect(missing.calls).toEqual([{ method: 'readContentReceiptBinding', args: ['owned'] }]);
});
