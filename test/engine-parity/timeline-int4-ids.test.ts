/**
 * An id bound to an int4 column of the timeline reads and repair writes is refused out of range, never read as "no such
 * row" (round 24, D4).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a page id, a timeline row id or an `afterId` cursor past int4 (2^31 and -2^31-1) given to rewriteTimelineRow,
 *    listTimelineMarkupRows, listStoredTimelineRowsOrdered, deleteTimelineRows, listMaterializedMarkerPages,
 *    listDateBulletPages or listTimelineOrphanPages is refused SQLSTATE 22003 (`value "N" is out of range for type
 *    integer`), as the SQL engines refuse the bind; the int4 bounds themselves (2^31-1 and -2^31) are valid ids that name no
 *    row. storedTimelineRowsByPageIds binds bigint, so it takes the same ids and finds nothing.
 *  - Regression: rewriteTimelineRow checked only the page id (a row id past int4 resolved undefined); listTimelineMarkupRows
 *    and the page scans took a negative cursor as a float decode error or answered [] for a positive one;
 *    listStoredTimelineRowsOrdered and deleteTimelineRows refused `engine_capability_missing`, and refused -2^31, which is an int4.
 *  - Why existing coverage misses it: test/engine-parity/integer-range-refusals.test.ts covers the page-write members only.
 *  - Seam: none.
 */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** The Postgres error fields a caller reads, or the value: the code and the message. */
async function outcome(fn: () => Promise<unknown>): Promise<unknown> {
  try { return (await fn()) ?? 'ok'; } catch (error) {
    const e = error as { code?: unknown; message?: unknown };
    return { code: String(e.code), message: String(e.message) };
  }
}

const refused = (value: number) => ({ code: '22003', message: `value "${value}" is out of range for type integer` });
const OVER = 2147483648;
const UNDER = -2147483649;
const row = (id: number) => ({ id, source: 's', summary: 'a', detail: 'd' });
const deletion = (id: number) => ({ id, date: '2026-01-01', source: 's', summary: 'a', detail: 'd', removed: true });

