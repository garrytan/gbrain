/**
 * BrainEngine parity — the typed members of the retention purge's bookkeeping (engine-sql/retention-purge.ts and
 * engine-sql/origin-holds.ts), called directly.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: upsertDerivedOriginPark, recordOwedPurgeRows, listOwedPurgeRecords, pruneOwedPurgeRecords,
 *    pruneOriginParkRecords, prunePurgeParkRecords, recordPurgeFailureRecord, markPurgeParksInactive,
 *    listReleasedPurgeOrigins, listRederiveHeldConceptIds and listExpiredPageIds answer the same on every engine arm
 *    (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: an engine that answers one of these differently changes which tombstones a retention purge removes or
 *    keeps, and which parks, owed purges and failure records it keeps.
 *  - Seam: the engine members, called with the arm's engine. Rows are seeded through typed members only (putPage,
 *    softDeletePage, restorePage, markNeedsRederive and the members under test). Generated values (ids, times) are
 *    compared by label.
 *  - Not covered: the persistence/derived-origin-hold.ts, purge-parks.ts and purge-deleted.ts callers, which still run
 *    their own statements, and the identity-downgrade and retirement holds of listReleasedPurgeOrigins.
 */
import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const OTHER = 'other';
const PARK_OP = 'derived-origin-park';
const OWED_OP = 'owed-page-purge';
const FAIL_OP = 'purge-deleted-park';

const note = (title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: body, frontmatter });

/** Puts a page and answers its id. */
async function put(engine: BrainEngine, slug: string, frontmatter: Record<string, unknown> = {}, sourceId = SRC, type = 'note'): Promise<number> {
  await engine.putPage(slug, { ...note(slug, `Body of ${slug}.`, frontmatter), type } as never, { sourceId } as never);
  const page = await engine.getPage(slug, { sourceId } as never) as { id?: number | string } | null;
  if (!page?.id) throw new Error(`no page ${slug}`);
  return Number(page.id);
}

/** The record an op keeps under `fingerprint`, with its generated values replaced by a label. */
async function record(engine: BrainEngine, op: string, fingerprint: string, ids: Record<number, string> = {}): Promise<unknown> {
  const doc = await engine.readOpCheckpointDoc(op, fingerprint) as Record<string, unknown> | null;
  if (!doc) return null;
  const out: Record<string, unknown> = { ...doc };
  if (typeof out.page_id === 'number' && ids[out.page_id]) out.page_id = ids[out.page_id];
  for (const key of ['parked_at', 'deleted_us', 'held_deleted_us', 'failed_at']) if (typeof out[key] === 'string' && out[key]) out[key] = `<${key}>`;
  return out;
}

const park = (id: number, slug: string, held?: string) =>
  ({ source_id: SRC, slug, page_id: id, blocking_slug: 'r/dep', code: 'label_failed', reason: 'blocked', parked_at: '2026-01-01T00:00:00.000Z', ...(held ? { held_request_id: held } : {}) });

const owedRow = (row: { owed: unknown }) => {
  const owed = (typeof row.owed === 'string' ? JSON.parse(row.owed) : row.owed) as Record<string, unknown>;
  return { ...owed, page_id: Number(owed.page_id) };
};

const failKey = (sourceId: string, slug: string, deletedUs: string) => JSON.stringify([sourceId, slug, deletedUs]);

