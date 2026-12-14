/**
 * C1 carry D-3 (EMBER-c1-092): the two projection-queue selections of the resident housekeeping pass become typed
 * members, so a Rust brain runs them: the segmented route's list (page-body/projection.ts
 * rebuildPendingSegmentedProjections, `listPendingSegmentedProjections`) and the inline route's bounded window
 * (page-state/projections.ts selectWindowJobs, `selectProjectionWindowJobs`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the list returns the queued rows of live segmented pages of active sources, oldest first, at most
 *    max(1, limit), filtered by notAfter, reasons and exclude; the window returns the recency lane and the key window
 *    (each row with the queue's high water), and one row of nulls for an empty queue. PGLite and Postgres send the
 *    same statements, byte for byte, as the executeRaw calls they replace.
 *  - Regression: on a Rust brain both selections sent raw SQL and refused, so every housekeeping pass after a put
 *    logged a storage_error (projection.ts:235, projections.ts:614 before this change).
 *  - Why existing coverage misses it: the projection queue tests run on the SQL engines only.
 *  - Scope: the callers are driven on an empty queue (a fresh brain's first pass). Building a queued page on a Rust
 *    brain still sends raw SQL (the window's page probe and the rebuild transaction); that is outside D-3.
 *  - Seam: the statement pin wraps the instance's executeRaw; both the old callers and the new members send through it.
 */
import { expect, test } from 'bun:test';
import { rebuildPendingSegmentedProjections } from '../../src/core/page-body/projection.ts';
import { rebuildPendingPageProjections } from '../../src/core/page-state/projections.ts';
import type { ProjectionScanCursor } from '../../src/core/page-state/projection-window.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';

const { arms, resetArm, parityTest } = parityArms(testBackends());
const backends = [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])];
const armOf = async (backend: string) => {
  const arm = arms().find(a => a.backend === backend)!;
  await resetArm(arm);
  return arm.engine;
};

