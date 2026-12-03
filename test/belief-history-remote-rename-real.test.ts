/**
 * A remote belief history read never returns a `page.renamed` event the rename writers append, even when an unrelated page has since
 * taken the old slug (slice g3, review pass 10 follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a ledger brain renames a page with the sync rename writer (one real `page.renamed` event), an unrelated page then takes
 *    the old slug, and a remote read of the source returns the renamed page's other events and not the rename; the owner's read still
 *    answers the rename. On PGLite.
 *  - Regression: the remote read judged a rename by whether both of its slugs named a readable page, and the old slug of a renamed
 *    page names whichever page holds it later.
 *  - Why existing coverage misses it: the parity files write rename events by inserted rows, and belief-ledger-identity.test.ts reads
 *    only as the owner.
 *  - Seam: none. The rename is written by renamePageOntoSlug and the read is the engine's.
 */
import { describe, expect, test } from 'bun:test';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { beliefBrain, beliefPage } from './helpers/belief-ledger.ts';

describe('a remote belief history read and a real rename', () => {
  test('a rename the writer appended is not returned remotely after another page takes the old slug', () => beliefBrain(async b => {
    await b.put('notes/old-example', beliefPage({ type: 'note', title: 'Old' }));
    await renamePageOntoSlug(b.engine, { sourceId: b.sourceId, oldSlug: 'notes/old-example', newSlug: 'notes/new-example', to: 'notes/new-example.md' });
    // The unrelated page takes the vacated slug (a direct write: the sync rename moved the identity only, not the file).
    await b.engine.putPage('notes/old-example', { type: 'note', title: 'Unrelated page that took the old slug', compiled_truth: 'Unrelated.', timeline: '', frontmatter: {} }, { sourceId: b.sourceId });
    const read = async (remote: boolean) => (await b.engine.readBeliefHistoryRows({ sourceId: b.sourceId, slug: null, subjectKey: null, afterId: 0, limit: 200,
      recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false, remote } as never)).map(r => String(r.event_type));
    expect((await read(false)).filter(t => t === 'page.renamed')).toHaveLength(1);
    const remote = await read(true);
    expect(remote.filter(t => t === 'page.renamed')).toEqual([]);
    expect(remote.length).toBeGreaterThan(0);
  }), 120_000);
});
