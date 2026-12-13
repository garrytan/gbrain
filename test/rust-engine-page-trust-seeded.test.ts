/**
 * readPageTrustRows on a seeded Rust store (no addon: a recording brain stands in for the store).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on a store the shadow seed wrote, readPageTrustRows refuses by name (`suppress_flagged_unseeded`) before
 *    it reads any row, the shadow runner's comparison-only store included; on a native store it reads the store.
 *  - Regression: the member served every store, but the shadow seed copies no write-gate receipts
 *    (rust/crates/gbrain-store/src/seed/not_copied.rs), which the store reads to compute `flagged`. A page flagged on
 *    the primary came back `flagged: false` from a seeded copy, so it lost its unconfirmed label and its suppression.
 *  - Why existing coverage misses it: the parity case (engine-parity/page-trust-rows.test.ts) runs on a native store.
 *  - Seam: the store handle. Whether a seed wrote to the store is the store's own `storedSeedId` answer, which the
 *    recording brain returns; the refusal must come before any other store read.
 */
import { describe, expect, test } from 'bun:test';
import { namedRefusalOf } from '../src/core/rust-engine/errors.ts';
import { readPageTrustRows } from '../src/core/rust-engine/store-members/cli-reads-import.ts';
import { comparisonOnlyStore, markComparisonOnlyStore } from '../src/core/rust-engine/store-members/private-provenance.ts';

/** A store handle that records each call; `seedId` is its `storedSeedId` answer (null on a native store). */
function recording(seedId: string | null) {
  const calls: string[] = [];
  const brain = new Proxy({}, { get: (_t, prop) => async () => {
    calls.push(String(prop));
    return prop === 'storedSeedId' ? seedId : [];
  } });
  return { brain: brain as never, calls };
}

const outcome = (run: () => Promise<unknown>) =>
  run().then(() => 'served', (e: unknown) => `${(e as { code?: string }).code}:${namedRefusalOf(e) ?? 'unnamed'}`);

const LOOKUP = { ids: [1, 2], keys: [{ source_id: 'default', slug: 'notes/a' }] };

describe('readPageTrustRows on a seeded store', () => {
  test('a seeded copy refuses by name before it reads a row', async () => {
    const seeded = recording('seed-x');
    expect(await outcome(() => readPageTrustRows(seeded.brain, LOOKUP))).toBe('engine_capability_missing:suppress_flagged_unseeded');
    expect(seeded.calls).toEqual(['storedSeedId']);
  });

  test('the shadow runner\'s comparison-only copy refuses too: a flag it cannot see would read as a divergence', async () => {
    const seeded = recording('seed-x');
    markComparisonOnlyStore(seeded.brain);
    expect(comparisonOnlyStore(seeded.brain)).toBe(true);
    expect(await outcome(() => readPageTrustRows(seeded.brain, LOOKUP))).toBe('engine_capability_missing:suppress_flagged_unseeded');
    expect(seeded.calls).toEqual(['storedSeedId']);
  });

  test('a native store reads its rows', async () => {
    const native = recording(null);
    expect(await outcome(() => readPageTrustRows(native.brain, LOOKUP))).toBe('served');
    expect(native.calls).toEqual(['storedSeedId', 'readPageTrustRows']);
  });
});