const START = '00000000-0000-4000-8000-000000000000';
const cursor = (highWater: string | null = null): ProjectionScanCursor =>
  ({ after: { source_incarnation: START, slug: '' }, highWater, ineligible: new Set() });
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} notes.`, timeline: '', frontmatter: {} });
type WindowRow = { lane: string | null; ord: unknown; source_incarnation: string | null; slug: string | null; revision: string | null; high_water: string | null };
/** The engine-independent shape of a window row: ord as a number (Postgres row_number is bigint text), high water by type. */
const windowShape = (rows: WindowRow[]) => rows.map(r => ({
  lane: r.lane, ord: r.ord === null ? null : Number(r.ord), slug: r.slug,
  keyed: r.source_incarnation !== null && r.revision !== null, highWater: typeof r.high_water,
}));

parityTest('the segmented list takes live segmented rows of active sources, filtered and oldest first', {
  methods: ['listPendingSegmentedProjections', 'putPage'],
}, async (engine, backend) => {
  expect(await engine.listPendingSegmentedProjections({ limit: 10 })).toEqual([]);
  await createSource(engine, backend, 'other');
  await publishSegmentedPage(engine, 'notes/seg-a', [segmentText('First segment.\n')], { chunkTexts: true });
  await publishSegmentedPage(engine, 'notes/seg-b', [segmentText('Second segment.\n')], { chunkTexts: true });
  await publishSegmentedPage(engine, 'notes/seg-c', [segmentText('Other source segment.\n')], { sourceId: 'other', chunkTexts: true });
  await engine.putPage('notes/inline', note('Inline'));
  const all = await engine.listPendingSegmentedProjections({ limit: 10 });
  expect(all.every(r => /^[0-9a-f-]{36}$/.test(r.source_incarnation) && /^[0-9a-f-]{36}$/.test(r.revision))).toBe(true);
  const keys = (rows: typeof all) => rows.map(r => `${r.source_id}:${r.slug}`).sort();
  const a = all.find(r => r.slug === 'notes/seg-a')!;
  const excluded = await engine.listPendingSegmentedProjections({ limit: 10, exclude: [`${a.source_incarnation}/${a.slug}`] });
  const result = {
    all: all.map(r => `${r.source_id}:${r.slug}`),
    one: (await engine.listPendingSegmentedProjections({ limit: 0 })).map(r => r.slug),
    excluded: keys(excluded),
    noReason: keys(await engine.listPendingSegmentedProjections({ limit: 10, reasons: ['no_such_reason'] })),
    past: keys(await engine.listPendingSegmentedProjections({ limit: 10, notAfter: '2000-01-01T00:00:00Z' })),
    future: keys(await engine.listPendingSegmentedProjections({ limit: 10, notAfter: '2999-01-01T00:00:00Z', retryCooldown: false })),
  };
  const segmented = ['default:notes/seg-a', 'default:notes/seg-b', 'other:notes/seg-c'];
  expect(result).toEqual({ all: segmented, one: ['notes/seg-a'], excluded: segmented.slice(1), noReason: [], past: [], future: segmented });
  return result;
});

parityTest('the window returns one row of nulls for an empty queue, then the recency lane and the key window', {
  methods: ['selectProjectionWindowJobs', 'putPage'],
}, async engine => {
  const empty = await engine.selectProjectionWindowJobs(cursor(), true) as WindowRow[];
  expect(empty).toEqual([{ lane: null, ord: null, source_incarnation: null, slug: null, revision: null, high_water: null }]);
  await engine.putPage('notes/window-a', note('Window A'));
  await engine.putPage('notes/window-b', note('Window B'));
  const rows = await engine.selectProjectionWindowJobs(cursor(), true) as WindowRow[];
  const stale = await engine.selectProjectionWindowJobs(cursor('2000-01-01T00:00:00Z'), false) as WindowRow[];
  const shape = windowShape(rows);
  expect(shape.filter(r => r.lane === 'recent').map(r => r.slug).sort()).toEqual(['notes/window-a', 'notes/window-b']);
  expect(shape.filter(r => r.lane === 'window').map(r => r.ord)).toEqual([1, 2]);
  expect(new Set(rows.map(r => r.high_water)).size).toBe(1);
  return {
    empty: windowShape(empty),
    recent: shape.filter(r => r.lane === 'recent').map(r => ({ ...r, slug: null })),
    window: shape.filter(r => r.lane === 'window').map(r => ({ ...r, slug: null })),
    staleMark: windowShape(stale).map(r => r.lane),
  };
});

for (const backend of backends) {
  test(`${backend}: a fresh brain's housekeeping pass selects from both routes and refuses nothing`, async () => {
    const engine = await armOf(backend);
    expect(await rebuildPendingSegmentedProjections(engine, 100, { deadlineMs: 250 })).toEqual({ rebuilt: 0, failed: 0, listed: [] });
    const window = cursor();
    expect(await rebuildPendingPageProjections(engine, 100, { deadlineMs: 250, retryCooldown: true, window }))
      .toEqual({ rebuilt: 0, superseded: 0 });
    expect(window.highWater).toBeNull();
    expect(await rebuildPendingSegmentedProjections(engine, 2, { notAfter: '2999-01-01T00:00:00Z', reasons: ['canonical_change'],
      exclude: [`${START}/notes/x`], retryCooldown: false })).toEqual({ rebuilt: 0, failed: 0, listed: [] });
  }, 60_000);

  if (backend === 'rust') continue;
  test(`${backend}: both selections send the original statements byte for byte`, async () => {
    const engine = await armOf(backend);
    const seen: Array<{ sql: string; params: unknown }> = [];
    const original = engine.executeRaw;
    (engine as { executeRaw: unknown }).executeRaw = function (sql: string, params?: unknown[]) {
      seen.push({ sql, params });
      return original.call(engine, sql, params);
    };
    try {
      await rebuildPendingSegmentedProjections(engine, 0);
      await rebuildPendingSegmentedProjections(engine, 5, { notAfter: '2999-01-01T00:00:00Z', reasons: ['canonical_change'],
        exclude: [`${START}/notes/x`], retryCooldown: false });
      await rebuildPendingPageProjections(engine, 5, { retryCooldown: true, window: cursor() });
      await rebuildPendingPageProjections(engine, 5, { window: cursor('2000-01-01 00:00:00+00') });
    } finally { delete (engine as { executeRaw?: unknown }).executeRaw; }
    expect(seen).toEqual([
      { sql: SEGMENTED_SQL(RETRY_READY), params: [1] },
      { sql: SEGMENTED_SQL(`NOT ${CLAIMED} AND j.updated_at<=$2::text::timestamptz AND j.reason=ANY($3::text[]) AND NOT (j.source_incarnation::text || '/' || j.slug)=ANY($4::text[])`),
        params: [5, '2999-01-01T00:00:00Z', ['canonical_change'], [`${START}/notes/x`]] },
      { sql: WINDOW_SQL(RETRY_READY), params: [START, '', null] },
      { sql: WINDOW_SQL('TRUE'), params: [START, '', '2000-01-01 00:00:00+00'] },
    ]);
  }, 60_000);
}

