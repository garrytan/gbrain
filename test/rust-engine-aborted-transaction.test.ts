/**
 * `createVersion` and `updateSlug` pass the Rust store's aborted error through. A panic, a merge that fails part way,
 * or counters that cannot be written back leave a transaction rollback-only (rust/docs/store/transactions.md), and the
 * store then refuses with `invalid_state` ("the transaction is aborted: ..."). Before the fix both members reported it as
 * a missing engine capability ("a segmented page").
 */
import { describe, expect, test } from 'bun:test';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import { updateSlug } from '../src/core/rust-engine/store-members/aliases.ts';
import { createVersion } from '../src/core/rust-engine/store-members/versions.ts';

const ABORTED = 'the transaction is aborted: a statement panicked or could not be undone; only a rollback can end it';
const aborted = () => Object.assign(new Error(ABORTED), { code: 'invalid_state' });

describe('createVersion and updateSlug pass the aborted error through', () => {
  const brain = {
    createVersion: async () => { throw aborted(); },
    updateSlug: async () => { throw aborted(); },
  } as unknown as StoreBrain;

  test('createVersion', async () => {
    await expect(createVersion(brain, 'notes/a')).rejects.toMatchObject({ code: 'invalid_state', message: ABORTED });
  });

  test('updateSlug', async () => {
    await expect(updateSlug(brain, 'notes/a', 'notes/b')).rejects.toMatchObject({ code: 'invalid_state', message: ABORTED });
  });
});
