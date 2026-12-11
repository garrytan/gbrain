/**
 * BrainEngine parity — `filterPagesAtRevision`, the live-page-at-revision filter of the extract stamp
 * (engine-sql/cli-reads-import.ts) that ran through `executeRaw`. Its other import reads are in cli-reads-import.test.ts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the filter keeps the live pages still at the named knowledge revision, and nothing for no refs, on every
 *    engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: an engine that keeps a deleted page or a stale revision stamps pages as extracted that were edited
 *    after the scan.
 *  - Why existing coverage misses it: the statement ran through `executeRaw`, which the parity cases cannot call (D18).
 *  - Seam: none. Typed methods only; revisions are compared by relation, never by value.
 */
import { describe, expect, test } from 'bun:test';
import { parityArms, sorted, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function note(engine: BrainEngine, slug: string, sourceId = 'default', frontmatter: Record<string, unknown> = {}) {
  return engine.putPage(slug, { type: 'note', title: slug.toUpperCase(), compiled_truth: `body of ${slug}`, frontmatter }, { sourceId });
}

describe('engine parity: filterPagesAtRevision', () => {
  parityTest('filterPagesAtRevision keeps the live pages still at the named knowledge revision', { methods: ['putPage', 'softDeletePage', 'filterPagesAtRevision'] }, async (engine) => {
    const a = await note(engine, 'a');
    const b = await note(engine, 'b');
    const gone = await note(engine, 'gone');
    await engine.softDeletePage('gone', { sourceId: 'default' });
    const revision = (page: { knowledge_revision?: string }) => String(page.knowledge_revision);
    expect(revision(a)).toMatch(UUID);
    const found = sorted(await engine.filterPagesAtRevision([
      { source_id: 'default', slug: 'a', revision: revision(a) },
      { source_id: 'default', slug: 'b', revision: '00000000-0000-4000-8000-000000000000' },
      { source_id: 'default', slug: 'gone', revision: revision(gone) },
      { source_id: 'work', slug: 'b', revision: revision(b) },
    ]), r => `${r.source_id}/${r.slug}`);
    expect(found).toEqual([{ slug: 'a', source_id: 'default' }]);
    const empty = await engine.filterPagesAtRevision([]);
    expect(empty).toEqual([]);
    return { found, empty };
  });
});

// These members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/filter-pages-at-revision.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
