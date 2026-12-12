/**
 * A walk that meets a damaged page record reaches the caller as `rust_store_unreadable`, not `internal_error`.
 *
 *  - Contract: a native rejection with code `store_corrupt` from `relationalFanout` surfaces as the operation error
 *    `rust_store_unreadable` with reason `store_corrupt`; the message names the member and the store's own detail,
 *    which carries the page id, and that detail is kept on the error.
 *  - Regression: the store used to panic on a page record with no id key, and the panic reached callers as
 *    `internal_error`. The store now rejects with `store_corrupt` (cargo test link_queries pins that side).
 *  - Seam: a production addon cannot be made to hold a damaged record from JavaScript, so the native member is a
 *    stub that rejects with what the store rejects with.
 */
import { expect, test } from 'bun:test';
import { relationalFanout } from '../src/core/rust-engine/store-members/link-queries.ts';

const DETAIL = 'the page record for id 7 cannot be resolved by id';

test('relationalFanout maps a store_corrupt rejection to rust_store_unreadable and keeps the member and the id', async () => {
  const brain = {
    relationalFanout: async () => { throw Object.assign(new Error(DETAIL), { code: 'store_corrupt' }); },
  };
  const error = await relationalFanout(brain as never, ['seed']).then(() => null, (e: unknown) => e) as
    (Error & { code?: string; reason?: string; detail?: string }) | null;
  expect(error).not.toBeNull();
  expect(error!.code).toBe('rust_store_unreadable');
  expect(error!.code).not.toBe('internal_error');
  expect(error!.reason).toBe('store_corrupt');
  expect(error!.message).toContain('relationalFanout');
  expect(error!.message).toContain(DETAIL);
  expect(error!.detail).toBe(DETAIL);
});
