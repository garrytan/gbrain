/**
 * Managed-brain write samples (write-capture.ts `managed`), shared by the PGLite and Postgres write-compare suites: on a managed
 * brain the managed writer's pinned bookkeeping (managed-members.ts) is not a write the comparison reads, its page stamps after a
 * sampled putPage of the same page are replayed with it (WriteEvent.then_ops), and an in-transaction reason names the member
 * that caused it. A brain that is not managed sends exactly the lines it always did.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import { createWriteComparer } from '../../src/shadow/write-compare-child.ts';
import type { WriteEvent } from '../../src/shadow/write-compare.ts';
import { MANAGED_REPLAYED } from '../../src/shadow/managed-members.ts';
import { fillSeedFixture } from './shadow-seed-fixture.ts';
import { page, settle, tallyOn, until, type WriteCompareContext } from './shadow-write-compare-scenarios.ts';

const ORIGIN = (slug: string) => ({ sourceId: 'default', slug, sourcePath: `${slug}.md` });
const INGEST = { sourceId: 'default', sourceKind: 'markdown', ingestedVia: 'sync', ingestedAt: '2026-11-01T00:00:00.000Z' };

export function defineManagedWriteScenarios(ctx: WriteCompareContext): void {
  const primary = ctx.primary;
  const addonOf = (): RustAddon => ctx.addon!();
  /** The primary behind the write sampler at rate 1, managed or not (`managed` undefined: the option is not passed at all). */
  function rig(managed?: boolean) {
    const inbox: WriteEvent[] = [];
    const sampler = createWriteSampler({ rate: 1, send: (line) => { inbox.push(JSON.parse(line)); return true; }, active: () => true, ...(managed === undefined ? {} : { managed }) });
    const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
    return { inbox, wrapped: wrapShadowEngine(primary(), sink, { sampleRate: 0, writes: sampler }) };
  }
  const puts = (inbox: WriteEvent[]) => inbox.filter((e) => e.op === 'putPage');
  /** The seed brain once per primary: a PGLite primary is reset for each transaction, a Postgres clone (one per test) is filled once and each transaction uses its own page. */
  let filled: BrainEngine | undefined;
  const fresh = async () => {
    if (ctx.kind === 'postgres') { if (filled === primary()) return; filled = primary(); }
    await ctx.reset(); await fillSeedFixture(primary());
  };
  /** The putPage line of one transaction `act` runs, on a fresh brain. */
  async function one(managed: boolean | undefined, act: (tx: BrainEngine) => Promise<void>): Promise<WriteEvent> {
    await fresh();
    const { inbox, wrapped } = rig(managed);
    await wrapped.transaction(act);
    await until(() => puts(inbox).length === 1);
    return puts(inbox)[0]!;
  }
  const real = async (events: WriteEvent[]) => {
    const dir = ctx.tempDir(); const on = tallyOn(dir);
    await settle(createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addonOf() } as never, scratchRoot: ctx.tempDir() }), events);
    return on.counts();
  };

  describe('managed brain write samples', () => {
    test('the managed writer\'s grouped-publication store before a page write is bookkeeping on a managed brain, and a prior write that is not compared otherwise', async () => {
      const act = async (tx: BrainEngine) => { await (tx as any).groupPublishStore(); await tx.putPage('people/gus-example', page('Gus Example')); };
      const plain = await one(undefined, act);
      expect(plain).toMatchObject({ outcome: 'uncomparable', reason: 'in_transaction_prior_write' });
      const managed = await one(true, act);
      expect(managed.outcome).toBeUndefined();
      expect(managed.pre).toBeDefined();
    }, 120_000);

    test('a page stamp the managed writer makes after the page write is sent with it, in order, and is a later write that is not compared on a brain that is not managed', async () => {
      const act = async (tx: BrainEngine) => {
        const written = await tx.putPage('people/hal-example', page('Hal Example'));
        await (tx as any).bindPageOrigin({ ...ORIGIN('people/hal-example'), pageId: written.id }); // as the managed writer calls it: the id the page write returned
        await (tx as any).stampPageIngest('people/hal-example', INGEST);
      };
      const managed = await one(true, act);
      expect(managed.outcome).toBeUndefined();
      expect(managed.then_ops).toEqual(['bindPageOrigin', 'stampPageIngest']);
      expect(managed.then).toHaveLength(2);
      expect(JSON.stringify(managed.then)).not.toContain('pageId'); // the replay binds by slug: the scratch brain's page ids differ
      expect(await one(undefined, act)).toMatchObject({ outcome: 'uncomparable', reason: 'in_transaction_later_write' });
    }, 120_000);

    test('a page stamp of another page, or of no page by slug, is not replayed: the sample is not compared and the reason names the member', async () => {
      const other = await one(true, async (tx) => { await tx.putPage('people/ida-example', page('Ida Example')); await (tx as any).stampPageIngest('people/other-example', INGEST); });
      expect(other).toMatchObject({ outcome: 'uncomparable', reason: 'in_transaction_later_write:stampPageIngest' });
      const byId = await one(true, async (tx) => { await tx.putPage('people/jo-example', page('Jo Example')); await (tx as any).bindPageOrigin({ sourceId: 'default', pageId: 1, sourcePath: 'x.md' }); });
      expect(byId).toMatchObject({ outcome: 'uncomparable', reason: 'in_transaction_later_write:bindPageOrigin' });
      // The primary binds by id first: a bind that names this page's slug but another page's id writes the other page, so it is not replayed by slug.
      const otherId = await one(true, async (tx) => { const p = await tx.putPage('people/kim-example', page('Kim Example')); await (tx as any).bindPageOrigin({ ...ORIGIN('people/kim-example'), pageId: Number(p.id) + 987654 }); });
      expect(otherId).toMatchObject({ outcome: 'uncomparable', reason: 'in_transaction_later_write:bindPageOrigin' });
    }, 120_000);

    test('on a managed brain a write the managed writer does not pin is named in the reason, never passed', async () => {
      const managed = await one(true, async (tx) => { await tx.deleteOwnedLinks(1, 'markdown', [1]); await tx.putPage('people/kai-example', page('Kai Example')); });
      expect(managed).toMatchObject({ outcome: 'uncomparable', reason: 'in_transaction_prior_write:deleteOwnedLinks' });
      const plain = await one(false, async (tx) => { await tx.deleteOwnedLinks(1, 'markdown', [1]); await tx.putPage('people/kai-example', page('Kai Example')); });
      expect(plain).toMatchObject({ outcome: 'uncomparable', reason: 'in_transaction_prior_write' });
    }, 120_000);

    test('a brain that is not managed sends the same line shape it always did: a contextual-retrieval stamp rides in then, with no then_ops', async () => {
      for (const managed of [undefined, false, true]) {
        const event = await one(managed, async (tx) => { await tx.putPage('people/lux-example', page('Lux Example')); await tx.updatePageContextualRetrievalState('people/lux-example', 'default', 'title', null); });
        expect(event.outcome).toBeUndefined();
        expect(event.then).toHaveLength(1);
        expect('then_ops' in event).toBe(false); // every call is the stamp, so even a managed line leaves then_ops out
        expect(Object.keys(event).sort()).toEqual(['args', 'moved', 'op', 'post', 'pre', 't', 'then']);
      }
    }, 180_000);
  });

  (ctx.addon ? describe : describe.skip)('managed brain write samples, replayed on a scratch Rust store', () => {
    test('a managed page write with its grouped-publication store before it and both page stamps after it is comparable', async () => {
      const event = await one(true, async (tx) => {
        await (tx as any).groupPublishStore();
        await tx.putPage('people/max-example', page('Max Example'));
        await (tx as any).bindPageOrigin(ORIGIN('people/max-example'));
        await (tx as any).stampPageIngest('people/max-example', INGEST);
      });
      expect(event.then_ops).toEqual(['bindPageOrigin', 'stampPageIngest']);
      expect(await real([event])).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0 });
    }, 120_000);

    test('the replay runs only the calls the sampler sends: an unknown then op, or a then_ops that does not match then, is not compared', async () => {
      const event = await one(true, async (tx) => { await tx.putPage('people/ned-example', page('Ned Example')); await (tx as any).stampPageIngest('people/ned-example', INGEST); });
      expect(event.then_ops).toEqual(['stampPageIngest']);
      expect([...MANAGED_REPLAYED].sort()).toEqual(['bindPageOrigin', 'stampPageIngest']);
      const unknown = { ...event, then_ops: ['deletePage'] };
      const short = { ...event, then_ops: [] };
      expect(await real([unknown, short])).toMatchObject({ comparable: 0, uncomparable: 2, uncomparable_by_reason: { then_op_unknown: 2 } });
    }, 120_000);
  });
}
