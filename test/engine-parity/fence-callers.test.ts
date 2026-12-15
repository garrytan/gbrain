/**
 * Contract: the fence callers in `src/core/generations/fence.ts` read through typed members on every engine, except
 * `listFenceHolds`, which PGLite and Postgres send as master's statement (the cases call `listFenceHoldRows` directly). The
 * origin-gone recheck of a deleted page's write (`readFenceOriginGone`) and the held-fence lists doctor, `get_page` and
 * `gbrain sync status` show (`listFenceHoldRows`, `listOrphanedFenceHoldRows`, `readFenceHoldFiles`) answer the same on
 * PGLite, Postgres and Rust. Each case drives the exported caller, not the member, and runs behind `track`: a typed
 * refusal from any call fails the case, so the Rust arm cannot pass by refusing.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, setPageOrigin, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import {
  publishFenceGeneration, fenceHoldEntries, listFenceHolds, listOrphanedFenceHolds, fenceOwnerKey, fenceRowKey, factRowIdentity,
  FACT_FENCE_KIND, type FenceGenerationRequest, type FenceRead,
} from '../../src/core/generations/fence.ts';

const { parityTest, selected } = parityArms(testBackends());

const MEMBERS = ['readFenceOriginGone', 'listFenceHoldRows', 'listOrphanedFenceHoldRows', 'readFenceHoldFiles'] as const;
const MEMBER_SET: ReadonlySet<string> = new Set(MEMBERS);
const reached = new Set<string>();

const REFUSAL_MARK = 'typed refusal is a parity failure';
const refusal = (member: string, error: unknown): unknown =>
  (error as { code?: unknown } | null)?.code === 'engine_capability_missing' ? new Error(`${member}: ${REFUSAL_MARK} (${(error as Error).message})`) : error;

/** The engine (or a transaction handle of it) with every call watched; a refusal from any call fails the case. */
function track<T extends object>(target: T, backend: ParityBackend): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if (prop === 'transaction' && typeof args[0] === 'function') {
          const fn = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => fn(track(tx, backend)), ...args.slice(1)];
        }
        let result: unknown;
        try { result = (value as (...a: unknown[]) => unknown).apply(obj, args); } catch (error) { throw refusal(prop, error); }
        if (!(result instanceof Promise)) return result;
        return result.then((done) => { if (MEMBER_SET.has(prop)) reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => { throw refusal(prop, error); });
      };
    },
  });
}
const tracked = <T>(run: (e: BrainEngine, b: ParityBackend) => Promise<T>) => (engine: BrainEngine, backend: ParityBackend): Promise<T> => run(track(engine, backend), backend);

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const SRC = 'default';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: title, timeline: '' });
const factItem = (rowNum: number, fact: string, preimage?: Record<string, unknown>) => {
  const identityHash = factRowIdentity({ row_num: rowNum, fact, visibility: 'world' });
  return { key: fenceRowKey(rowNum, identityHash), identityHash, ...(preimage ? { preimage } : {}) };
};
const UNREAD: FenceRead = { state: 'unread' };
const ABSENT: FenceRead = { state: 'absent' };

/** One fence write through the exported caller, in a transaction, as every fence writer runs it. */
const write = (e: BrainEngine, request: Partial<FenceGenerationRequest> & Pick<FenceGenerationRequest, 'slug' | 'items' | 'retire' | 'read'>) =>
  e.transaction(tx => publishFenceGeneration(tx, { kind: FACT_FENCE_KIND, sourceId: SRC, writer: 'parity', ...request } as FenceGenerationRequest));

let seeded = 0;
/**
 * Records a live fence generation with one published row (the seed for the origin-gone proof). The SQL engines run the
 * typed publish; the Rust ledger writer is not a typed member, so the Rust arm records the same row through the native
 * ledger activation, as `publish()` in part7b-72-a.test.ts does. Every read the cases make goes through the callers.
 */
async function seedLive(e: BrainEngine, b: ParityBackend, slug: string): Promise<void> {
  const item = factItem(1, 'kept');
  if (b === 'rust') {
    const key = { sourceId: SRC, kind: FACT_FENCE_KIND, ownerKey: fenceOwnerKey(slug) };
    await (e as unknown as RustEngine).openStore('listFenceHoldRows').brain.activateGenerationRows(key, null,
      { generation: 1, operationId: `fence-callers-${++seeded}`, completeness: JSON.stringify({ complete: true, writer: 'parity', proof: null }), setHash: `fence-callers-set-${seeded}` },
      [{ item_key: item.key, identity_hash: item.identityHash, action: 'published' }]);
    return;
  }
  const out = await e.transaction(tx => publishFenceGeneration(tx, { kind: FACT_FENCE_KIND, sourceId: SRC, slug, writer: 'parity', items: [item], retire: [],
    read: { state: 'parsed', blocks: { body: 'seed', timeline: null } } }));
  expect(out.state).toBe('published');
}