// The exact statements the callers sent before D-3 (c4b823a2d5 page-body/projection.ts:235, page-state/projections.ts:614).
const CLAIMED = "(split_part(j.reason,':',1)='segmented_projecting' AND j.updated_at>=now()-interval '60 seconds')";
const RETRY_READY = `(j.reason IS DISTINCT FROM 'rebuild_failed' OR j.updated_at<now()-interval '30 seconds') AND NOT ${CLAIMED}`
  + " AND NOT (split_part(j.reason,':',1)='chunk_replacement_continuing' AND j.updated_at>=now()-interval '60 seconds')";
const SEGMENTED_SQL = (where: string) => `SELECT s.id AS source_id,
      j.source_incarnation::text AS source_incarnation, j.slug, j.revision::text AS revision
    FROM page_projection_jobs j JOIN sources s ON s.incarnation=j.source_incarnation AND NOT s.archived
    JOIN pages p ON p.source_id=s.id AND p.slug=j.slug AND p.deleted_at IS NULL AND p.body_storage='segmented'
    WHERE ${where} ORDER BY j.updated_at, j.slug LIMIT $1`;
const WINDOW_SQL = (filter: string) => `WITH mark AS (SELECT COALESCE($3::text::timestamptz,(SELECT max(updated_at) FROM page_projection_jobs)) AS at),
    recent AS (SELECT j.source_incarnation,j.slug,j.revision,j.updated_at,j.reason,'recent'::text AS lane,0 AS ord FROM page_projection_jobs j, mark
      WHERE j.updated_at > mark.at - interval '10 minutes' AND ${filter} ORDER BY j.updated_at DESC LIMIT 100),
    fwd AS (SELECT j.source_incarnation,j.slug,j.revision,j.updated_at,j.reason FROM page_projection_jobs j WHERE (j.source_incarnation,j.slug) > ($1::uuid,$2) AND ${filter}
      ORDER BY j.source_incarnation,j.slug LIMIT 400),
    wrap AS (SELECT j.source_incarnation,j.slug,j.revision,j.updated_at,j.reason FROM page_projection_jobs j WHERE (j.source_incarnation,j.slug) <= ($1::uuid,$2) AND ${filter}
      ORDER BY j.source_incarnation,j.slug LIMIT 400),
    win AS (SELECT *,'window'::text AS lane,row_number() OVER (ORDER BY part,source_incarnation,slug) AS ord FROM (
      (SELECT *,0 AS part FROM fwd ORDER BY source_incarnation,slug) UNION ALL (SELECT *,1 AS part FROM wrap ORDER BY source_incarnation,slug)
      ORDER BY part,source_incarnation,slug LIMIT 400) w),
    high_water AS (SELECT max(updated_at)::text AS at FROM page_projection_jobs)
    SELECT r.lane,r.ord,r.source_incarnation::text AS source_incarnation,r.slug,r.revision::text AS revision,h.at AS high_water
    FROM high_water h LEFT JOIN (SELECT source_incarnation,slug,revision,updated_at,lane,ord FROM recent
      UNION ALL SELECT source_incarnation,slug,revision,updated_at,lane,ord FROM win) r ON true
    ORDER BY r.lane,r.ord`;
