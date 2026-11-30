/**
 * Managed-brain write samples (write-capture.ts `managed`), shared by the PGLite and Postgres write-compare suites.
 *
 * Write sampling is off inside transactions: a write there is booked uncomparable `in_transaction` at its call, with no
 * preimage read, nothing held and no read-back. A managed page write runs inside a transaction (the grouped-publication
 * store before it, its page stamps after it), so on a managed brain it is never compared and never passed: these
 * scenarios pin that, through the real wrapper and sampler at rate 1, and that sampling on saves exactly what sampling off
 * saves. The managed rules (managed-members.ts) and the replay of a managed page stamp (WriteEvent.then_ops) stay in place
 * for when in-transaction capture lands; the replay's guard is pinned below on a write sampled outside a transaction.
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
/** The line every sampled write inside a transaction gets: uncomparable at its call, nothing read or replayed. */
const IN_TX = { t: 'write', outcome: 'uncomparable', reason: 'in_transaction' } as const;
/** Fields a line carries only when the write was read and sent for comparison. */
const COMPARED_FIELDS = ['pre', 'post', 'args', 'then', 'then_ops', 'moved', 'v', 'producer_adapter_version'];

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
  /** Every line one transaction `act` sends, on a fresh brain, once its putPage line is in. */
  async function lines(managed: boolean | undefined, act: (tx: BrainEngine) => Promise<void>): Promise<WriteEvent[]> {
    await fresh();
    const { inbox, wrapped } = rig(managed);
    await wrapped.transaction(act);
    await until(() => puts(inbox).length === 1);
    return inbox;
  }
  /** No line of the transaction was read or sent for comparison: each sampled write is either booked in_transaction or a family the pilot does not compare. */
  const noneCompared = (inbox: WriteEvent[]) => {
    for (const e of inbox) {
      expect(e.outcome === 'uncomparable' || e.outcome === 'capability_missing').toBe(true);
      for (const field of COMPARED_FIELDS) expect(field in e).toBe(false);
    }
    for (const e of puts(inbox)) expect(e).toEqual({ ...IN_TX, op: 'putPage' });
  };
  /** The tally a real comparer (scratch Rust store) keeps for `events`. */
  const real = async (events: WriteEvent[]) => {
    const dir = ctx.tempDir(); const on = tallyOn(dir);
    await settle(createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addonOf() } as never, scratchRoot: ctx.tempDir() }), events);
    return on.counts();
  };
  /** The pages as saved, without ids, times, revisions or the search vector (they differ run to run, not by sampling). */
  const pagesOf = async (e: BrainEngine) => {
    const rows = await e.executeRaw<{ r: unknown }>(`SELECT to_jsonb(p) - 'id' - 'search_vector' - 'created_at' - 'updated_at' AS r FROM pages p ORDER BY source_id, slug`);
    return rows.map(({ r }) => { const o = (typeof r === 'string' ? JSON.parse(r) : r) as Record<string, unknown>; for (const k of Object.keys(o)) if (/_at$|uuid|revision/.test(k)) delete o[k]; return o; });
  };
  /** A managed page write as the managed writer makes it: the grouped-publication store, the page write, then its origin and ingest stamps. */
  const managedWrite = (slug: string, title: string) => async (tx: BrainEngine) => {
    await (tx as any).groupPublishStore();
    const written = await tx.putPage(slug, page(title));
    await (tx as any).bindPageOrigin({ ...ORIGIN(slug), pageId: written.id });
    await (tx as any).stampPageIngest(slug, INGEST);
  };

  describe('managed brain write samples inside a transaction are booked in_transaction, never compared', () => {
    test('a page write after the grouped-publication store is uncomparable in_transaction at its call, managed or not', async () => {
      for (const managed of [true, undefined]) {
        const inbox = await lines(managed, async (tx) => { await (tx as any).groupPublishStore(); await tx.putPage('people/gus-example', page('Gus Example')); });
        noneCompared(inbox);
      }
    }, 120_000);

    test('a managed page write with its origin and ingest stamps after it sends no then and no then_ops: nothing is replayed', async () => {
      const inbox = await lines(true, managedWrite('people/hal-example', 'Hal Example'));
      noneCompared(inbox);
      expect(puts(inbox)).toHaveLength(1);
    }, 120_000);

    test('a page stamp of another page, or a bind by page id, leaves the page write in_transaction with the plain reason, not a member-named one', async () => {
      const other = await lines(true, async (tx) => { await tx.putPage('people/ida-example', page('Ida Example')); await (tx as any).stampPageIngest('people/other-example', INGEST); });
      noneCompared(other);
      const byId = await lines(true, async (tx) => { await tx.putPage('people/jo-example', page('Jo Example')); await (tx as any).bindPageOrigin({ sourceId: 'default', pageId: 1, sourcePath: 'x.md' }); });
      noneCompared(byId);
    }, 120_000);

    test('a write the managed writer does not pin, before the page write, is booked in_transaction too; neither line is compared', async () => {
      for (const managed of [true, false]) {
        const inbox = await lines(managed, async (tx) => { await tx.deleteOwnedLinks(1, 'markdown', [1]); await tx.putPage('people/kai-example', page('Kai Example')); });
        noneCompared(inbox);
      }
    }, 120_000);

    test('managed, not managed or not said, a page write with a contextual-retrieval stamp after it sends the same line: in_transaction, no then', async () => {
      const shapes: string[][] = [];
      for (const managed of [undefined, false, true]) {
        const inbox = await lines(managed, async (tx) => { await tx.putPage('people/lux-example', page('Lux Example')); await tx.updatePageContextualRetrievalState('people/lux-example', 'default', 'title', null); });
        noneCompared(inbox);
        shapes.push(Object.keys(puts(inbox)[0]!).sort());
      }
      expect(shapes).toEqual([['op', 'outcome', 'reason', 't'], ['op', 'outcome', 'reason', 't'], ['op', 'outcome', 'reason', 't']]);
    }, 180_000);

    test('sampling on saves exactly what sampling off saves for a managed page write, and the sampled run sends nothing to compare', async () => {
      const slug = 'people/oslo-example';
      await fresh();
      await primary().transaction(managedWrite(slug, 'Oslo Example')); // sampling off: the bare primary
      const off = await pagesOf(primary());
      expect(off.find((p) => p.slug === slug)).toMatchObject({ source_path: `${slug}.md`, source_kind: 'markdown', ingested_via: 'sync' });
      await primary().deletePage(slug);
      const { inbox, wrapped } = rig(true);
      await wrapped.transaction(managedWrite(slug, 'Oslo Example'));
      await until(() => puts(inbox).length === 1);
      expect(await pagesOf(primary())).toEqual(off);
      noneCompared(inbox);
    }, 120_000);
  });

  (ctx.addon ? describe : describe.skip)('managed brain write samples, given to a real comparer on a scratch Rust store', () => {
    test('a managed transaction sampled at rate 1 gives the comparer nothing to compare: 0 comparable, each in_transaction line uncomparable', async () => {
      const inbox = await lines(true, managedWrite('people/max-example', 'Max Example'));
      const counts = await real(inbox);
      expect({ comparable: counts.comparable, unexplained_difference: counts.unexplained_difference }).toEqual({ comparable: 0, unexplained_difference: 0 });
      const inTx = inbox.filter((e) => e.reason === 'in_transaction').length;
      expect(inTx).toBeGreaterThan(0);
      expect(counts).toMatchObject({ uncomparable: inTx, uncomparable_by_reason: { in_transaction: inTx } });
    }, 120_000);

    test('the replay runs only the calls the sampler sends: an unknown then op, or a then_ops that does not match then, is not compared', async () => {
      // A page write sampled outside a transaction (the replay guard needs no in-transaction capture): sent as is it compares; with a then it never sent, it does not.
      await fresh();
      const { inbox, wrapped } = rig(true);
      await wrapped.putPage('people/ned-example', page('Ned Example'));
      await until(() => puts(inbox).length === 1);
      const event = puts(inbox)[0]!;
      expect(event.outcome).toBeUndefined();
      expect([...MANAGED_REPLAYED].sort()).toEqual(['bindPageOrigin', 'stampPageIngest']);
      const then = [['people/ned-example', INGEST]];
      const unknown = { ...event, then, then_ops: ['deletePage'] };
      const short = { ...event, then, then_ops: [] };
      expect(await real([event, unknown, short])).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 2, uncomparable_by_reason: { then_op_unknown: 2 } });
    }, 120_000);
  });
}
