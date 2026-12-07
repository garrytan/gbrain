/**
 * BrainEngine parity: which writes spend a page id.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on PGLite, Postgres (DATABASE_URL) and the Rust engine (GBRAIN_TEST_RUST_ARM=1), every write that reaches the
 *    page INSERT spends one value of the page id sequence, as one `INSERT ... ON CONFLICT DO UPDATE` does on Postgres: a new
 *    page, an update of a live page, a revival of a soft-deleted page, a segmented shell, and a write the database then refuses
 *    (a body over a segmented page, a shell for a taken slug, a shell for a missing source) all spend one. A putPage for a source
 *    that does not exist spends none, because the engine refuses it before the INSERT. A write inside a transaction that rolls
 *    back spends one too, because a sequence value is never given back. So the page the next new write creates has the same id
 *    on every arm.
 *  - Regression: the Rust engine drew an id only for a page it created, and only after its own checks. After one update, one
 *    refused write or one rolled-back write, its next page got an id that a TypeScript brain had already spent, so a brain moved
 *    from one engine to the other (graduation, failback, a shadow copy) disagreed on every page id after that.
 *  - Why existing coverage misses it: engine-parity cases never return page ids (docs/TESTING.md, "generated ids: count them from
 *    the case's first row"), so a drifted counter stayed invisible.
 *  - Seam: none. Real engines, typed methods only. Ids are counted from the case's first page, never compared as absolute values.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { pageMeta } from '../helpers/page-body-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });

describe('engine parity: page id draws', () => {
  parityTest('an update, a revival, a shell, a refused write and a rolled-back write each spend one page id', {
    methods: ['putPage', 'softDeletePage', 'createSegmentedPageShell', 'transaction'],
    timeout: 90_000,
  }, async (engine: BrainEngine) => {
    const first = (await engine.putPage('notes/first', page('First'))).id;
    // Each step names the id the next new page gets, counted from the first page.
    const next = async (slug: string) => (await engine.putPage(slug, page(slug))).id - first;
    const steps: Record<string, unknown> = {};
    steps.created = await next('notes/a');
    // An update of a live page: the INSERT's row is built (and its id drawn) before ON CONFLICT turns it into an update.
    const same = (await engine.putPage('notes/first', { ...page('First'), compiled_truth: 'First, again' })).id - first;
    steps.updatedKeepsItsId = same;
    steps.afterUpdate = await next('notes/b');
    // A soft-deleted page comes back through the same INSERT.
    await engine.softDeletePage('notes/a');
    steps.revivedKeepsItsId = (await engine.putPage('notes/a', page('A again'))).id - first;
    steps.afterRevival = await next('notes/c');
    // A segmented shell is a plain INSERT: its id is drawn too.
    steps.shell = (await engine.createSegmentedPageShell('notes/seg', pageMeta('Seg'), { sourceId: 'default' })).id - first;
    // Writes the database refuses inside the INSERT, after the id was drawn: an inline body over a segmented page
    // (pages_body_storage_chk), a second shell for a taken slug (the unique key) and a shell for a source that does not exist
    // (the foreign key). The source check of putPage itself (lockPageKeys) comes before the INSERT and draws nothing.
    const refuses = (run: () => Promise<unknown>) => run().then(() => false, () => true);
    steps.refusedOverSegmented = await refuses(() => engine.putPage('notes/seg', page('Seg body')));
    steps.refusedDuplicateShell = await refuses(() => engine.createSegmentedPageShell('notes/seg', pageMeta('Seg'), { sourceId: 'default' }));
    steps.refusedShellSource = await refuses(() => engine.createSegmentedPageShell('notes/ghost', pageMeta('Ghost'), { sourceId: 'no-such-source' }));
    steps.refusedMissingSourcePut = await refuses(() => engine.putPage('notes/ghost', page('Ghost'), { sourceId: 'no-such-source' }));
    steps.afterRefusals = await next('notes/d');
    // A transaction that rolls back keeps the ids its writes drew.
    let rolledBack = false;
    try {
      await engine.transaction(async (tx) => {
        await tx.putPage('notes/rolled', page('Rolled'));
        await tx.putPage('notes/first', { ...page('First'), compiled_truth: 'First, thrice' });
        throw new Error('roll back');
      });
    } catch (error) { rolledBack = (error as Error).message === 'roll back'; }
    steps.rolledBack = rolledBack;
    steps.afterRollback = await next('notes/e');
    expect(steps).toEqual({
      created: 1,
      updatedKeepsItsId: 0,
      afterUpdate: 3,
      revivedKeepsItsId: 1,
      afterRevival: 5,
      shell: 6,
      refusedOverSegmented: true,
      refusedDuplicateShell: true,
      refusedShellSource: true,
      refusedMissingSourcePut: true,
      afterRefusals: 10,
      rolledBack: true,
      afterRollback: 13,
    });
    return steps;
  });
});
