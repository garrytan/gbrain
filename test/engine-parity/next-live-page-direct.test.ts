/** Contract: next live page traversal uses an exclusive numeric cursor and skips soft-deleted pages. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('live-page traversal uses exclusive IDs and skips soft-deleted rows across sources', {
  methods: ['nextLivePageAfter', 'putPage', 'softDeletePage'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  for (const [slug, sourceId] of [['notes/first','default'], ['notes/deleted','default'], ['notes/last','other']]) {
    await engine.putPage(slug!, { type:'note', title:'Fixture', compiled_truth:'body', frontmatter:{} }, { sourceId });
  }
  await engine.softDeletePage('notes/deleted');
  const first = await engine.nextLivePageAfter(0);
  expect(first?.slug).toBe('notes/first');
  const second = await engine.nextLivePageAfter(first!.id);
  expect(second?.slug).toBe('notes/last');
  expect(second?.source_id).toBe('other');
  expect(second!.id).toBeGreaterThan(first!.id);
  expect(await engine.nextLivePageAfter(second!.id)).toBeNull();
  return [first!.slug, second!.slug];
});
parityTest('live-page traversal returns no row for an empty store or a cursor beyond every ID', {
  methods: ['nextLivePageAfter'],
}, async engine => {
  expect(await engine.nextLivePageAfter(0)).toBeNull();
  expect(await engine.nextLivePageAfter(2147483647)).toBeNull();
  return null;
});
