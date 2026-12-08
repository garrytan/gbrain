/**
 * The follower never delays a primary call (src/shadow/follow.ts): two writes started back to back, with no await between them, reach the
 * primary as with it off (each primary member is called in the wrapper call's own tick), and the Rust copy agrees once reconcile has run. Shared by
 * test/shadow-follow-no-delay.test.ts (PGLite) and test/e2e/shadow-follow-no-delay.test.ts (Postgres, pools of 1 and 4).
 *
 * Authoring gate (docs/TESTING.md): (1) protects "with shadow follow on, a later save of the same page never lands before an earlier one"; the
 * PRIMARY is checked first, then the copy. (2) Fails before the fix: a write whose targets needed a query (a delete, or a page ref) read before
 * its call, so the primary member was not called in the wrapper's tick; on PGLite deletePage then putPage left the page deleted, and on PGLite
 * and Postgres with a pool of 1 removeTag then addTag left the tag removed, unlike follow off. (3) Neighbours: the producer tests
 * (test/shadow-follow-producer.test.ts) pin the items; the follow scenarios pin the copy after awaited writes, never two calls in flight.
 * (4) No seam: the real wrapper; the copy check uses the real follower, follow child and reconciler with the real addon.
 *
 * The second group pins a write that reads its page id after its call: (1) protects "a followed write never waits for its own read", "its batch
 * carries the time its call committed" and "a rename beside the read is never trusted". (2) Fails before the fix: a PGLite transaction awaiting
 * such a write never settled, addTag did not answer while its read was held, a rename on an ended transaction left every later write
 * `page_renamed`, and a rename in a reserved connection's transaction let the read name the page now at the slug. (3) and (4) as above; the
 * read is held by patching the primary's executeRaw on its SQL mark, as test/shadow-follow-post-read.test.ts does.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { openFollowRig } from './follow-rig.ts';
import { pendingSink } from './follow-producer.ts';
import { fillSeedFixture } from './shadow-seed-fixture.ts';

export interface NoDelayContext {
  /** A fresh primary per test (each test seeds it). */
  primary: () => BrainEngine;
  /** A second fresh primary, for the follow-off run a comparison needs. */
  twin: () => Promise<BrainEngine>;
  /** The real addon, or null when it is not built: the copy check is then a named skip (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error). */
  addon: (() => RustAddon) | null;
  kind: 'pglite' | 'postgres';
  /**
   * True when two calls started back to back reach the database in call order with follow off (PGLite; Postgres with a pool of 1). With a pool
   * of 4 the two calls run on two connections, so their order is a race even with follow off: the comparison then does not apply, and the
   * same-tick check is what proves the follower adds no delay.
   */
  callOrderKept: boolean;
  tempDir: () => string;
}

const SLUG = 'people/alice-example';
const TAG_SLUG = 'companies/acme-example';
const NEW = { type: 'person' as const, title: 'Alice New', compiled_truth: 'Alice New works on widgets.', timeline: '' };
const TAG = 'nd-tag';

/** The primary with shadow follow on (write sampling off), publishing to a sink that drops every batch. */
const followOn = (primary: BrainEngine): BrainEngine =>
  wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink: { publish: () => {} } } }) as unknown as BrainEngine;

/** deletePage then putPage of the same slug, the second started before the first answers. */
async function deleteThenPut(engine: BrainEngine): Promise<void> {
  const gone = engine.deletePage(SLUG);
  const put = engine.putPage(SLUG, NEW);
  await Promise.all([gone, put]);
}

/** removeTag then addTag of the same tag (both name the page by a page ref), the second started before the first answers. */
async function removeThenAddTag(engine: BrainEngine): Promise<void> {
  const removed = engine.removeTag(TAG_SLUG, TAG);
  const added = engine.addTag(TAG_SLUG, TAG);
  await Promise.all([removed, added]);
}

/** What the two pairs leave on `engine`. */
async function primaryState(engine: BrainEngine): Promise<{ title: string | null; tagged: boolean }> {
  return { title: (await engine.getPage(SLUG))?.title ?? null, tagged: (await engine.getTags(TAG_SLUG)).includes(TAG) };
}

/** The primary with shadow follow on, its items collected; `settled()` waits until every write sent so far has published. */
function followSeats(primary: BrainEngine) {
  const items: Invalidation[] = [];
  const sink = pendingSink((b) => { items.push(...b.items); });
  const engine = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink } }) as unknown as BrainEngine;
  return { engine, items, settled: () => sink.settled() };
}

/** Holds the first page-id read a followed write sends after its call until `go()`; `at` resolves once it is held. */
function holdPostRead(primary: BrainEngine) {
  let reached!: () => void; let go!: () => void; let hooked = false;
  const at = new Promise<void>((r) => { reached = r; }); const open = new Promise<void>((r) => { go = r; });
  const real = primary.executeRaw;
  (primary as unknown as { executeRaw: unknown }).executeRaw = async function held(this: unknown, sql: string, ...rest: unknown[]) {
    if (!hooked && typeof sql === 'string' && sql.includes('/* shadow-follow page-id read */')) { hooked = true; reached(); await open; }
    return (real as Function).call(this, sql, ...rest);
  };
  return { at, go, restore: () => { (primary as unknown as { executeRaw: unknown }).executeRaw = real; } };
}

