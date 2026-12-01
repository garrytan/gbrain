/**
 * Inside a transaction, shadow follow runs no pre-read. A savepoint pre-read could roll back a statement sent beside it while it was open: a store
 * handle (writerAdminStore, worktreeClaimStore, publicationJournalStore) sends its statements on the transaction's connection without passing the
 * wrapper's hold point, so a failed pre-read rolled back a store write after the caller saw it succeed. An in-transaction followed write is
 * relation-level (`pre_read_busy`) instead, published once the transaction commits and never after a rollback. Outside a transaction no read runs
 * before the call either (test/shadow-follow-no-delay.test.ts): a delete names its selector with `deletes`, and the follower decides.
 *
 * Authoring gate (docs/TESTING.md): (1) protects "with shadow on, a store write the caller saw succeed is saved, as with shadow off" and "an
 * in-transaction followed write is rechecked table by table after commit, and not at all after a rollback". (2) Fails when an in-transaction followed
 * write opens a pre-read savepoint (the store-handle tests save "before", and the items are row items), or when the relation-level items are
 * published after a rollback. (3) test/helpers/follow-producer.ts covers the pre-read's own failures and holds, not a store handle or the items an
 * in-transaction write publishes. (4) No production seam: the test fails the pre-read by patching the primary's executeRaw, as
 * test/helpers/follow-producer.ts does. PGLite only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { Invalidation } from '../src/shadow/invalidations.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';

const ALICE = 'people/alice-example';
const KEY = 'follow-in-transaction.k';
let primary: PGLiteEngine;
beforeAll(async () => { primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema(); });
afterAll(async () => { await primary.disconnect(); });
const reseed = async (): Promise<void> => { await resetPgliteState(primary); await fillSeedFixture(primary); await primary.setConfig(KEY, 'before'); };
beforeEach(reseed);

type SwapStore = { swapConfigValue(key: string, value: string, expected: string): Promise<void> };
const sorted = (items: Invalidation[]): string[] => items.map((i) => JSON.stringify(i)).sort();
const BUSY = (relation: string): Invalidation => ({ kind: 'relation', relation, reason: 'pre_read_busy' });

/** Shadow on with the follow producer only (write sampling off); the items it publishes land in `items`. */
function followed(): { engine: BrainEngine; items: Invalidation[] } {
  const items: Invalidation[] = [];
  const engine = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink: { publish: (batch) => { items.push(...batch.items); } } } }) as unknown as BrainEngine;
  return { engine, items };
}

/** The first follow pre-read waits until `fail()` and then fails, so a savepoint around it rolls back. Shadow off runs no pre-read. */
function failFirstPreRead() {
  let reached!: () => void; let fail!: () => void; let hooked = false;
  const at = new Promise<void>((r) => { reached = r; }); const go = new Promise<void>((r) => { fail = r; });
  const real = primary.executeRaw;
  (primary as unknown as { executeRaw: unknown }).executeRaw = async function held(this: unknown, sql: string, ...rest: unknown[]) {
    if (!hooked && typeof sql === 'string' && sql.includes('/* shadow-follow ')) { hooked = true; reached(); await go; throw new Error('pre-read failed'); }
    return (real as Function).call(this, sql, ...rest);
  };
  return { at, fail, reached: () => hooked, restore: () => { (primary as unknown as { executeRaw: unknown }).executeRaw = real; } };
}

/**
 * In one transaction: a store handle (taken in a nested transaction, or before the write), a followed write, then a store write the caller sees
 * succeed while the write's pre-read (if any) is open, then the pre-read fails. Returns the saved store value.
 */
async function storeWriteBesideFailedPreRead(engine: BrainEngine, nested: boolean) {
  const h = failFirstPreRead();
  let acked = false;
  try {
    await engine.transaction(async (tx) => {
      let store: SwapStore | undefined;
      const inner = nested ? tx.transaction(async () => { store = await tx.writerAdminStore() as unknown as SwapStore; }) : Promise.resolve();
      if (!nested) store = await tx.writerAdminStore() as unknown as SwapStore;
      const pruned = tx.pruneFrontmatterTags(ALICE, ['fit-keep']); // followed: a pre-read here would open a savepoint
      await Promise.race([h.at, new Promise((r) => setTimeout(r, 1_000))]);
      await inner;
      await store!.swapConfigValue(KEY, 'after', 'before');
      acked = true;
      h.fail();
      await pruned;
    });
  } finally { h.fail(); h.restore(); }
  return { saved: await primary.getConfig(KEY), acked, preRead: h.reached() };
}

describe('shadow follow inside a transaction: no pre-read', () => {
  for (const nested of [true, false]) {
    test(`a store write the caller saw succeed is saved as with shadow off (store handle taken ${nested ? 'in a nested transaction' : 'before the write'})`, async () => {
      const off = await storeWriteBesideFailedPreRead(primary, nested);
      await reseed();
      const rig = followed();
      const on = await storeWriteBesideFailedPreRead(rig.engine, nested);
      expect(off).toEqual({ saved: 'after', acked: true, preRead: false });
      expect(on).toEqual({ saved: 'after', acked: true, preRead: false });
      expect(sorted(rig.items)).toEqual(sorted([{ kind: 'invalid', reason: 'unmapped_write:writerAdminStore' }, BUSY('tags'), BUSY('pages')]));
    }, 30_000);
  }

  test('an in-transaction followed write publishes relation-level pre_read_busy after commit, and nothing after a rollback', async () => {
    const committed = followed();
    await committed.engine.transaction(async (tx) => { await tx.deletePage(ALICE); });
    expect(await primary.getPage(ALICE)).toBeNull();
    const deleted = committed.items;
    expect(deleted.length).toBeGreaterThan(0);
    expect(deleted.every((i) => i.kind === 'relation' && i.reason === 'pre_read_busy')).toBe(true);
    expect(deleted).toContainEqual(BUSY('pages'));

    await reseed();
    const rolledBack = followed();
    const undo = new Error('undo');
    await expect(rolledBack.engine.transaction(async (tx) => { await tx.deletePage(ALICE); throw undo; })).rejects.toBe(undo);
    expect(await primary.getPage(ALICE)).not.toBeNull();
    expect(rolledBack.items).toEqual([]);
  }, 30_000);

  test('outside a transaction, with write sampling off, a followed delete is sent at once, saves what shadow off saves and names its selector as a delete', async () => {
    const scenario = async (engine: BrainEngine) => {
      await engine.deletePage(ALICE);
      return { page: await primary.getPage(ALICE) };
    };
    const off = await scenario(primary);
    await reseed();
    const rig = followed();
    expect(await scenario(rig.engine)).toEqual(off);
    expect(rig.items).toContainEqual({ kind: 'rows', relation: 'pages', selector: { source_id: 'default', slug: ALICE }, before_keys: null, deletes: true });
    expect(rig.items.filter((i) => i.kind === 'rows' && i.relation === 'pages' && !i.deletes)).toEqual([]);
    expect(rig.items.some((i) => i.kind === 'relation' && i.reason === 'pre_read_busy')).toBe(false);
  }, 30_000);
});
