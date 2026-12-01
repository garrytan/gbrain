/**
 * The derived-link scenarios shared by test/shadow-write-compare.test.ts (PGLite) and test/e2e/shadow-write-compare.test.ts (Postgres): a page save and
 * its own derived-link rewrite (replaceDerivedLinks) in one transaction, sampled with transaction capture on (captureTransactionWritesForTests, tests
 * only), replayed on a scratch Rust store with the real addon. Production never captures in a transaction: the switch-off case pins that.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine, LinkBatchInput } from '../../src/core/engine.ts';
import type { RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { captureTransactionWritesForTests, createWriteSampler } from '../../src/shadow/write-capture.ts';
import { readSideRows } from '../../src/shadow/derived-links-capture.ts';
import { createWriteComparer } from '../../src/shadow/write-compare-child.ts';
import type { WriteEvent } from '../../src/shadow/write-compare.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { fillSeedFixture } from './shadow-seed-fixture.ts';
import { onReadBack, page, row5, settle, tallyOn, until, type WriteCompareContext } from './shadow-write-compare-scenarios.ts';
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { writeGeneration } from '../../src/shadow/attach.ts';
import type { ShadowStatus } from '../../src/core/engine-swap/readiness.ts';
import { projectLinksFence } from '../../src/core/links-fence-projection.ts';
import { relationSemantics, setPackRelationSemantics } from '../../src/core/link-validity.ts';
import { __setPackLocatorForTests, _resetPackLocatorForTests, _resetPackCacheForTests } from '../../src/core/schema-pack/index.ts';
import { bundledPackPath } from '../../src/core/schema-pack/bundled-assets.ts';

const SRC = 'default';
const ACME = 'companies/acme-example';
const ALICE = 'people/alice-example';
const DORA = 'people/dora-example';
type Edge = { to: string; type?: string; context?: string };
const row = (from: string, e: Edge): LinkBatchInput => ({
  from_slug: from, to_slug: e.to, link_type: e.type ?? 'member_of', context: e.context ?? `${from} names ${e.to}`, link_source: 'markdown',
  origin_slug: from, from_source_id: SRC, to_source_id: SRC, origin_source_id: SRC,
});
const OPTS = { includeFrontmatter: false, preserveExisting: true, includeLegacyNullProducer: false };
const other = (n: number) => `people/p${String(n).padStart(2, '0')}-example`;
/** Pages `other(0)` .. `other(n - 1)`, saved on the bare primary (not sampled). */
async function others(p: BrainEngine, n: number) { for (let i = 0; i < n; i++) await p.putPage(other(i), page(`Other ${i}`), { sourceId: SRC }); }
/** `n` distinct derived edges over `targets` pages: each target with link types rel_00, rel_01, ... (none temporal). */
const edges = (n: number, targets: number): Edge[] => Array.from({ length: n }, (_, i) => ({ to: other(i % targets), type: `rel_${String(Math.floor(i / targets)).padStart(2, '0')}` }));
const wantedRows = (n: number) => Array.from({ length: n }, (_, i) => ({ producer: 'body' as const, ref_kind: 'slug' as const, target_source_id: SRC, target_ref: `people/not-yet-${i}-example`, link_type: 'mentions', context: `wants ${i}` }));

/**
 * The write a sync or put_page makes for one file page, inside one transaction: the page save, a read of the page as saved, and the derived-link
 * rewrite of that page with the revision just read (link-reconciliation.ts replacePageFileLinks).
 */
async function savePage(tx: BrainEngine, slug: string, title: string, edges: Edge[], opts: Record<string, unknown> = {}, origin: Record<string, unknown> = {}) {
  await tx.putPage(slug, page(title), { sourceId: SRC });
  const snap = await tx.readPageSnapshot(slug, { sourceId: SRC });
  if (!snap) throw new Error('no snapshot');
  return tx.replaceDerivedLinks({ slug, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation, ...origin } as never,
    edges.map((e) => row(slug, e)), { ...OPTS, ...opts } as never);
}

