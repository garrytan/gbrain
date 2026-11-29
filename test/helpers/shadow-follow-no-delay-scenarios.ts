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
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { openFollowRig } from './follow-rig.ts';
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
}
