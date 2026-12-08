/**
 * 1. Protects: a Rust brain's purge receipt names the secret occurrences and sealed originals its store scrubbed, instead of
 *    overwriting them with 0 (scrubPurgedSlugStores keeps the counts the slug-store delete returned).
 * 2. Fails when: the receipt reports secret_store_occurrence and secret_store as 0 after the store removed some, or a store that
 *    removed none stops naming both at 0.
 * 3. Existing coverage: purge-slug-stores-9146 pins the six slug stores on PGLite; the Rust engine's own counts are pinned in the
 *    store's secret_store tests.
 * 4. Real seam: scrubPurgedSlugStores over a stand-in brain whose answers are the Rust store's; no database.
 */
import { describe, expect, test } from 'bun:test';
import { scrubPurgedSlugStores, type SlugStoreScrubber } from '../src/core/persistence/purge-slug-stores.ts';

function rustBrain(removed: Record<string, number>): SlugStoreScrubber {
  return {
    kind: 'rust',
    executeRaw: async () => [{ ok: false }],
    deletePurgedSlugStoreRows: async () => ({ removed, secretStore: false }),
    listPageSecretOccurrences: async () => [],
    deletePurgedSlugHolds: async () => ({ write_gate_holds: 0, write_gate_receipts: 0 }),
  } as unknown as SlugStoreScrubber;
}

describe('a Rust brain purge receipt', () => {
  test('names the secret occurrences and originals the store removed', async () => {
    const removed = await scrubPurgedSlugStores(rustBrain({ take_proposals: 1, secret_store_occurrence: 3, secret_store: 2 }), 'default', ['notes/a']);
    expect(removed.secret_store_occurrence).toBe(3);
    expect(removed.secret_store).toBe(2);
    expect(removed.take_proposals).toBe(1);
  });

  test('names both stores at 0 when the store removed none', async () => {
    const removed = await scrubPurgedSlugStores(rustBrain({ take_proposals: 0 }), 'default', ['notes/a']);
    expect(removed.secret_store_occurrence).toBe(0);
    expect(removed.secret_store).toBe(0);
  });
});
