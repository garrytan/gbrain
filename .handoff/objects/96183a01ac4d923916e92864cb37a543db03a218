/**
 * Direct parity for the source-served park member, not the later raw readDerivedOriginParks wrapper.
 * Contract: a checkpoint counts only for its exact operation and canonical decimal page id while that page is a
 * tombstone; one batch gives every row the same timestamp, so the member must break ties by fingerprint bytes.
 * Real typed checkpoint/page writes seed all arms. No fake engine, raw fixture, late producer, or support export.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

describe('direct derived-origin park state', () => {
  parityTest('listDerivedOriginParks filters the operation and live pages, orders timestamp ties by fingerprint, and follows restore', {
    methods: ['putPage', 'writeOpCheckpointRecords', 'listDerivedOriginParks', 'softDeletePage', 'restorePage'],
  }, async (engine) => {
    const op = 'derived-origin-park';
    const slugs = ['parks/one', 'parks/two', 'parks/three', 'parks/live'];
    const pages = [];
    for (const slug of slugs) {
      pages.push(await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'origin', timeline: '' }, { sourceId: 'default' }));
    }
    const records = pages.map((page, i) => ({
      source_id: 'default', slug: slugs[i]!, page_id: Number(page.id), blocking_slug: 'derived/blocked',
      code: 'label_failed', reason: `park-${i}`, parked_at: '2026-01-01T00:00:00.000Z',
    }));
    const empty = await engine.listDerivedOriginParks(op);
    expect(empty).toEqual([]);
    // Reverse insertion makes the fingerprint assertion independent of the batch's input order. The additional
    // parents are a noncanonical page-id spelling and a stale/missing page, neither of which is a tombstone match.
    await engine.writeOpCheckpointRecords(op, [
      ...records.slice().reverse().map(record => ({ fingerprint: String(record.page_id), record })),
      { fingerprint: `0${records[0]!.page_id}`, record: { ...records[0]!, slug: 'parks/noncanonical' } },
      { fingerprint: '-1', record: { ...records[0]!, page_id: -1, slug: 'parks/missing' } },
    ]);
    await engine.writeOpCheckpointRecords('another-park-operation', [{ fingerprint: String(records[0]!.page_id), record: records[0]! }]);
    const live = await engine.listDerivedOriginParks(op);
    expect(live).toEqual([]);
    for (const slug of slugs.slice(0, 3)) expect(await engine.softDeletePage(slug, { sourceId: 'default' })).toEqual({ slug });
    const byteIds = (ids: number[]) => ids.map(String).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(Number);
    const parked = await engine.listDerivedOriginParks(op);
    expect(parked.map(park => park.page_id)).toEqual(byteIds(records.slice(0, 3).map(record => record.page_id)));
    expect(parked.map(park => park.reason).sort()).toEqual(['park-0', 'park-1', 'park-2']);
    const wrongOperation = await engine.listDerivedOriginParks('never-written-operation');
    expect(wrongOperation).toEqual([]);
    expect(await engine.restorePage(slugs[1]!, { sourceId: 'default' })).toBe(true);
    const restored = await engine.listDerivedOriginParks(op);
    expect(restored.map(park => park.page_id)).toEqual(byteIds([records[0]!.page_id, records[2]!.page_id]));
    expect(restored.map(park => park.slug).sort()).toEqual(['parks/one', 'parks/three']);
    expect(await engine.softDeletePage(slugs[3]!, { sourceId: 'default' })).toEqual({ slug: 'parks/live' });
    const newlyDeleted = await engine.listDerivedOriginParks(op);
    expect(newlyDeleted.map(park => park.page_id)).toEqual(byteIds([records[0]!.page_id, records[2]!.page_id, records[3]!.page_id]));
    // Generated ids may cross a decimal-width boundary on a reused SQL sequence. Assert their byte order above,
    // then compare stable record identities across arms rather than accidentally requiring identical sequence ids.
    return { empty, live, wrongOperation, parked: parked.map(park => park.slug).sort(),
      restored: restored.map(park => park.slug).sort(), newlyDeleted: newlyDeleted.map(park => park.slug).sort() };
  });
});
