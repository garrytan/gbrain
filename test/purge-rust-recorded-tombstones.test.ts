import { describe, expect, test } from 'bun:test';
import { listRecordedTombstones } from '../src/core/rust-engine/store-members/doctor-derived.ts';
import { recordedTombstoneLedgerCapabilityBlock } from '../src/core/persistence/purge-deleted.ts';

describe('Rust recorded purge tombstones', () => {
  test('keeps belief-covered tombstones and explicitly released parked tombstones out of the bulk expiry', async () => {
    const brain = {
      listExpiredPages: async () => [
        { id: 1, source_id: 'recorded', slug: 'notes/covered', deleted_us: '1' },
        { id: 2, source_id: 'plain', slug: 'notes/released', deleted_us: '2' },
        { id: 3, source_id: 'plain', slug: 'notes/plain', deleted_us: '3' },
      ],
      hasBeliefEvents: async (sourceId: string) => sourceId === 'recorded',
    };
    await expect(listRecordedTombstones(brain as never, '72', [2])).resolves.toEqual([
      { id: 1, source_id: 'recorded', slug: 'notes/covered', deleted_us: '1' },
      { id: 2, source_id: 'plain', slug: 'notes/released', deleted_us: '2' },
    ]);
  });

  test('returns an explicit capability block when the ledger batch cannot run', () => {
    expect(recordedTombstoneLedgerCapabilityBlock({ source_id: 'recorded', slug: 'notes/covered' })).toMatchObject({
      source_id: 'recorded', slug: 'notes/covered', code: 'engine_capability_missing', reason: expect.stringContaining('tombstone was kept'),
    });
  });
});