export function defineDerivedLinkScenarios(ctx: WriteCompareContext): void {
  const primary = ctx.primary;
  /** With `follow`, the real follower is the wrapper's sink and its write counts are the sampler's, as attach.ts wires them (it reads nothing: no child). */
  function rig(generation?: () => number, follow = false) {
    const inbox: WriteEvent[] = [];
    const follower = follow ? new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads in this rig'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child in this rig'); } }) : undefined;
    const counts = follower ? { generation: writeGeneration(follower), derivedGeneration: writeGeneration(follower, true) } : { generation };
    const sampler = createWriteSampler({ rate: 1, ...counts, send: (line) => { inbox.push(JSON.parse(line)); return true; }, active: () => true });
    const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
    return { inbox, wrapped: wrapShadowEngine(primary(), sink, { sampleRate: 0, writes: sampler, ...(follower ? { follow: { sink: follower } } : {}) }) };
  }
  /** Runs `act` on the sampled primary (after the seed and `seed`), waits for `expectEvents` events, then replays them on scratch Rust stores. */
  async function replay(act: (engine: BrainEngine, sent: (n: number) => Promise<void>) => Promise<unknown>, expectEvents: number, opts: { seed?: (engine: BrainEngine) => Promise<unknown>; tamper?: (e: WriteEvent) => void; generation?: () => number; follow?: boolean } = {}) {
    await ctx.reset();
    await fillSeedFixture(primary(), 'member_of');
    await opts.seed?.(primary());
    const dir = ctx.tempDir();
    const { inbox, wrapped } = rig(opts.generation, opts.follow);
    // `sent(n)`: waits until n page-save events are sent (a sample reads its rows back after the commit: a later transaction would otherwise move them first).
    await act(wrapped, (n) => until(() => inbox.filter((e) => e.op === 'putPage').length >= n));
    await until(() => inbox.length >= expectEvents);
    await new Promise((r) => setTimeout(r, 50)); // nothing more is sent
    const on = tallyOn(dir);
    const scratch = ctx.tempDir();
    const comparer = createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: ctx.addon!() as RustAddon } as never, scratchRoot: scratch });
    if (opts.tamper) inbox.forEach(opts.tamper);
    await settle(comparer, inbox);
    return { tally: on.counts(), inbox, scratch };
  }
  const shape = (inbox: WriteEvent[]) => inbox.map((e) => [e.op, e.outcome, e.reason]);

  (ctx.addon ? describe : describe.skip)('a page save and its own derived-link rewrite in one transaction', () => {
    test('with transaction capture off (production), the save is booked uncomparable (in_transaction) and the rewrite capability_missing, and both commit', async () => {
      const out = await replay((e) => e.transaction((tx) => savePage(tx, DORA, 'Dora Example', [{ to: ACME }])), 2);
      expect(shape(out.inbox)).toEqual([['putPage', 'uncomparable', 'in_transaction'], ['replaceDerivedLinks', 'capability_missing', undefined]]);
      expect(out.tally.comparable).toBe(0);
      expect((await primary().getLinks(DORA)).map((l) => l.to_slug)).toEqual([ACME]);
    }, 120_000);

    describe('with transaction capture on (tests only)', () => {
      beforeAll(() => captureTransactionWritesForTests(true));
      afterAll(() => captureTransactionWritesForTests(false));

      test('a new page with a new derived link is compared, as one sample, and matches', async () => {
        const out = await replay((e) => e.transaction((tx) => savePage(tx, DORA, 'Dora Example', [{ to: ACME }])), 1);
        expect(out.inbox.map((e) => [e.op, e.outcome, e.reason, (e.then as Array<{ op: string }> | undefined)?.map((t) => t.op)])).toEqual([['putPage', undefined, undefined, ['replaceDerivedLinks']]]);
        expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0, capability_missing: 0 });
        expect(readdirSync(out.scratch)).toEqual([]);
      }, 120_000);

      test('an edit that replaces one derived link and removes another, and one that removes the last, are each compared and match', async () => {
        const out = await replay(async (e, sent) => {
          await e.transaction((tx) => savePage(tx, ALICE, 'Alice Edited', [{ to: DORA, context: 'new edge' }]));
          await sent(1);
          await e.transaction((tx) => savePage(tx, DORA, 'Dora Edited', []));
        }, 2, { seed: async (p) => {
          await p.putPage(DORA, page('Dora Example'), { sourceId: SRC });
          await savePage(p, ALICE, 'Alice Example', [{ to: ACME }, { to: DORA, context: 'old edge' }]);
          await savePage(p, DORA, 'Dora Example', [{ to: ACME }]);
        } });
        expect(shape(out.inbox)).toEqual([['putPage', undefined, undefined], ['putPage', undefined, undefined]]);
        expect(out.tally).toMatchObject({ comparable: 2, unexplained_difference: 0, uncomparable: 0 });
        expect((await primary().getLinks(DORA)).filter((l) => l.link_source === 'markdown')).toEqual([]);
      }, 120_000);

      test('a derived-link rewrite whose stored rows differ on the Rust side is counted unexplained_difference, never comparable', async () => {
        // What the primary read back is given a link context it never wrote: the Rust rewrite of the same page then reads back a different link.
        const out = await replay((e) => e.transaction((tx) => savePage(tx, DORA, 'Dora Example', [{ to: ACME }])), 1, { seed: (p) => p.putPage(DORA, page('Dora Example'), { sourceId: SRC }), tamper: (ev) => {
          const post = ev.post as { links?: Array<Record<string, unknown>> } | undefined;
          const own = post?.links?.find((l) => l.from_slug === DORA);
          if (own) own.context = 'not what the primary wrote';
        } });
        expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 1 });
      }, 120_000);

      test('a rewrite on an origin with temporal links is not compared (rust_temporal_evidence_missing): master Rust writes no temporal evidence on a page save', async () => {
        const out = await replay((e) => e.transaction((tx) => savePage(tx, DORA, 'Dora Example', [{ to: ACME, type: 'works_at' }])), 1);
        expect(shape(out.inbox)).toEqual([['putPage', 'uncomparable', 'rust_temporal_evidence_missing']]);
        expect(out.tally.comparable).toBe(0);
      }, 120_000);

      test('a rewrite of another page than the one saved is not paired: the save is in_transaction_later_write and the rewrite capability_missing', async () => {
        const out = await replay((e) => e.transaction(async (tx) => {
          await tx.putPage(DORA, page('Dora Example'), { sourceId: SRC });
          const snap = (await tx.readPageSnapshot(ALICE, { sourceId: SRC }))!;
          await tx.replaceDerivedLinks({ slug: ALICE, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation }, [row(ALICE, { to: ACME })], OPTS);
        }), 2);
        expect(shape(out.inbox)).toEqual([['replaceDerivedLinks', 'capability_missing', undefined], ['putPage', 'uncomparable', 'in_transaction_later_write']]);
      }, 120_000);

      const reasons = (inbox: WriteEvent[]) => inbox.filter((e) => e.op === 'putPage').map((e) => e.reason);
      const thenOps = (inbox: WriteEvent[]) => inbox.filter((e) => e.op === 'putPage').map((e) => (e.then as Array<{ op: string }> | undefined)?.map((t) => t.op));
      const snapOf = async (tx: BrainEngine, slug = DORA) => (await tx.readPageSnapshot(slug, { sourceId: SRC }))!;

      test('a stamp of the page after the rewrite, or between the save and the rewrite, is replayed in log order and matches', async () => {
        const out = await replay(async (e, sent) => {
          await e.transaction(async (tx) => { await savePage(tx, DORA, 'Dora Example', [{ to: ACME }]); await tx.updatePageContextualRetrievalState(DORA, SRC, 'none', null); });
          await sent(1);
          await e.transaction(async (tx) => {
            await tx.putPage(DORA, page('Dora Edited'), { sourceId: SRC });
            await tx.updatePageContextualRetrievalState(DORA, SRC, 'title', null);
            const snap = await snapOf(tx);
            await tx.replaceDerivedLinks({ slug: DORA, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation }, [row(DORA, { to: ALICE })], OPTS);
          });
        }, 4); // each stamp is also its own event (capability_missing: the Rust store has no stamp family of its own)
        expect(thenOps(out.inbox)).toEqual([['replaceDerivedLinks', 'updatePageContextualRetrievalState'], ['updatePageContextualRetrievalState', 'replaceDerivedLinks']]);
        expect(out.tally).toMatchObject({ comparable: 2, unexplained_difference: 0, uncomparable: 0, capability_missing: 2 });
      }, 120_000);

      test('a second save of the page before the rewrite: neither save is compared (in_transaction_same_page, as on master)', async () => {
        const out = await replay((e) => e.transaction(async (tx) => {
          await tx.putPage(DORA, page('Dora First'), { sourceId: SRC });
          await savePage(tx, DORA, 'Dora Second', [{ to: ACME }]);
        }), 2);
        expect(reasons(out.inbox)).toEqual(['in_transaction_same_page', 'in_transaction_same_page']);
        expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0 });
      }, 120_000);

      test('a rewrite that names another revision than the save wrote is derived_links_revision, even when the caller catches its refusal', async () => {
        const out = await replay((e) => e.transaction(async (tx) => {
          await tx.putPage(DORA, page('Dora Example'), { sourceId: SRC });
          const snap = await snapOf(tx);
          await tx.replaceDerivedLinks({ slug: DORA, sourceId: SRC, expectedRevision: crypto.randomUUID(), sourceIncarnation: snap.sourceIncarnation }, [row(DORA, { to: ACME })], OPTS).catch(() => undefined);
        }), 1);
        expect(shape(out.inbox)).toEqual([['putPage', 'uncomparable', 'derived_links_revision']]);
        expect(out.tally.comparable).toBe(0);
      }, 120_000);

      test('a rewrite with a wrong source incarnation that the caller catches is derived_links_refused: the page changed, no link did, and readiness counts nothing', async () => {
        const out = await replay((e) => e.transaction(async (tx) => {
          await savePage(tx, DORA, 'Dora Edited', [{ to: ALICE }], {}, { sourceIncarnation: crypto.randomUUID() }).catch(() => undefined);
        }), 1, { seed: (p) => savePage(p, DORA, 'Dora Example', [{ to: ACME }]) });
        expect(shape(out.inbox)).toEqual([['putPage', 'uncomparable', 'derived_links_refused']]);
        expect((await primary().getPage(DORA, { sourceId: SRC }))?.title).toBe('Dora Edited');
        expect((await primary().getLinks(DORA)).map((l) => l.to_slug)).toEqual([ACME]);
        const t = out.tally;
        expect(t).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 1 });
        const r = row5({ write_comparisons: { state: 'measured', sample_rate: 1, comparable: t.comparable, unexplained_difference: t.unexplained_difference, uncomparable: t.uncomparable, capability_missing: t.capability_missing, capability_missing_by_family: t.capability_missing_by_family } as ShadowStatus['write_comparisons'] });
        expect(r.state).toBe('fail');
        expect(r.detail).toContain('0 of 1000 comparable');
      }, 120_000);

      test('an origin snapshot (read or null) and the real-ingest option bag are rust_derived_option_unsupported', async () => {
        const out = await replay(async (e, sent) => {
          await e.transaction(async (tx) => { await tx.putPage(DORA, page('Dora A'), { sourceId: SRC }); const snap = await snapOf(tx);
            await tx.replaceDerivedLinks({ slug: DORA, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation, snapshot: snap }, [row(DORA, { to: ACME })], OPTS); });
          await sent(1);
          await e.transaction(async (tx) => { await tx.putPage(DORA, page('Dora B'), { sourceId: SRC }); const snap = await snapOf(tx);
            await tx.replaceDerivedLinks({ slug: DORA, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation, snapshot: null }, [row(DORA, { to: ACME })], OPTS).catch(() => undefined); });
          await sent(2);
          await e.transaction((tx) => savePage(tx, DORA, 'Dora C', [{ to: ACME }], { semanticsPrimed: true, wanted: { rows: wantedRows(1), producers: ['body'] } }));
        }, 3);
        expect(reasons(out.inbox)).toEqual(['rust_derived_option_unsupported', 'rust_derived_option_unsupported', 'rust_derived_option_unsupported']);
        expect(out.tally.comparable).toBe(0);
      }, 120_000);

      test('an origin that already authors wanted rows: a rewrite without a wanted option keeps them on both sides, compares them, and matches', async () => {
        const out = await replay((e) => e.transaction((tx) => savePage(tx, DORA, 'Dora Edited', [{ to: ALICE }])), 1,
          { seed: (p) => savePage(p, DORA, 'Dora Example', [{ to: ACME }], { wanted: { rows: wantedRows(2), producers: ['body'] } }) });
        expect((out.inbox[0]!.pre as { wanted_links?: unknown[] }).wanted_links).toHaveLength(2);
        expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 0 });
      }, 120_000);

      test('a batch rewrite after the save is not paired (a named loss): the save stays in_transaction_later_write', async () => {
        const out = await replay((e) => e.transaction(async (tx) => {
          await tx.putPage(DORA, page('Dora Example'), { sourceId: SRC });
          const snap = await snapOf(tx);
          await tx.replaceDerivedLinksBatch([{ origin: { slug: DORA, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation }, links: [row(DORA, { to: ACME })], opts: OPTS }]);
        }), 2);
        expect(reasons(out.inbox)).toEqual(['in_transaction_later_write']);
        expect(out.tally.comparable).toBe(0);
      }, 120_000);

      test('a sample whose tagged call names an op the replay does not know is then_op_unknown', async () => {
        const out = await replay((e) => e.transaction((tx) => savePage(tx, DORA, 'Dora Example', [{ to: ACME }])), 1,
          { tamper: (ev) => { (ev.then as Array<{ op: string }>)[0]!.op = 'dropEverything'; } });
        expect(out.tally).toMatchObject({ comparable: 0, uncomparable: 1, uncomparable_by_reason: { then_op_unknown: 1 } });
      }, 120_000);

      test('the copy is bounded: 40 pages match and 41 are preimage_too_large', async () => {
        const out = await replay(async (e, sent) => {
          await e.transaction((tx) => savePage(tx, DORA, 'Dora Example', edges(39, 39)));
          await sent(1);
          await e.transaction((tx) => savePage(tx, ALICE, 'Alice Edited', edges(40, 40)));
        }, 2, { seed: (p) => others(p, 40) });
        expect(reasons(out.inbox)).toEqual([undefined, 'preimage_too_large']);
        expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0 });
      }, 180_000);

      test('the copy is bounded: an origin with 200 links matches and one with 201 is preimage_too_large', async () => {
        const out = await replay(async (e, sent) => {
          await e.transaction((tx) => savePage(tx, DORA, 'Dora Edited', edges(200, 20)));
          await sent(1);
          await e.transaction((tx) => savePage(tx, ALICE, 'Alice Edited', edges(201, 21)));
        }, 2, { seed: async (p) => { await others(p, 21); await savePage(p, DORA, 'Dora Example', edges(200, 20)); await savePage(p, ALICE, 'Alice Example', edges(201, 21)); } });
        expect(reasons(out.inbox)).toEqual([undefined, 'preimage_too_large']);
        expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0 });
      }, 180_000);

      test('the side rows are bounded: 200 wanted rows match and 201 are preimage_too_large', async () => {
        const out = await replay(async (e, sent) => {
          await e.transaction((tx) => savePage(tx, DORA, 'Dora Edited', [{ to: ACME }]));
          await sent(1);
          await e.transaction((tx) => savePage(tx, ALICE, 'Alice Edited', [{ to: ACME }]));
        }, 2, { seed: async (p) => {
          await savePage(p, DORA, 'Dora Example', [{ to: ACME }], { wanted: { rows: wantedRows(200), producers: ['body'] } });
          await savePage(p, ALICE, 'Alice Example', [{ to: ACME }], { wanted: { rows: wantedRows(201), producers: ['body'] } });
        } });
        expect(reasons(out.inbox)).toEqual([undefined, 'preimage_too_large']);
        expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0 });
      }, 180_000);

      test('a links-fence projection after the pair: one that writes nothing keeps the sample comparable; one that changes or clears fence links is in_transaction_later_write', async () => {
        const fence = (context: string) => [{ to: ACME, type: 'member_of', source: 'manual', context }];
        const project = async (tx: BrainEngine, rows: ReturnType<typeof fence>) => { const snap = await snapOf(tx); await projectLinksFence(tx, { id: snap.page.id, source_id: SRC }, rows); };
        const out = await replay(async (e, sent) => {
          await e.transaction(async (tx) => { await savePage(tx, DORA, 'Dora B', [{ to: ALICE }]); await project(tx, fence('kept')); });
          await sent(1);
          await e.transaction(async (tx) => { await savePage(tx, DORA, 'Dora C', [{ to: ALICE }]); await project(tx, fence('changed')); });
          await sent(2);
          await e.transaction(async (tx) => { await savePage(tx, DORA, 'Dora D', [{ to: ALICE }]); await project(tx, []); });
        }, 3, { seed: async (p) => { await savePage(p, DORA, 'Dora A', [{ to: ALICE }]); await project(p, fence('kept')); } });
        expect(reasons(out.inbox)).toEqual([undefined, 'in_transaction_later_write', 'in_transaction_later_write']);
        expect(out.tally).toMatchObject({ comparable: 1, unexplained_difference: 0, uncomparable: 2 });
      }, 120_000);

      test('a body with the explicit grammar ("Started works_at [[...]]") naming a full path is rust_temporal_evidence_missing, with or without derived links', async () => {
        // The SQL rewrite reads the saved body and writes the transition on its own, with no temporal row and no candidate link (link-temporal-evidence.ts
        // explicit grammar); master Rust writes no temporal evidence on a page save, so the pair is refused, not compared.
        const timed = { type: 'person', title: 'Dora Example', compiled_truth: 'Dora Example.', timeline: `- **2026-01-05** | Started works_at [[${ACME}]]` } as never;
        const out = await replay(async (e, sent) => {
          for (const [n, links] of [[1, [row(DORA, { to: ACME })]], [2, []]] as const) {
            await e.transaction(async (tx) => {
              await tx.putPage(DORA, timed, { sourceId: SRC });
              const snap = await snapOf(tx);
              await tx.replaceDerivedLinks({ slug: DORA, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation }, [...links], OPTS);
            });
            await sent(n);
          }
        }, 2);
        expect(reasons(out.inbox)).toEqual(['rust_temporal_evidence_missing', 'rust_temporal_evidence_missing']);
        expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0 });
        const [{ n }] = await primary().executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM link_transitions x JOIN pages o ON o.id = x.origin_page_id WHERE o.slug = $1`, [DORA]);
        expect(Number(n)).toBeGreaterThan(0); // the primary did write the evidence the Rust side would miss
      }, 120_000);

      test('a cold process with an active pack that makes a relation temporal: the rewrite is rust_temporal_evidence_missing, not an unexplained difference', async () => {
        // The relation semantics are process-global and hold the built-in table until a write entry point primes them from the active packs
        // (link-semantics-pack.ts). The save does not prime; the held rewrite does, and then writes temporal evidence for the pack's relation.
        const pack = { api_version: 'gbrain-schema-pack-v1', name: 'advisor-fixture', version: '1.0.0', extends: null, page_types: [], frontmatter_links: [],
          link_types: [{ name: 'coaches', temporal: 'state' }] };
        const file = join(ctx.tempDir(), 'pack.json');
        writeFileSync(file, JSON.stringify(pack));
        __setPackLocatorForTests((name) => name === pack.name ? file : bundledPackPath(name));
        _resetPackCacheForTests();
        try {
          const out = await replay(async (e) => {
            setPackRelationSemantics(new Map()); // a fresh process: nothing primed yet
            expect(relationSemantics('coaches')).toBe('reference');
            await e.transaction((tx) => savePage(tx, DORA, 'Dora Example', [{ to: ACME, type: 'coaches' }]));
          }, 1, { seed: (p) => p.setConfig('schema_pack', pack.name) });
          expect(shape(out.inbox)).toEqual([['putPage', 'uncomparable', 'rust_temporal_evidence_missing']]);
          expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0 });
          const [{ n }] = await primary().executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM link_relationships r JOIN pages f ON f.id = r.from_page_id WHERE f.slug = $1 AND r.link_type = 'coaches'`, [DORA]);
          expect(Number(n)).toBeGreaterThan(0); // the primary did write the evidence the Rust side would miss
        } finally {
          await primary().executeRaw(`DELETE FROM config WHERE key = 'schema_pack'`);
          setPackRelationSemantics(new Map());
          _resetPackLocatorForTests(); _resetPackCacheForTests();
        }
      }, 120_000);

      test('a raw wanted-row write after the pair is in_transaction_later_write: the paired read-back reads wanted rows, so the write would be in the primary rows and not the replay', async () => {
        const wantedOf = `UPDATE wanted_links SET context = 'changed after the rewrite' WHERE origin_page_id = (SELECT id FROM pages WHERE source_id = $1 AND slug = $2)`;
        const out = await replay((e) => e.transaction(async (tx) => {
          await savePage(tx, DORA, 'Dora Edited', [{ to: ACME }]);
          await tx.executeRaw(wantedOf, [SRC, DORA]);
        }), 2, { seed: (p) => savePage(p, DORA, 'Dora Example', [{ to: ACME }], { wanted: { rows: wantedRows(2), producers: ['body'] } }) });
        expect(shape(out.inbox)).toEqual([['executeRaw', 'capability_missing', undefined], ['putPage', 'uncomparable', 'in_transaction_later_write']]);
        expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0 });
      }, 120_000);

      test('a rewrite whose caller primed the semantics (semanticsPrimed) commits what it commits with capture off: the capture never primes them again', async () => {
        // The caller chose the semantics (here `coaches` is a dated state type); the brain's active pack says `coaches` is a plain reference. Priming again
        // would replace the caller's semantics with the pack's, and the rewrite would then write no relationship rows.
        const pack = { api_version: 'gbrain-schema-pack-v1', name: 'plain-coaches-fixture', version: '1.0.0', extends: null, page_types: [], frontmatter_links: [],
          link_types: [{ name: 'coaches' }] };
        const file = join(ctx.tempDir(), 'pack.json');
        writeFileSync(file, JSON.stringify(pack));
        __setPackLocatorForTests((name) => name === pack.name ? file : bundledPackPath(name));
        _resetPackCacheForTests();
        const relationshipRows = async () => Number((await primary().executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM link_relationships r JOIN pages f ON f.id = r.from_page_id WHERE f.slug = $1 AND r.link_type = 'coaches'`, [DORA]))[0]!.n);
        const act = (e: BrainEngine) => { setPackRelationSemantics(new Map([['coaches', 'state']])); return e.transaction((tx) => savePage(tx, DORA, 'Dora Example', [{ to: ACME, type: 'coaches' }], { semanticsPrimed: true })); };
        const seed = { seed: (p: BrainEngine) => p.setConfig('schema_pack', pack.name) };
        try {
          captureTransactionWritesForTests(false);
          await replay(act, 2, seed);
          const off = await relationshipRows();
          captureTransactionWritesForTests(true);
          const out = await replay(act, 1, seed);
          expect(off).toBeGreaterThan(0);
          expect(await relationshipRows()).toBe(off);
          expect(shape(out.inbox)).toEqual([['putPage', 'uncomparable', 'rust_temporal_evidence_missing']]); // by the caller's semantics, as the rewrite wrote
        } finally {
          captureTransactionWritesForTests(true);
          await primary().executeRaw(`DELETE FROM config WHERE key = 'schema_pack'`);
          setPackRelationSemantics(new Map());
          _resetPackLocatorForTests(); _resetPackCacheForTests();
        }
      }, 180_000);

      test('a same-process wanted-row write between the commit and the read-back marks a paired sample moved: its write count counts the side rows it reads back', async () => {
        // The real follower counts the batches: the wanted-row write moves no page or link, so only the side-row count can say another write changed a row the read-back reads.
        const out = await replay(async (e, sent) => {
          const [{ id }] = await primary().executeRaw<{ id: string }>('SELECT id::text AS id FROM pages WHERE source_id = $1 AND slug = $2', [SRC, DORA]);
          let once = true;
          const hook = onReadBack(primary(), async () => { if (once) { once = false; await e.replaceWantedLinkRows({ pageId: Number(id), sourceId: SRC }, { rows: wantedRows(1), producers: ['body'] }); } });
          try {
            await e.transaction((tx) => savePage(tx, DORA, 'Dora Edited', [{ to: ACME }]));
            await sent(1);
          } finally { hook.restore(); }
        }, 2, { follow: true, seed: (p) => savePage(p, DORA, 'Dora Example', [{ to: ACME }], { wanted: { rows: wantedRows(2), producers: ['body'] } }) });
        const save = out.inbox.find((ev) => ev.op === 'putPage')!;
        expect([save.outcome, save.moved]).toEqual([undefined, true]);
        expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable_by_reason: { moved: 1 } });
      }, 120_000);

      test('the rewrite returns what it returned on the primary: the counts ride with the sample, and a replay that returns other counts is unexplained_difference', async () => {
        // The same edge again with preserveExisting off: the primary replaces it (created 1, removed 1) and leaves the stored rows as they were.
        const act = (e: BrainEngine) => e.transaction((tx) => savePage(tx, DORA, 'Dora Edited', [{ to: ACME }], { preserveExisting: false }));
        const seed = { seed: (p: BrainEngine) => savePage(p, DORA, 'Dora Example', [{ to: ACME }]) };
        const same = await replay(act, 1, seed);
        expect((same.inbox[0]!.then as Array<{ returned?: unknown }>)[0]!.returned).toEqual({ created: 1, removed: 1 });
        expect(same.tally).toMatchObject({ comparable: 1, unexplained_difference: 0 });
        const other = await replay(act, 1, { ...seed, tamper: (e) => { const t = (e.then as Array<{ returned?: unknown }> | undefined)?.[0]; if (t) t.returned = { created: 0, removed: 0 }; } });
        expect(other.tally).toMatchObject({ comparable: 0, unexplained_difference: 1 });
      }, 180_000);

      test('a rewrite whose options change after it is called is args_changed: it reads them after its first await, so the sample would not say what it wrote', async () => {
        const out = await replay((e) => e.transaction(async (tx) => {
          await tx.putPage(DORA, page('Dora Example'), { sourceId: SRC });
          const snap = await snapOf(tx);
          const opts: Record<string, unknown> = { ...OPTS };
          const call = tx.replaceDerivedLinks({ slug: DORA, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation }, [row(DORA, { to: ACME })], opts as never);
          opts.wanted = { rows: wantedRows(1), producers: ['body'] };
          await call;
        }), 1);
        expect(reasons(out.inbox)).toEqual(['args_changed']);
        expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0 });
        const [{ n }] = await primary().executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM wanted_links w JOIN pages o ON o.id = w.origin_page_id WHERE o.slug = $1`, [DORA]);
        expect(Number(n)).toBe(1); // the primary wrote the wanted row the captured arguments do not name
      }, 120_000);

      test('a same-process write counted after the commit marks a paired sample moved: the pin covers only the page, and the fence exempts every link the origin owns', async () => {
        // The serving process's write counter moves past the pair's own between the commit and the read-back (a concurrent addLink from the origin, which the
        // fence treats as the rewrite's own). Without the counter a healthy replay would read back a link it never wrote and count unexplained_difference.
        let calls = 0;
        const out = await replay((e) => e.transaction((tx) => savePage(tx, DORA, 'Dora Example', [{ to: ACME }])), 1, { generation: () => (calls++ === 0 ? 0 : 5) });
        expect(shape(out.inbox)).toEqual([['putPage', undefined, undefined]]);
        expect(out.inbox[0]!.moved).toBe(true);
        expect(out.tally).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable_by_reason: { moved: 1 } });
      }, 120_000);

      test('a Rust store that starts from rows the primary never had is unexplained_difference: a dropped link, a wrong wanted row, a wrong relationship status or range, a wrong transition, a stale relationship', async () => {
        // ALICE owns a dated works_at link to ACME (a link, a transition and a relationship); DORA authors a wanted row. DORA's rewrite names both, so the copy
        // holds every one of those rows, and the Rust rewrite of DORA never touches ALICE's: a row imported wrong stays wrong and the read-back must see it.
        const seed = async (p: BrainEngine) => {
          await p.putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example.', timeline: `- **2026-01-05** | Started works_at [[${ACME}]]` } as never, { sourceId: SRC });
          const snap = (await p.readPageSnapshot(ALICE, { sourceId: SRC }))!;
          await p.replaceDerivedLinks({ slug: ALICE, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation }, [row(ALICE, { to: ACME, type: 'works_at' })], OPTS);
          await savePage(p, DORA, 'Dora Example', [{ to: ACME }], { wanted: { rows: wantedRows(1), producers: ['body'] } });
        };
        type Pre = { pages: Array<Record<string, string>>; links: Array<Record<string, string>>; wanted_links: Array<Record<string, string>>; link_relationships: Array<Record<string, string>>; link_transitions: Array<Record<string, string>> };
        const alice = (pre: Pre) => pre.pages.find((r) => r.slug === ALICE)!.id;
        const cases: Array<[string, ((pre: Pre) => void) | undefined]> = [
          ['nothing tampered', undefined],
          ['a dropped link', (pre) => { pre.links = pre.links.filter((l) => !(l.from_page_id === alice(pre) && l.link_type === 'works_at')); }],
          ['a wrong wanted row', (pre) => { pre.wanted_links[0]!.context = 'not what the primary holds'; }],
          ['a wrong relationship status', (pre) => { pre.link_relationships.find((r) => r.from_page_id === alice(pre))!.status_now = 'ended_unknown_date'; }],
          ['a wrong relationship range', (pre) => { const r = pre.link_relationships.find((x) => x.from_page_id === alice(pre))!; r.first_start = '2025-01-05'; r.last_start = '2025-01-05'; }],
          ['a wrong transition', (pre) => { pre.link_transitions.find((t) => t.origin_page_id === alice(pre))!.occurred_on = '2025-01-05'; }],
          ['a stale relationship', (pre) => { const r = pre.link_relationships.find((x) => x.from_page_id === alice(pre))!; pre.link_relationships.push({ ...r, link_type: 'advises' }); }],
        ];
        const seen: Array<[string, number, number]> = [];
        for (const [name, tamper] of cases) {
          const out = await replay((e) => e.transaction((tx) => savePage(tx, DORA, 'Dora Edited', [{ to: ACME }, { to: ALICE }])), 1,
            { seed, tamper: tamper && ((ev) => { if (ev.op === 'putPage' && ev.pre) tamper(ev.pre as unknown as Pre); }) });
          seen.push([name, out.tally.comparable, out.tally.unexplained_difference]);
        }
        expect(seen).toEqual(cases.map(([name, tamper]) => [name, tamper ? 0 : 1, tamper ? 1 : 0]));
      }, 600_000);

      test('ruling E: the writes a transaction notes are not what the write bar reads: a save followed by more writes is booked once, uncomparable, and criterion 5 stays closed', async () => {
        // The "noted" count is the scope log (wrapper.ts `noted`: every write a transaction sends, kept to judge its samples) and the mirror usage meter; readiness.ts
        // criterion 5 reads write_comparisons.comparable and unexplained_difference only, which only a sample the comparer settles raises.
        const out = await replay((e) => e.transaction(async (tx) => {
          await savePage(tx, DORA, 'Dora Example', [{ to: ACME }]);
          for (const to of [ALICE, ACME]) await tx.addLink(DORA, to, 'noted', 'mentions');
        }), 1);
        const saves = out.inbox.filter((e) => e.op === 'putPage');
        expect(saves.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'in_transaction_later_write']]);
        const t = out.tally;
        expect(t.comparable).toBe(0);
        expect(t.comparable + t.unexplained_difference + t.uncomparable + t.capability_missing).toBe(out.inbox.length);
        const r = row5({ write_comparisons: { state: 'measured', sample_rate: 1, comparable: t.comparable, unexplained_difference: t.unexplained_difference, uncomparable: t.uncomparable, capability_missing: t.capability_missing, capability_missing_by_family: t.capability_missing_by_family } as ShadowStatus['write_comparisons'] });
        expect(r.state).toBe('fail');
        expect(r.detail).toContain('0 of 1000 comparable');
      }, 120_000);
    });
  });

  describe('the side-row read-back', () => {
    test('reads relationship ranges as ISO dates whatever the session DateStyle: the Rust copy writes ISO, so a ::text range under SQL, DMY would differ', async () => {
      await ctx.reset();
      await fillSeedFixture(primary(), 'member_of');
      await primary().putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example.', timeline: `- **2026-01-05** | Started works_at [[${ACME}]]` } as never, { sourceId: SRC });
      const snap = (await primary().readPageSnapshot(ALICE, { sourceId: SRC }))!;
      await primary().replaceDerivedLinks({ slug: ALICE, sourceId: SRC, expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation }, [row(ALICE, { to: ACME, type: 'works_at' })], OPTS);
      const refs = [{ source: SRC, slug: ALICE }, { source: SRC, slug: ACME }];
      const under = (style: string) => primary().transaction(async (tx) => { await tx.executeRaw(`SET LOCAL DateStyle = '${style}'`); return readSideRows(tx)(refs); });
      const iso = await under('ISO, MDY');
      expect([...new Set((iso.relationships as Array<{ valid_ranges: string }>).map((r) => r.valid_ranges))]).toEqual(['{[2026-01-05,)}']); // one row per scope
      expect(await under('SQL, DMY')).toEqual(iso);
      expect(await under('German')).toEqual(iso);
    }, 120_000);
  });
}
