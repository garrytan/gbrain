/**
 * The Rust store adapters of part 7b group t (7.5 takes, versions and receipt reads): the arguments they refuse before
 * dispatching to the store, the payloads they send, and the way readContentReceiptBinding composes its join.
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

const INT4 = 2147483648;
/** What a call raises, as its code and message (the store is never reached). */
const failure = async (run: () => unknown) => { try { await run(); return 'answered'; } catch (error) { return `${(error as { code?: string }).code}: ${(error as Error).message}`; } };
const OUT_OF_RANGE = `22003: value "${INT4}" is out of range for type integer`;
test('an id or row number past 32 bits, or not an integer, fails as the SQL cast does before the store is reached', async () => {
  const { brain, calls } = fakeBrain();
  expect(await failure(() => adapters.listTakePointers(brain, INT4))).toBe(OUT_OF_RANGE);
  expect(await failure(() => adapters.listTakePointers(brain, 1.5))).toBe('22P02: invalid input syntax for type integer: "1.5"');
  expect(await failure(() => adapters.listTakeSupersedeReceipts(brain, 'default', Number.NaN, 'notes/a'))).toBe('22P02: invalid input syntax for type integer: "NaN"');
  expect(await failure(() => adapters.readTakeRowTier(brain, 1, INT4))).toBe(OUT_OF_RANGE);
  expect(await failure(() => adapters.readTakeRowTier(brain, -INT4 - 1, 1))).toBe(`22003: value "${-INT4 - 1}" is out of range for type integer`);
  expect(await failure(() => adapters.readArchivedVersionBody(brain, INT4, 'receipt'))).toBe(OUT_OF_RANGE);
  expect(await failure(() => adapters.readVersionContent(brain, 1, INT4))).toBe(OUT_OF_RANGE);
  expect(await failure(() => adapters.listAcceptedTakeRemovals(brain, ['default'], 1.5))).toBe('22P02: invalid input syntax for type bigint: "1.5"');
  expect(calls).toEqual([]);
});

test('valid arguments reach the store with the payload its napi method takes', async () => {
  const { brain, calls } = fakeBrain({ listAcceptedTakeRemovals: [], listTakePointers: [], listTakeSupersedeReceipts: [], listTakeSupersessionCandidates: [],
    readTakeRowTier: null, readArchivedVersionBody: null, readVersionContent: null, getConfig: 'locked' });
  await adapters.listAcceptedTakeRemovals(brain, ['a', 'b'], null);
  await adapters.listAcceptedTakeRemovals(brain, ['a'], 2 ** 32); // a valid bigint reaches the store as the number it is
  await adapters.listTakePointers(brain, 3);
  await adapters.listTakeSupersedeReceipts(brain, 'default', 3, 'notes/a');
  await adapters.listTakeSupersessionCandidates(brain, ['a']);
  await adapters.readTakeRowTier(brain, 3, 2);
  await adapters.readArchivedVersionBody(brain, 3, 'receipt');
  await adapters.readVersionContent(brain, 5, 3);
  expect(await adapters.readConfigForUpdate(brain, 'key')).toBe('locked');
  expect(calls).toEqual([
    { method: 'listAcceptedTakeRemovals', args: [{ sourceIds: ['a', 'b'], proposalId: null }] },
    { method: 'listAcceptedTakeRemovals', args: [{ sourceIds: ['a'], proposalId: 2 ** 32 }] },
    { method: 'listTakePointers', args: [3] },
    { method: 'listTakeSupersedeReceipts', args: ['default', 3, 'notes/a'] },
    { method: 'listTakeSupersessionCandidates', args: [['a']] },
    { method: 'readTakeRowTier', args: [3, 2] },
    { method: 'readArchivedVersionBody', args: [{ pageId: 3, receiptId: 'receipt' }] },
    { method: 'readVersionContent', args: [{ versionId: 5, pageId: 3 }] },
    { method: 'getConfig', args: ['key'] },
  ]);
});

test('readContentReceiptBinding answers the joined row only when every table of the join has its piece', async () => {
  const incarnation = 'AAAAAAAA-0000-4000-8000-000000000001';
  const binding = { source_incarnation: incarnation.toLowerCase(), worktree_id: 'w1', relative_path: 'skills/', owner_host_id: 'h1' };
  const full = { readSourceState: { incarnation: incarnation.toLowerCase() }, getBrainIdentity: { brain_id: 'brain-1' }, getConfig: '{"version":1}',
    getWorktreeBinding: binding, readHostBinding: { local_path: '/srv/owned' }, readWorktreeManifest: { digest: 'd', file_count: 1 } };
  const run = async (answers: Record<string, unknown>) => adapters.readContentReceiptBinding(fakeBrain(answers).brain, 'owned');
  expect(await run(full)).toEqual({ incarnation: incarnation.toLowerCase(), brain_id: 'brain-1', key: `shared_skills.content.v1.owned.${incarnation.toLowerCase()}`,
    value: '{"version":1}', owner_host_id: 'h1', manifest: { digest: 'd', file_count: 1 }, worktree_root: '/srv/owned', relative_path: 'skills/' });
  expect(await run({ ...full, readWorktreeManifest: null })).toMatchObject({ manifest: null });
  // Each missing piece is no row, and the join stops reading once it is known.
  expect(await run({ ...full, readSourceState: null })).toBeNull();
  expect(await run({ ...full, getBrainIdentity: { brain_id: '' } })).toBeNull();
  expect(await run({ ...full, getConfig: null })).toBeNull();
  expect(await run({ ...full, getWorktreeBinding: null })).toBeNull();
  expect(await run({ ...full, getWorktreeBinding: { ...binding, owner_host_id: null } })).toBeNull();
  expect(await run({ ...full, getWorktreeBinding: { ...binding, source_incarnation: 'bbbbbbbb-0000-4000-8000-000000000002' } })).toBeNull(); // bound to another incarnation
  expect(await run({ ...full, readHostBinding: null })).toBeNull();
  const { brain, calls } = fakeBrain({ ...full, getConfig: null });
  expect(await adapters.readContentReceiptBinding(brain, 'owned')).toBeNull();
  expect(calls.map(call => call.method)).toEqual(['readSourceState', 'getBrainIdentity', 'getConfig']);
});
