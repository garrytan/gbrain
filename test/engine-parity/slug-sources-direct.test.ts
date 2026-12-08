/**
 * Direct parity for the list member already served by every arm. The later ambiguity wrappers still use raw SQL at
 * the early source cuts and cannot prove this method was called. This case records the real member before/after
 * typed tombstone/restore mutations, checks byte rather than locale ordering, and never adds a fake reference.
 */
import { describe, expect } from 'bun:test';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

describe('direct live slug source membership', () => {
  parityTest('listLiveSlugSourceIds orders exact live copies by source bytes and follows deletion and restore, not source archival', {
    methods: ['putPage', 'listLiveSlugSourceIds', 'softDeletePage', 'restorePage'],
  }, async (engine, backend) => {
    const slug = 'notes/shared-source';
    const page = { type: 'note' as const, title: 'Shared source', compiled_truth: 'same slug', timeline: '' };
    const empty = await engine.listLiveSlugSourceIds(slug);
    expect(empty).toEqual([]);
    for (const sourceId of ['ab', 'a0', 'a-z']) {
      await createSource(engine, backend, sourceId);
      await engine.putPage(slug, page, { sourceId });
    }
    // A different slug in the default source must not become another copy of the requested slug.
    await engine.putPage('notes/other-source', page, { sourceId: 'default' });
    const seeded = await engine.listLiveSlugSourceIds(slug);
    expect(seeded).toEqual(['a-z', 'a0', 'ab']);
    await archiveSource(engine, backend, 'ab');
    const archived = await engine.listLiveSlugSourceIds(slug);
    // The contract reads pages, not live source incarnations: archiving the source does not hide its live copy.
    expect(archived).toEqual(['a-z', 'a0', 'ab']);
    expect(await engine.softDeletePage(slug, { sourceId: 'a0' })).toEqual({ slug });
    const deleted = await engine.listLiveSlugSourceIds(slug);
    expect(deleted).toEqual(['a-z', 'ab']);
    expect(await engine.listLiveSlugSourceIds('notes/other-source')).toEqual(['default']);
    expect(await engine.restorePage(slug, { sourceId: 'a0' })).toBe(true);
    const restored = await engine.listLiveSlugSourceIds(slug);
    expect(restored).toEqual(['a-z', 'a0', 'ab']);
    const missing = await engine.listLiveSlugSourceIds('notes/never-seeded');
    expect(missing).toEqual([]);
    return { empty, seeded, archived, deleted, restored, missing };
  });
});
