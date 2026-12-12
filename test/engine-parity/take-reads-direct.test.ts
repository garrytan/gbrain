/**
 * BrainEngine parity — the takes reads and the grade cache that callers ran as raw SQL: the take grade cache
 * (readTakeGrade, insertTakeGrade, deleteTakeGrade), the takes generation adapter's before-states (readTakePreimages,
 * listTakePreimages), the lookups of a take by row number and a live page by slug (findTakeId, readLivePageIdBySlug) and
 * the count of takes an MCP caller resolved (countMcpResolvedTakes).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member answers the same on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm
 *    with GBRAIN_TEST_RUST_ARM=1): a cached verdict is kept once and read back by its whole key, a take's before-state is
 *    the stored row (by id or by row number, with the rows an incoming write would replace), and the MCP count follows the
 *    source and holder scope of the caller.
 *  - Regression: a grade cache that overwrote a stored verdict re-bills the judge; a before-state that misses a replaced
 *    take loses its database-only resolution on a fence rewrite; a count that ignores the scope shows a caller the
 *    resolutions of sources it may not read.
 *  - Why existing coverage misses it: take-wave-surface.test.ts writes grades and reads the listing only;
 *    engine-sql-takes-reads.test.ts pins the statements on PGLite and the Rust store's own tests pin the store, so no case
 *    compared the members across the arms.
 *  - Seam: none. Typed members only; take ids are sequence values and are compared as relations.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine, TakeBatchInput } from '../../src/core/engine.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const take = (page_id: number, row_num: number, claim: string, extra: Partial<TakeBatchInput> = {}): TakeBatchInput =>
  ({ page_id, row_num, claim, kind: 'take', holder: 'world', weight: 0.5, ...extra });

async function pageWithTakes(engine: BrainEngine, slug: string, rows: TakeBatchInput[], sourceId?: string) {
  const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '' }, sourceId ? { sourceId } : undefined);
  await engine.addTakesBatch(rows.map(r => ({ ...r, page_id: page.id })));
  const stored = (await engine.listTakes({ page_id: page.id })).sort((a, b) => a.row_num - b.row_num);
  return { page, ids: stored.map(t => Number(t.id)) };
}

parityTest('the grade cache keeps the first verdict at a key, reads it back by its whole key and drops it', {
  methods: ['putPage', 'addTakesBatch', 'listTakes', 'insertTakeGrade', 'readTakeGrade', 'deleteTakeGrade'],
}, async engine => {
  const { ids } = await pageWithTakes(engine, 'notes/grade-cache', [take(0, 1, 'cached claim')]);
  const key = { takeId: ids[0]!, promptVersion: 'v1', judgeModelId: 'judge-a', evidenceSignature: 'sig-1' };
  const before = await engine.readTakeGrade(key);
  await engine.insertTakeGrade({ ...key, verdict: 'correct', confidence: 0.8, applied: false });
  const first = await engine.readTakeGrade(key);
  // A row already at its key stays: the second verdict is dropped.
  await engine.insertTakeGrade({ ...key, verdict: 'incorrect', confidence: 0.1, applied: true });
  const kept = await engine.readTakeGrade(key);
  const otherKey = [
    await engine.readTakeGrade({ ...key, promptVersion: 'v2' }),
    await engine.readTakeGrade({ ...key, judgeModelId: 'judge-b' }),
    await engine.readTakeGrade({ ...key, evidenceSignature: 'sig-2' }),
    await engine.readTakeGrade({ ...key, takeId: key.takeId + 1000 }),
  ];
  await engine.deleteTakeGrade(key);
  await engine.deleteTakeGrade(key);
  const after = await engine.readTakeGrade(key);
  expect(before).toBeNull();
  expect(first).toEqual({ verdict: 'correct', confidence: 0.8, applied: false });
  expect(kept).toEqual(first);
  expect(otherKey).toEqual([null, null, null, null]);
  expect(after).toBeNull();
  return { before, first, kept, otherKey, after };
});

parityTest('a take is found by its page and row number, and a live page by its slug in a source', {
  methods: ['putPage', 'addTakesBatch', 'listTakes', 'softDeletePage', 'findTakeId', 'readLivePageIdBySlug'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  const { page, ids } = await pageWithTakes(engine, 'lookups/with-takes', [take(0, 1, 'one'), take(0, 3, 'three')]);
  const takeIds = [await engine.findTakeId(page.id, 1), await engine.findTakeId(page.id, 3)];
  const none = [await engine.findTakeId(page.id, 2), await engine.findTakeId(page.id + 100_000, 1)];
  const live = [
    await engine.readLivePageIdBySlug('lookups/with-takes', 'default'),
    await engine.readLivePageIdBySlug('lookups/with-takes', 'other'),
    await engine.readLivePageIdBySlug('lookups/missing', 'default'),
  ];
  await engine.softDeletePage('lookups/with-takes');
  const deleted = await engine.readLivePageIdBySlug('lookups/with-takes', 'default');
  expect(takeIds).toEqual(ids);
  expect(none).toEqual([null, null]);
  expect(live).toEqual([page.id, null, null]);
  expect(deleted).toBeNull();
  return { found: takeIds.map((id, i) => id === ids[i]), none, live: live.map(id => id === page.id ? 'page' : id), deleted };
});

parityTest('a live page and its take at a row number are found in one read of a slug and a source', {
  methods: ['putPage', 'addTakesBatch', 'listTakes', 'softDeletePage', 'findLiveTakeId'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  const { ids } = await pageWithTakes(engine, 'lookups/live-takes', [take(0, 1, 'one'), take(0, 3, 'three')]);
  await pageWithTakes(engine, 'lookups/live-takes', [take(0, 2, 'other source')], 'other');
  const found = [await engine.findLiveTakeId('default', 'lookups/live-takes', 1), await engine.findLiveTakeId('default', 'lookups/live-takes', 3)];
  const none = [
    await engine.findLiveTakeId('default', 'lookups/live-takes', 2),
    await engine.findLiveTakeId('other', 'lookups/live-takes', 1),
    await engine.findLiveTakeId('default', 'lookups/missing', 1),
  ];
  const otherSource = await engine.findLiveTakeId('other', 'lookups/live-takes', 2);
  await engine.softDeletePage('lookups/live-takes');
  const deleted = await engine.findLiveTakeId('default', 'lookups/live-takes', 1);
  expect(found).toEqual(ids);
  expect(none).toEqual([null, null, null]);
  expect(otherSource).not.toBeNull();
  expect(deleted).toBeNull();
  return { found: found.map((id, i) => id === ids[i]), none, otherSource: otherSource !== null, deleted };
});

parityTest('a take before-state is the stored row, by id or by row number, with the rows an incoming write replaces', {
  methods: ['putPage', 'addTakesBatch', 'listTakes', 'readTakePreimages', 'listTakePreimages'],
}, async engine => {
  const { page, ids } = await pageWithTakes(engine, 'notes/preimages', [
    take(0, 1, 'keep', { weight: 0.25 }), take(0, 2, 'drop', { holder: 'brain', kind: 'bet' }), take(0, 3, 'old', { weight: 0.75 }),
  ]);
  const shape = (rows: Array<{ preimage: Record<string, unknown>; gone: boolean }>) => rows.map(r => ({
    gone: r.gone, id: ids.indexOf(Number(r.preimage.id)), page_is_this: r.preimage.page_id === page.id,
    row_num: r.preimage.row_num, claim: r.preimage.claim, kind: r.preimage.kind, holder: r.preimage.holder,
    weight: r.preimage.weight, active: r.preimage.active, keys: Object.keys(r.preimage).sort(),
  }));
  const incoming = [{ row_num: 3, claim: 'new', kind: 'take', holder: 'world' }, { row_num: 1, claim: 'keep', kind: 'take', holder: 'world' }];
  const byId = shape(await engine.readTakePreimages({ pageId: page.id, by: 'id', gone: [ids[1]!], incoming }) as never);
  const byRow = shape(await engine.readTakePreimages({ pageId: page.id, by: 'row_num', gone: [2], incoming }) as never);
  const listed = shape(await engine.listTakePreimages(page.id, [ids[1]!], incoming) as never);
  const none = await engine.readTakePreimages({ pageId: page.id, by: 'id', gone: [], incoming: [] });
  const otherPage = shape(await engine.readTakePreimages({ pageId: page.id + 100_000, by: 'id', gone: ids, incoming }) as never);
  expect(byId.map(r => [r.row_num, r.gone])).toEqual([[2, true], [3, false]]);
  expect(byRow).toEqual(byId);
  expect(listed).toEqual(byId);
  expect(none).toEqual([]);
  expect(otherPage).toEqual([]);
  return { byId, byRow, listed, none, otherPage };
});

// Astra 6.3 P8-G5-3: an incoming row whose fields are accessors on a class (not own data properties) is still a row.
// `listTakePreimages` reads each field; `readTakePreimages` spread the row (`{ ...take }`), which drops accessors, so the
// Rust arm saw no incoming row and returned no before-state for a claim the write replaces.
class IncomingRow {
  constructor(private readonly r: { row_num: number; claim: string; kind: string; holder: string }) {}
  get row_num() { return this.r.row_num; }
  get claim() { return this.r.claim; }
  get kind() { return this.r.kind; }
  get holder() { return this.r.holder; }
}

parityTest('a take before-state is found for an incoming row whose fields are accessors', {
  methods: ['putPage', 'addTakesBatch', 'listTakes', 'readTakePreimages', 'listTakePreimages'],
}, async engine => {
  const { page } = await pageWithTakes(engine, 'notes/preimages-accessors', [take(0, 1, 'old claim'), take(0, 2, 'same claim')]);
  const incoming = [
    new IncomingRow({ row_num: 1, claim: 'new claim', kind: 'take', holder: 'world' }),
    new IncomingRow({ row_num: 2, claim: 'same claim', kind: 'take', holder: 'world' }),
  ];
  const shape = (rows: Array<{ preimage: Record<string, unknown>; gone: boolean }>) =>
    rows.map(r => ({ gone: r.gone, row_num: r.preimage.row_num, claim: r.preimage.claim }));
  const read = shape(await engine.readTakePreimages({ pageId: page.id, by: 'row_num', gone: [], incoming }) as never);
  const listed = shape(await engine.listTakePreimages(page.id, [], incoming) as never);
  // Row 1's claim changed, so its stored row is the before-state; row 2 is unchanged and is not one.
  expect(read).toEqual([{ gone: false, row_num: 1, claim: 'old claim' }]);
  expect(listed).toEqual(read);
  return { read, listed };
});

parityTest('the count of takes an MCP caller resolved follows the source and holder scope', {
  methods: ['putPage', 'addTakesBatch', 'listTakes', 'resolveTake', 'countMcpResolvedTakes'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  const a = await pageWithTakes(engine, 'notes/mcp-a', [take(0, 1, 'a1'), take(0, 2, 'a2', { holder: 'brain' }), take(0, 3, 'a3')]);
  const b = await pageWithTakes(engine, 'notes/mcp-b', [take(0, 1, 'b1')], 'other');
  await engine.resolveTake(a.page.id, 1, { quality: 'correct', resolvedBy: 'mcp:claude' });
  await engine.resolveTake(a.page.id, 2, { quality: 'correct', resolvedBy: 'mcp:cursor' });
  await engine.resolveTake(a.page.id, 3, { quality: 'correct', resolvedBy: 'owner' });
  await engine.resolveTake(b.page.id, 1, { quality: 'incorrect', resolvedBy: 'mcp:claude' });
  const count = (sourceIds: string[] | null, holders: string[] | null) =>
    engine.countMcpResolvedTakes({ sourceIds, holders, excludePrivate: false });
  const all = await count(null, null);
  const bySource = [await count(['default'], null), await count(['other'], null), await count(['default', 'other'], null), await count([], null)];
  const byHolder = [await count(null, ['world']), await count(null, ['brain']), await count(null, ['nobody']), await count(null, [])];
  const both = await count(['default'], ['brain']);
  expect(all).toBe(3);
  expect(bySource).toEqual([2, 1, 3, 0]);
  expect(byHolder).toEqual([2, 1, 0, 0]);
  expect(both).toBe(1);
  return { all, bySource, byHolder, both };
});

// The members must be served on the Rust arm: a typed refusal there is the regression, not a pass.
test('the Rust arm compares every take read case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/take-reads-direct.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 6, refused: 0, diverged: 0 });
});
