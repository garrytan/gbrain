/** Public SQL-style hit fields must become native wire fields without losing page/chunk pairing. */
import { expect, test } from 'bun:test';
import { readSegmentRegions } from '../src/core/rust-engine/store-members/chunk-queries.ts';

test('segment region adapter preserves the public page/chunk pair at the native boundary', async () => {
  let received: unknown;
  const brain = { readSegmentRegions: async (hits: unknown) => {
    received = hits;
    return [{ chunk_id: '29', byte_start: '4096' }];
  } };
  const result = await readSegmentRegions(brain as never, [{ page_id: 17, chunk_id: 29 }] as never);
  expect(received).toEqual([{ pageId: 17, chunkId: 29 }]);
  expect(result).toEqual([{ chunk_id: 29, byte_start: 4096 }]);
});