/** Rejects with `what` after `ms`: a call that never settles fails the test instead of holding it until its timeout. */
const within = <T>(ms: number, what: string, p: Promise<T>): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => { const t = setTimeout(() => reject(new Error(`${what}: not settled in ${ms} ms`)), ms); (t as { unref?: () => void }).unref?.(); })]);

const pageIdOf = async (engine: BrainEngine, slug: string): Promise<string> =>
  String((await engine.executeRaw<{ id: unknown }>(`SELECT id FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]))[0]!.id);
const tagItems = (items: Invalidation[]): Invalidation[] => items.filter((i) => i.kind !== 'invalid' && i.relation === 'tags');
const RENAMED = 'people/alice-renamed';

async function seeded(engine: BrainEngine): Promise<BrainEngine> {
  await fillSeedFixture(engine);
  await engine.addTag(TAG_SLUG, TAG);
  return engine;
}

export function defineNoDelayScenarios(ctx: NoDelayContext): void {
  describe(`the follower never delays a primary call (${ctx.kind})`, () => {
    test('with follow on, each primary member is called in the same tick as the wrapper call, in call order', async () => {
      const primary = await seeded(ctx.primary());
      const called: string[] = [];
      const restore: Array<() => void> = [];
      for (const name of ['deletePage', 'putPage', 'removeTag', 'addTag'] as const) {
        const real = (primary as unknown as Record<string, Function>)[name]!;
        (primary as unknown as Record<string, Function>)[name] = function (this: unknown, ...args: unknown[]) { called.push(name); return real.apply(this, args); };
        restore.push(() => { (primary as unknown as Record<string, Function>)[name] = real; });
      }
      try {
        const engine = followOn(primary);
        const pending = [engine.deletePage(SLUG), engine.putPage(SLUG, NEW), engine.removeTag(TAG_SLUG, TAG), engine.addTag(TAG_SLUG, TAG)];
        expect(called).toEqual(['deletePage', 'putPage', 'removeTag', 'addTag']); // before any await: nothing waited for a read
        await Promise.allSettled(pending);
      } finally {
        for (const undo of restore) undo();
      }
    }, 60_000);

    (ctx.callOrderKept ? test : test.skip)('deletePage then putPage, and removeTag then addTag, leave the primary with follow on as with follow off', async () => {
      const off = await seeded(await ctx.twin());
      await deleteThenPut(off);
      await removeThenAddTag(off);
      const expected = await primaryState(off);
      if (ctx.kind === 'pglite') expect(expected).toEqual({ title: 'Alice New', tagged: true });
      const primary = await seeded(ctx.primary());
      const engine = followOn(primary);
      await deleteThenPut(engine);
      await removeThenAddTag(engine);
      expect(await primaryState(primary)).toEqual(expected);
    }, 60_000);

    (ctx.addon ? test : test.skip)('with the real follower, the Rust copy agrees with the primary after reconcile', async () => {
      const addon = ctx.addon!();
      const primary = await seeded(ctx.primary());
      const rig = await openFollowRig(primary, addon, ctx.tempDir(), ctx.kind);
      try {
        const first = await rig.reconciler.run('full');
        expect(first.error).toBeUndefined();
        await deleteThenPut(rig.wrapped);
        await removeThenAddTag(rig.wrapped);
        const state = await primaryState(primary); // the primary first
        if (ctx.kind === 'pglite') expect(state).toEqual({ title: 'Alice New', tagged: true });
        await rig.settle();
        await new Promise((resolve) => setTimeout(resolve, 5)); // a pass restores only what was invalidated before it started
        const pass = await rig.reconciler.run('full');
        expect(pass.error).toBeUndefined();
        expect(await primaryState(rig.rust)).toEqual(state);
        expect(await rig.rust.getTags(TAG_SLUG)).toEqual(await primary.getTags(TAG_SLUG));
        const again = await rig.reconciler.run('full');
        expect(again.error).toBeUndefined();
        expect(again.repaired_rows).toBe(0);
      } finally {
        await rig.close();
      }
    }, 120_000);

    // The copy check above ends with a full pass, which repairs whatever the dirty passes missed. Here only the dirty passes the
    // follow child asks for run: a page deleted and recreated before its table is rechecked displaces the old page in the store,
    // and that page's links and timeline entries must be rechecked too, or they stay in the store under valid coverage.
    (ctx.addon ? test : test.skip)('a page deleted and recreated before a recheck leaves nothing of the old page once the dirty passes run', async () => {
      const addon = ctx.addon!();
      const primary = await seeded(ctx.primary());
      const dirty = new Set<string>();
      const rig = await openFollowRig(primary, addon, ctx.tempDir(), ctx.kind, { dirty: (relation) => dirty.add(relation) });
      try {
        expect((await rig.reconciler.run('full')).error).toBeUndefined();
        dirty.clear();
        await rig.wrapped.deletePage(SLUG);
        await rig.wrapped.putPage(SLUG, NEW);
        await rig.settle();
        for (let round = 0; dirty.size > 0 && round < 5; round++) {
          await new Promise((resolve) => setTimeout(resolve, 5)); // a pass restores only what was invalidated before it started
          const relations = [...dirty];
          dirty.clear();
          expect((await rig.reconciler.run('dirty', relations)).error).toBeUndefined();
        }
        expect(dirty.size).toBe(0);
        const full = await rig.reconciler.run('full');
        expect(full.error).toBeUndefined();
        expect(full.repaired_by_relation).toEqual({}); // the dirty passes already removed the old page's links and timeline entries
      } finally {
        await rig.close();
      }
    }, 120_000);
  });

  describe(`a write that reads its page id after its call (${ctx.kind})`, () => {
    // PGLite only: there the same sequence completes with follow off. On Postgres it did not settle in 15 s with follow off either (pool of 1: the
    // write's own statements wait for the connection the transaction holds), so it shows nothing about the follower there.
    (ctx.kind === 'pglite' ? test : test.skip)('a transaction that awaits a write sent before it gets the write\'s result: the write never waits for its read, which needs the connection the transaction holds', async () => {
      const primary = await seeded(ctx.primary());
      const f = followSeats(primary);
      const write = f.engine.addTimelineEntry(TAG_SLUG, { date: '2026-01-03', source: 'nd', summary: 'seat' });
      const seen = await within(15_000, 'the transaction awaiting the write', f.engine.transaction(async (tx) => {
        await write;
        return (await tx.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 AND t.summary = 'seat'`, [TAG_SLUG]))[0]!.n;
      }));
      expect(seen).toBe(1);
      await within(15_000, 'the write publishing', f.settled());
      expect(f.items.some((i) => i.kind !== 'invalid' && i.relation === 'timeline_entries')).toBe(true);
    }, 60_000);

    test('the caller has the result while the read waits, and the batch carries the time the call committed, not the time the read ended', async () => {
      const primary = await seeded(ctx.primary());
      const h = holdPostRead(primary);
      const batches: number[] = [];
      const sink = pendingSink((b) => { batches.push(b.committed_at); });
      try {
        const engine = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink } }) as unknown as BrainEngine;
        const tagged = engine.addTag(TAG_SLUG, 'seat-tag');
        await h.at;
        await within(15_000, 'addTag while its read is held', tagged);
        const answered = Date.now();
        await new Promise((r) => setTimeout(r, 50));
        expect(batches).toEqual([]);
        h.go();
        await sink.settled();
        expect(batches).toHaveLength(1);
        expect(batches[0]!).toBeLessThanOrEqual(answered);
      } finally { h.go(); h.restore(); await sink.settled(); }
    }, 60_000);

    test('a rename on a transaction that already ended does not leave later writes taken as renamed', async () => {
      const primary = await seeded(ctx.primary());
      const f = followSeats(primary);
      let ended!: BrainEngine;
      await f.engine.transaction(async (tx) => { ended = tx; });
      await ended.updateSlug(SLUG, RENAMED).catch(() => undefined); // Postgres: the transaction is closed; PGLite may still run it
      await f.settled();
      f.items.length = 0;
      const id = await pageIdOf(primary, TAG_SLUG);
      await f.engine.addTag(TAG_SLUG, 'after-ended');
      await f.settled();
      expect(tagItems(f.items)).toEqual([{ kind: 'rows', relation: 'tags', selector: { page_id: id, tag: 'after-ended' }, before_keys: null }]);
    }, 60_000);

    // Postgres with a pool of more than 1: PGLite's reserved connection has no transaction, and a pool of 1 refuses a reserved connection.
    (ctx.kind === 'postgres' && !ctx.callOrderKept ? test : test.skip)('a rename inside a reserved connection\'s transaction beside the read makes the target relation-level, never the page now at the slug', async () => {
      const primary = await seeded(ctx.primary());
      const f = followSeats(primary);
      const a = await pageIdOf(primary, SLUG);
      const h = holdPostRead(primary);
      try {
        const tagged = f.engine.addTag(SLUG, 'seat-tag');
        await h.at;
        await f.engine.withReservedConnection(async (conn) => (conn as unknown as { transaction<T>(run: (tx: BrainEngine) => Promise<T>): Promise<T> }).transaction(async (tx) => {
          await tx.updateSlug(SLUG, RENAMED);
          await tx.putPage(SLUG, NEW);
        }));
        const b = await pageIdOf(primary, SLUG);
        expect(b).not.toBe(a);
        h.go();
        await tagged;
        await f.settled();
        expect((await primary.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM tags WHERE page_id = $1 AND tag = 'seat-tag'`, [a]))[0]!.n).toBe(1);
        expect(tagItems(f.items)).toContainEqual({ kind: 'relation', relation: 'tags', reason: 'page_renamed' });
        expect(tagItems(f.items).some((i) => i.kind === 'rows' && i.selector.page_id === b)).toBe(false);
      } finally { h.go(); h.restore(); }
    }, 60_000);
  });
}
