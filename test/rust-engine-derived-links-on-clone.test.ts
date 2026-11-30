/**
 * The Rust derived-link members that open their own transaction (store-members/link-queries.ts `atomically`), called on
 * a transaction-bound clone.
 *
 * replaceDerivedLinks, replaceDerivedLinksBatch and removeLinksByPagesAndSource each run their body in a nested
 * transaction (a savepoint on a clone), so the edges, the wanted rows and the temporal and relationship state commit
 * together or not at all. A savepoint on a clone opens only after the writes running on that clone settle
 * (rust-engine/clone-calls.ts). Counted as an ordinary write, the member was one of those running writes, so its own
 * savepoint waited for it: every `gbrain put` of a page with a wikilink waited until the persistence deadline (35 s)
 * and stayed queued. These members keep their own order on a clone (clone-calls.ts OWN_ORDER), as `transaction` does.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: each member called inside a caller's transaction returns, keeps the all-or-nothing rule when the caller
 *    fails, and still opens its savepoint only after a write already running on the same clone has settled.
 * 2. Fails when: the member waits for itself (the call stays pending), its writes survive a caller that fails or land in
 *    the parent after a nested transaction rolled back, or its savepoint opens while another write is running.
 * 3. Existing coverage: test/engine-parity/links.test.ts runs one failing replacement in a caller's transaction on every
 *    arm; test/rust-engine-transaction-lifetime.test.ts covers root served writes that open a transaction, not clones.
 * 4. Seams: the running write in the order case is held through clone-calls.ts `runServedCall`, the path every served
 *    member call on a clone takes. The test needs the addon `bun run rust:build` writes and skips without it
 *    (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an error).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { runServedCall } from '../src/core/rust-engine/clone-calls.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';

const TARGET = detectAddonTarget();
const HAVE_ADDON = TARGET !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const brains: RustBrainDir[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const brain of brains.splice(0)) {
    await brain.engine.disconnect().catch(() => undefined);
    removeBrainDir(brain.dir);
  }
});

/** How a promise ends within `ms`: `resolved`, its error message, or `pending`. */
async function within(promise: Promise<unknown>, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((resolve) => { timer = setTimeout(() => resolve('pending'), ms); });
  const settled = promise.then(() => 'resolved', (error: { message?: string }) => `rejected:${error?.message ?? String(error)}`);
  try { return await Promise.race([settled, timeout]); } finally { clearTimeout(timer); }
}

/** A promise the test resolves; afterEach resolves it too, so nothing stays pending past the test. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  releases.push(open);
  return { wait, open };
}

const link = (to: string) => ({ from_slug: 'n/origin', to_slug: to, link_type: 'cites', link_source: 'markdown' });

async function origin(engine: BrainEngine) {
  const snap = await engine.readPageSnapshot('n/origin', { sourceId: 'default' });
  return { slug: 'n/origin', sourceId: 'default', expectedRevision: snap!.revision, sourceIncarnation: snap!.sourceIncarnation };
}

/** A Rust brain with n/origin linking to n/old (committed), and n/new to link to. */
async function seeded(): Promise<BrainEngine> {
  const brain = await openRustBrain();
  brains.push(brain);
  const engine = brain.engine as unknown as BrainEngine;
  for (const slug of ['n/origin', 'n/old', 'n/new']) {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '' });
  }
  await engine.replaceDerivedLinks(await origin(engine), [link('n/old')]);
  return engine;
}

async function targets(engine: BrainEngine): Promise<string[]> {
  return (await engine.getLinks('n/origin')).map(row => row.to_slug).sort();
}

type Member = 'replaceDerivedLinks' | 'replaceDerivedLinksBatch' | 'removeLinksByPagesAndSource';
const MEMBERS: Member[] = ['replaceDerivedLinks', 'replaceDerivedLinksBatch', 'removeLinksByPagesAndSource'];

/** The member's call on `engine` and the links n/origin has once it lands. */
async function call(engine: BrainEngine, member: Member): Promise<{ run: () => Promise<unknown>; after: string[] }> {
  if (member === 'removeLinksByPagesAndSource') {
    return { run: () => engine.removeLinksByPagesAndSource([{ slug: 'n/origin', source_id: 'default' }], { linkSource: 'markdown' }), after: [] };
  }
  const from = await origin(engine);
  if (member === 'replaceDerivedLinks') return { run: () => engine.replaceDerivedLinks(from, [link('n/new')]), after: ['n/new'] };
  return { run: () => engine.replaceDerivedLinksBatch([{ origin: from, links: [link('n/new')] }]), after: ['n/new'] };
}

describe('Rust derived-link members that open their own transaction, called on a transaction-bound clone', () => {
  for (const member of MEMBERS) {
    withAddon(`${member} inside a caller's transaction returns and commits with it`, async () => {
      const engine = await seeded();
      const tx = engine.transaction(async (clone) => {
        const { run, after } = await call(clone, member);
        await run();
        return after;
      });
      tx.catch(() => undefined);
      expect(await within(tx, 10_000)).toBe('resolved');
      expect(await targets(engine)).toEqual(await tx);
    }, 60_000);

    withAddon(`${member}: a caller's transaction that fails after it keeps the old links`, async () => {
      const engine = await seeded();
      const tx = engine.transaction(async (clone) => {
        const { run } = await call(clone, member);
        await run();
        throw new Error('caller failed');
      });
      tx.catch(() => undefined);
      expect(await within(tx, 10_000)).toBe('rejected:caller failed');
      expect(await targets(engine)).toEqual(['n/old']);
    }, 60_000);

    withAddon(`${member}: a call still pending when its nested transaction fails is rolled back, never written into the parent`, async () => {
      const engine = await seeded();
      let landed: Promise<string> | undefined;
      const tx = engine.transaction(async (clone) => {
        const nested = clone.transaction(async (inner) => {
          const { run } = await call(inner, member);
          // Not awaited: the nested transaction must wait for it before it rolls back.
          landed = within(run(), 10_000);
          throw new Error('nested failed');
        });
        expect(await within(nested, 10_000)).toBe('rejected:nested failed');
        await clone.setConfig('clone.probe', 'committed');
      });
      tx.catch(() => undefined);
      expect(await within(tx, 15_000)).toBe('resolved');
      expect(await landed).toBe('resolved');
      expect(await engine.getConfig('clone.probe')).toBe('committed');
      expect(await targets(engine)).toEqual(['n/old']);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(await targets(engine)).toEqual(['n/old']);
    }, 60_000);

    withAddon(`${member}: its savepoint still opens only after a write running on the same clone settles`, async () => {
      const engine = await seeded();
      const hold = gate();
      const entered = gate();
      const tx = engine.transaction(async (clone) => {
        const { run, after } = await call(clone, member);
        const running = runServedCall(clone, 'putPage', async () => { entered.open(); await hold.wait; });
        await entered.wait;
        const nested = run();
        nested.catch(() => undefined);
        const before = await within(nested, 500);
        hold.open();
        await running;
        return { before, nested: await within(nested, 10_000), after };
      });
      tx.catch(() => undefined);
      expect(await within(tx, 20_000)).toBe('resolved');
      const result = await tx;
      expect(result.before).toBe('pending');
      expect(result.nested).toBe('resolved');
      expect(await targets(engine)).toEqual(result.after);
    }, 60_000);
  }
});
