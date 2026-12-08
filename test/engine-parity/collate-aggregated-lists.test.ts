
import type { BrainEngine } from '../../src/core/engine.ts';
import { readExportPages } from '../../src/core/export-snapshot.ts';
import { resolveSlugsForRemovedPaths } from '../../src/core/sync-git.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { BYTE_SLUGS, byteOrder, MIXED_SLUGS } from '../helpers/byte-order.ts';
import { describe, expect } from 'bun:test';

const { parityTest } = parityArms(testBackends());

/** Source ids (lower case, digits and `-` only): en_US sorts them `a0, ab, a-z`; bytes put `a-z` first. */
const MIXED_SOURCES = ['ab', 'a0', 'a-z'];
const SLUG = 'notes/tagged';

async function tagged(engine: BrainEngine) {
  await engine.putPage(SLUG, { type: 'note', title: 'tagged', compiled_truth: 'tagged', timeline: '' });
  for (const tag of MIXED_SLUGS) await engine.addTag(SLUG, tag);
}

describe('aggregated lists come out by byte', () => {
  parityTest('readPageSnapshot lists tags by byte', { methods: ['putPage', 'addTag', 'readPageSnapshot'] }, async (engine) => {
    await tagged(engine);
    expect((await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))?.tags).toEqual([...BYTE_SLUGS]);
  });

  parityTest('readPageSnapshotsBatch lists tags by byte', { methods: ['putPage', 'addTag', 'readPageSnapshotsBatch'] }, async (engine) => {
    await tagged(engine);
    const { snapshots } = await engine.readPageSnapshotsBatch([{ slug: SLUG, sourceId: 'default' }]);
    expect([...snapshots.values()][0]?.tags).toEqual([...BYTE_SLUGS]);
  });

  parityTest('readExportPages lists tags by byte', { methods: ['putPage', 'addTag', 'getPage'] }, async (engine) => {
    await tagged(engine);
    const page = await engine.getPage(SLUG, { sourceId: 'default' });
    const [snapshot] = await readExportPages(engine, [{ id: String(page!.id), source_id: 'default', slug: SLUG }], []);
    expect(snapshot!.tags).toEqual([...BYTE_SLUGS]);
  });

  parityTest('relationalFanout lists nodes and picks the path by byte', { methods: ['putPage', 'addLink', 'relationalFanout'] }, async (engine) => {
    for (const slug of ['seed', 'target', ...MIXED_SLUGS]) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '' });
    }
    for (const mid of MIXED_SLUGS) {
      await engine.addLink('seed', mid, '', 'related_to', 'manual');
      await engine.addLink(mid, 'target', '', 'related_to', 'manual');
    }
    const rows = await engine.relationalFanout(['seed'], { direction: 'out', depth: 2, sourceId: 'default' });
    expect(rows.filter(r => r.hop === 1).map(r => r.slug)).toEqual([...BYTE_SLUGS]);
    expect(rows.find(r => r.slug === 'target')?.path).toEqual(['seed', BYTE_SLUGS[0], 'target']);
  });

  parityTest('resolveSlugsForRemovedPaths picks the lowest source by byte', { methods: ['putPage', 'refreshPageOrigin', 'readFirstLiveSlugAtPath'] }, async (engine, backend) => {
    for (const id of MIXED_SOURCES) {
      await createSource(engine, backend, id);
      await engine.putPage(`s${id}`, { type: 'note', title: id, compiled_truth: id, timeline: '' }, { sourceId: id });
      await engine.refreshPageOrigin(`s${id}`, { sourceId: id, sourcePath: 'shared.md' });
    }
    const result = await resolveSlugsForRemovedPaths(engine, ['shared.md'], undefined);
    expect(result.slugs.get('shared.md')).toBe(`s${byteOrder(MIXED_SOURCES)[0]}`);
  });
});