describe('engine parity: retention purge members, called directly', () => {
  parityTest('upsertDerivedOriginPark keeps a held request a new park does not name, recordOwedPurgeRows binds it, and the owed records list and prune by tombstone', {
    methods: ['putPage', 'softDeletePage', 'restorePage', 'getPage', 'readOpCheckpointDoc', 'upsertDerivedOriginPark', 'recordOwedPurgeRows', 'listOwedPurgeRecords', 'pruneOwedPurgeRecords'],
  }, async (engine, backend) => {
    const owed = await put(engine, 'w/owed');
    const back = await put(engine, 'w/back');
    const live = await put(engine, 'w/live');
    const ids: Record<number, string> = { [owed]: '<owed>', [back]: '<back>', [live]: '<live>' };
    for (const slug of ['w/owed', 'w/back']) await engine.softDeletePage(slug);
    await engine.upsertDerivedOriginPark(owed, park(owed, 'w/owed', 'req-owed') as never);
    await engine.upsertDerivedOriginPark(owed, park(owed, 'w/owed') as never);
    const keptHold = await record(engine, PARK_OP, String(owed), ids);
    const rows = {
      owed: await engine.recordOwedPurgeRows(owed, 'req-owed'),
      again: await engine.recordOwedPurgeRows(owed, 'req-owed'),
      back: await engine.recordOwedPurgeRows(back, 'req-back'),
      live: await engine.recordOwedPurgeRows(live, 'req-live'),
    };
    const bound = await record(engine, PARK_OP, String(owed), ids);
    const before = (await engine.listOwedPurgeRecords(OWED_OP)).map(owedRow).map(row => ({ ...row, page_id: ids[row.page_id], deleted_us: '<deleted_us>' }));
    await engine.restorePage('w/back');
    const listed = (await engine.listOwedPurgeRecords(OWED_OP)).map(owedRow).map(row => ids[row.page_id]);
    await engine.pruneOwedPurgeRecords(OWED_OP);
    const after = { owed: await record(engine, OWED_OP, String(owed), ids), back: await record(engine, OWED_OP, String(back), ids), live: await record(engine, OWED_OP, String(live), ids) };
    expect((keptHold as Record<string, unknown>).held_request_id).toBe('req-owed');
    expect(rows).toEqual({ owed: { owed: 1, held: 1 }, again: { owed: 0, held: 1 }, back: { owed: 1, held: 0 }, live: { owed: 0, held: 0 } });
    expect(listed).toEqual(['<owed>']);
    expect(after.back).toBeNull();
    return { keptHold, rows, bound, before, listed, after };
  });

  parityTest('pruneOriginParkRecords keeps the parks of tombstones and removes those of live and restored pages', {
    methods: ['putPage', 'softDeletePage', 'restorePage', 'getPage', 'readOpCheckpointDoc', 'upsertDerivedOriginPark', 'pruneOriginParkRecords'],
  }, async (engine, backend) => {
    const gone = await put(engine, 'k/gone');
    const live = await put(engine, 'k/live');
    const back = await put(engine, 'k/back');
    await engine.softDeletePage('k/gone');
    await engine.softDeletePage('k/back');
    for (const [id, slug] of [[gone, 'k/gone'], [live, 'k/live'], [back, 'k/back']] as const) await engine.upsertDerivedOriginPark(id, park(id, slug) as never);
    await engine.restorePage('k/back');
    await engine.pruneOriginParkRecords(PARK_OP);
    const ids = { [gone]: '<gone>', [live]: '<live>', [back]: '<back>' };
    const after = { gone: await record(engine, PARK_OP, String(gone), ids), live: await record(engine, PARK_OP, String(live), ids), back: await record(engine, PARK_OP, String(back), ids) };
    expect(after.gone).not.toBeNull();
    expect(after.live).toBeNull();
    expect(after.back).toBeNull();
    return after;
  });

  parityTest('recordPurgeFailureRecord counts a repeat once more, markPurgeParksInactive marks one source once, and prunePurgeParkRecords drops the records of gone tombstones', {
    methods: ['putPage', 'softDeletePage', 'getPage', 'readOpCheckpointDoc', 'recordOwedPurgeRows', 'recordPurgeFailureRecord', 'markPurgeParksInactive', 'prunePurgeParkRecords'],
  }, async (engine, backend) => {
    await createSource(engine, backend, OTHER);
    const live = await put(engine, 'f/live');
    await put(engine, 'f/back');
    await put(engine, 'f/other', {}, OTHER);
    await engine.softDeletePage('f/live');
    await engine.softDeletePage('f/back');
    await engine.softDeletePage('f/other', { sourceId: OTHER } as never);
    // The tombstone's microseconds, read off the owed-purge record the engine writes for it.
    await engine.recordOwedPurgeRows(live, 'probe');
    const liveUs = ((await engine.readOpCheckpointDoc(OWED_OP, String(live))) as { deleted_us: string }).deleted_us;
    const keys = { live: failKey(SRC, 'f/live', liveUs), stale: failKey(SRC, 'f/live', '1'), back: failKey(SRC, 'f/back', '2'), other: failKey(OTHER, 'f/other', '3') };
    const fail = (key: string, sourceId: string, slug: string, deletedUs: string, code: string | null, reason: string) => engine.recordPurgeFailureRecord({
      op: FAIL_OP, key, first: JSON.stringify([{ source_id: sourceId, slug, deleted_us: deletedUs, failures: 1, code, reason, failed_at: '2026-01-01T00:00:00.000Z', version: 'parity' }]),
      code, reason, failedAt: '2026-01-02T00:00:00.000Z', version: 'parity',
    });
    await fail(keys.live, SRC, 'f/live', liveUs, 'write_failed', 'first');
    const first = await record(engine, FAIL_OP, keys.live);
    await fail(keys.live, SRC, 'f/live', liveUs, null, 'second');
    const second = await record(engine, FAIL_OP, keys.live);
    await fail(keys.stale, SRC, 'f/live', '1', 'write_failed', 'stale');
    await fail(keys.back, SRC, 'f/back', '2', 'write_failed', 'back');
    await fail(keys.other, OTHER, 'f/other', '3', null, 'other');
    await engine.markPurgeParksInactive(FAIL_OP, SRC);
    await engine.markPurgeParksInactive(FAIL_OP, SRC);
    const marked = Object.fromEntries(await Promise.all(Object.entries(keys).map(async ([name, key]) => [name, (await record(engine, FAIL_OP, key) as Record<string, unknown> | null)?.inactive_seen ?? null])));
    await engine.prunePurgeParkRecords(FAIL_OP);
    const after = Object.fromEntries(await Promise.all(Object.entries(keys).map(async ([name, key]) => [name, await record(engine, FAIL_OP, key)])));
    expect((second as Record<string, unknown>).failures).toBe(2);
    expect(marked).toEqual({ live: true, stale: true, back: true, other: null });
    expect(after.stale).toBeNull();
    expect(after.live).not.toBeNull();
    return { first, second, marked, after };
  });

  parityTest('listRederiveHeldConceptIds lists the concept tombstones whose re-derive mark is at their delete, and no unmarked one', {
    methods: ['putPage', 'softDeletePage', 'getPage', 'listRederiveHeldConceptIds'],
  }, async (engine, backend) => {
    const ids: Record<string, number> = {};
    ids['e/concept'] = await put(engine, 'e/concept', { synthesized_by: 'synthesize_concepts' }, SRC, 'concept');
    ids['e/unmarked'] = await put(engine, 'e/unmarked', {}, SRC, 'concept');
    ids['e/note'] = await put(engine, 'e/note');
    await engine.softDeletePage('e/concept');
    const native = backend === 'rust' ? (engine as RustEngine).openStore('listRederiveHeldConceptIds').brain : engine;
    if (backend === 'rust') await native.markNeedsRederive({ table: 'pages', ids: [String(ids['e/concept'])], sourceId: SRC, requestId: null, reason: 'input_purged', hiddenNow: [String(ids['e/concept'])] });
    else await native.markNeedsRederive('pages', [String(ids['e/concept'])], SRC, null, 'input_purged', [String(ids['e/concept'])]);
    await engine.softDeletePage('e/unmarked');
    await engine.softDeletePage('e/note');
    const slugOf = new Map(Object.entries(ids).map(([slug, id]) => [id, slug]));
    const held = (await engine.listRederiveHeldConceptIds()).map(id => slugOf.get(id));
    expect(held).toEqual(['e/concept']);
    return held;
  });

  parityTest('the expiry reads list every expired tombstone id and the released parked origins under the other holds, and a brain with no re-derive mark holds no concept', {
    methods: ['putPage', 'softDeletePage', 'getPage', 'upsertDerivedOriginPark', 'listRederiveHeldConceptIds', 'listExpiredPageIds', 'listReleasedPurgeOrigins'],
  }, async (engine) => {
    const ids: Record<string, number> = {};
    for (const slug of ['e/first', 'e/parked', 'e/plain', 'e/live']) ids[slug] = await put(engine, slug);
    ids['e/concept'] = await put(engine, 'e/concept', { synthesized_by: 'synthesize_concepts' }, SRC, 'concept');
    for (const slug of ['e/first', 'e/parked', 'e/plain', 'e/concept']) await engine.softDeletePage(slug);
    await engine.upsertDerivedOriginPark(ids['e/parked']!, park(ids['e/parked']!, 'e/parked') as never);
    const slugOf = new Map(Object.entries(ids).map(([slug, id]) => [id, slug]));
    const held = await engine.listRederiveHeldConceptIds();
    const expiredIds = (await engine.listExpiredPageIds('0')).map(id => slugOf.get(id)).sort();
    const young = await engine.listExpiredPageIds('1000');
    const released = (await engine.listReleasedPurgeOrigins([ids['e/parked']!, ids['e/plain']!, ids['e/first']!, ids['e/live']!], [ids['e/plain']!], '0'))
      .map(row => ({ slug: row.slug, source_id: row.source_id, deleted_at: row.deleted_at instanceof Date ? '<Date>' : typeof row.deleted_at }))
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    const releasedYoung = await engine.listReleasedPurgeOrigins([ids['e/parked']!], [], '1000');
    expect(held).toEqual([]);
    expect(expiredIds).toEqual(['e/concept', 'e/first', 'e/parked', 'e/plain']);
    expect(released.map(row => row.slug)).toEqual(['e/first', 'e/parked']);
    return { held, expiredIds, young, released, releasedYoung };
  });
});