parityTest('a fence write that claims its page is gone rechecks the page under the caller key before it retires rows', {
  methods: ['readFenceOriginGone', 'softDeletePage', 'putPage', 'listFenceHoldRows'],
}, tracked(async (e, b) => {
  const retire = [factItem(2, 'old', { row_num: 2, fact: 'old' })];
  await e.putPage('g/live', note('Live'));
  await e.putPage('g/deleted', note('Deleted'));
  await e.softDeletePage('g/deleted');
  await e.putPage('g/deleted-unproven', note('Deleted unproven'));
  await e.softDeletePage('g/deleted-unproven');
  await seedLive(e, b, 'g/deleted');
  await seedLive(e, b, 'g/live');
  const out = {
    // The page is live, so the claim is false: the write holds instead of retiring.
    live: await write(e, { slug: 'g/live', read: UNREAD, originGone: true, items: [], retire }),
    // Gone, but nothing proves the rows came from a fence (no live generation, no parsed body): held.
    unproven: await write(e, { slug: 'g/deleted-unproven', read: ABSENT, originGone: true, items: [], retire }),
    // Gone and a live generation recorded the rows: the recheck proves it and the rows retire.
    deleted: (await write(e, { slug: 'g/deleted', read: UNREAD, originGone: true, items: [], retire })).state,
  };
  const holds = (await listFenceHolds(e, [SRC])).map(h => `${h.slug}:${h.reason}:${h.read}:${h.rows}`).sort();
  expect(out.live).toMatchObject({ state: 'held', reason: 'no_proof' });
  expect(out.unproven).toMatchObject({ state: 'held', reason: 'no_proof' });
  expect(out.deleted).toBe('published');
  expect(holds).toEqual(['g/deleted-unproven:no_proof:absent:1', 'g/live:no_proof:unread:1']);
  // PGLite and Postgres answer listFenceHolds with master's statement; the member is the Rust engine's read, asserted on every engine.
  const heldKeys = [...new Set((await e.listFenceHoldRows([SRC], [FACT_FENCE_KIND])).map(r => r.owner_key))].sort();
  expect(heldKeys).toEqual(['g/deleted-unproven', 'g/live'].map(fenceOwnerKey));
  return { heldKeys, live: (out.live as { reason?: string }).reason, unproven: (out.unproven as { reason?: string }).reason, deleted: out.deleted, holds };
}));

parityTest('held fence entries name each held page with its file flag, and leave out a purged page only when asked', {
  methods: ['listFenceHoldRows', 'listOrphanedFenceHoldRows', 'readFenceHoldFiles', 'putPage'],
}, tracked(async (e, b) => {
  await e.putPage('h/filed', note('Filed'));
  await setPageOrigin(e, b, 'h/filed', { sourceId: SRC, sourcePath: 'h/filed.md' });
  await e.putPage('h/db-only', note('Db only'));
  // A fence that left the page holds the rows it would retire (`fence_absent`, read `absent`), so the fix asks the owner;
  // 'h/purged' has no page row at all, so its hold is orphaned.
  for (const slug of ['h/filed', 'h/db-only', 'h/purged']) {
    expect(await write(e, { slug, read: ABSENT, items: [], retire: [factItem(1, `row of ${slug}`)] })).toMatchObject({ state: 'held', reason: 'fence_absent' });
  }
  const entry = (h: Awaited<ReturnType<typeof fenceHoldEntries>>[number]) =>
    ({ slug: h.slug, kind: h.kind, reason: h.reason, read: h.read, rows: h.rows, writer: h.writer, fix: JSON.stringify(h.fix) });
  const all = (await fenceHoldEntries(e, [SRC])).map(entry).sort((x, y) => x.slug.localeCompare(y.slug));
  const out = {
    all,
    live: (await fenceHoldEntries(e, [SRC], { excludeOrphaned: true })).map(h => h.slug).sort(),
    orphaned: (await listOrphanedFenceHolds(e, [SRC])).map(h => `${h.slug}:${h.reason}`),
    oneSlug: (await listFenceHolds(e, [SRC], 'h/filed')).map(h => h.slug),
    limited: (await fenceHoldEntries(e, [SRC], { limit: 1 })).length,
    otherSource: await fenceHoldEntries(e, ['nowhere']),
  };
  expect(all.map(h => h.slug)).toEqual(['h/db-only', 'h/filed', 'h/purged']);
  expect(out.live).toEqual(['h/db-only', 'h/filed']);
  expect(out.orphaned).toEqual(['h/purged:fence_absent']);
  expect(out.oneSlug).toEqual(['h/filed']);
  expect(out.limited).toBe(1);
  expect(out.otherSource).toEqual([]);
  // PGLite and Postgres answer listFenceHolds with master's statement; the member is the Rust engine's read, asserted on every engine.
  const heldKeys = (await e.listFenceHoldRows([SRC], [FACT_FENCE_KIND])).map(r => r.owner_key).sort();
  const oneKey = (await e.listFenceHoldRows([SRC], [FACT_FENCE_KIND], fenceOwnerKey('h/filed'))).map(r => r.owner_key);
  expect({ heldKeys, oneKey }).toEqual({ heldKeys: ['h/db-only', 'h/filed', 'h/purged'].map(fenceOwnerKey), oneKey: [fenceOwnerKey('h/filed')] });
  // The database-only page gets the no-file form of the fix; the filed page does not.
  expect(all.find(h => h.slug === 'h/db-only')!.fix).toContain('This page has no file');
  expect(all.find(h => h.slug === 'h/filed')!.fix).not.toContain('This page has no file');
  return out;
}));