describe('engine parity: timeline ids past int4', () => {
  parityTest('each member that binds an int4 refuses an id past it with 22003 and reads one at the bound as no row', {
    methods: ['putPage', 'rewriteTimelineRow', 'listTimelineMarkupRows', 'listStoredTimelineRowsOrdered', 'storedTimelineRowsByPageIds',
      'deleteTimelineRows', 'listMaterializedMarkerPages', 'listDateBulletPages', 'listTimelineOrphanPages'],
  }, async engine => {
    const page = await engine.putPage('notes/int4-ids', { type: 'note', title: 'int4 ids', compiled_truth: 'a body', timeline: '' } as never);
    const id = Number(page.id);
    const out: Record<string, unknown> = {};
    for (const value of [OVER, UNDER]) {
      const k = value > 0 ? 'over' : 'under';
      out[`${k}.rewriteRowId`] = await outcome(() => engine.rewriteTimelineRow(id, row(value)));
      out[`${k}.rewritePageId`] = await outcome(() => engine.rewriteTimelineRow(value, row(1)));
      out[`${k}.markupPage`] = await outcome(() => engine.listTimelineMarkupRows({ pageId: value }));
      out[`${k}.markupAfter`] = await outcome(() => engine.listTimelineMarkupRows({ sourceIds: ['default'], afterId: value }));
      out[`${k}.ordered`] = await outcome(() => engine.listStoredTimelineRowsOrdered(value));
      out[`${k}.deletePage`] = await outcome(() => engine.deleteTimelineRows(value, []));
      out[`${k}.deleteRowId`] = await outcome(() => engine.deleteTimelineRows(id, [deletion(value)] as never));
      out[`${k}.markerAfter`] = await outcome(() => engine.listMaterializedMarkerPages(['default'], value));
      out[`${k}.bulletAfter`] = await outcome(() => engine.listDateBulletPages(['default'], value, [], 10));
      out[`${k}.orphanAfter`] = await outcome(() => engine.listTimelineOrphanPages({ afterId: value, limit: 10 }));
      // bigint binds: the same ids are ordinary and find nothing.
      out[`${k}.byPageIds`] = await outcome(() => engine.storedTimelineRowsByPageIds([value]));
    }
    for (const value of [2147483647, -2147483648]) {
      const k = value > 0 ? 'max' : 'min';
      out[`${k}.rewriteRowId`] = await outcome(() => engine.rewriteTimelineRow(id, row(value)));
      out[`${k}.rewritePageId`] = await outcome(() => engine.rewriteTimelineRow(value, row(1)));
      out[`${k}.markupPage`] = await outcome(() => engine.listTimelineMarkupRows({ pageId: value }));
      out[`${k}.markupAfter`] = await outcome(() => engine.listTimelineMarkupRows({ sourceIds: ['default'], afterId: value }));
      out[`${k}.ordered`] = await outcome(() => engine.listStoredTimelineRowsOrdered(value));
      out[`${k}.deletePage`] = await outcome(() => engine.deleteTimelineRows(value, []));
      out[`${k}.deleteRowId`] = await outcome(() => engine.deleteTimelineRows(id, [deletion(value)] as never));
      out[`${k}.markerAfter`] = await outcome(() => engine.listMaterializedMarkerPages(['default'], value));
      out[`${k}.bulletAfter`] = await outcome(() => engine.listDateBulletPages(['default'], value, [], 10));
      out[`${k}.orphanAfter`] = await outcome(() => engine.listTimelineOrphanPages({ afterId: value, limit: 10 }));
      out[`${k}.byPageIds`] = await outcome(() => engine.storedTimelineRowsByPageIds([value]));
    }
    const members = ['rewriteRowId', 'rewritePageId', 'markupPage', 'markupAfter', 'ordered', 'deletePage', 'deleteRowId', 'markerAfter',
      'bulletAfter', 'orphanAfter'];
    const NONE: Record<string, unknown> = { rewriteRowId: 'ok', rewritePageId: 'ok', deletePage: [], deleteRowId: [] };
    const expected: Record<string, unknown> = {};
    for (const [k, value] of [['over', OVER], ['under', UNDER]] as const) {
      for (const m of members) expected[`${k}.${m}`] = refused(value);
      expected[`${k}.byPageIds`] = [];
    }
    for (const k of ['max', 'min']) {
      for (const m of members) expected[`${k}.${m}`] = m in NONE ? NONE[m] : [];
      expected[`${k}.byPageIds`] = [];
    }
    expect(out).toEqual(expected);
    return out;
  });

  parityTest('rewriteTimelineRow and deleteTimelineRows act on a stored row by its in-range id', {
    methods: ['putPage', 'insertCanonicalTimelineRows', 'listStoredTimelineRowsOrdered', 'rewriteTimelineRow', 'deleteTimelineRows'],
  }, async engine => {
    const page = await engine.putPage('notes/int4-rows', { type: 'note', title: 'int4 rows', compiled_truth: 'a body', timeline: '' } as never);
    const id = Number(page.id);
    await engine.insertCanonicalTimelineRows(id, [{ date: '2026-02-03', source: 'src', summary: 'one <!-- x -->', detail: 'd1' }]);
    const [stored] = await engine.listStoredTimelineRowsOrdered(id);
    const shape = (rows: Array<{ date: string; source: string; summary: string; detail: string }>) => rows.map(({ date, source, summary, detail }) => ({ date, source, summary, detail }));
    await engine.rewriteTimelineRow(id, { id: stored!.id, source: 'src2', summary: 'one', detail: 'd2' });
    const rewritten = shape(await engine.listStoredTimelineRowsOrdered(id));
    const [after] = await engine.listStoredTimelineRowsOrdered(id);
    const removed = await engine.deleteTimelineRows(id, [{ ...after!, removed: true }]);
    const left = shape(await engine.listStoredTimelineRowsOrdered(id));
    expect({ rewritten, removed, left }).toEqual({
      rewritten: [{ date: '2026-02-03', source: 'src2', summary: 'one', detail: 'd2' }],
      removed: [{ date: '2026-02-03', removed: true }],
      left: [],
    });
    return { rewritten, removed, left };
  });
});
