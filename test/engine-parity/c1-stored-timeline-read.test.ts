/**
 * C1 STORED-TIMELINE-1: a page preparation reads the page's stored (non-event) timeline rows
 * (persistence/canonical-projections.ts `storedTimeline`) through the typed `listStoredTimelineRowsOrdered` member on every
 * arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `materializeTimeline`, `timelineRowsToRemove`, `pendingTimelineRows` and `prepareCanonicalProjections` read
 *    the prior page's stored rows with `listStoredTimelineRowsOrdered(pageId)`, never with a raw `executeRaw` statement.
 *    On the SQL engines the member sends the exact statement and parameters the preparation sent before (frozen below as
 *    the 62f79ac4ed literal), and its rows equal that raw statement's rows. A slice view (`sliceReads`, the legacy sweep's
 *    screen) answers the typed call from its one batch statement, row for row, as it answers the raw one; a page outside
 *    the slice, or a failed batch, runs the member itself.
 *  - Regression: on a Rust brain the preparation sent STORED_TIMELINE_SQL through `executeRaw`, which the Rust engine never
 *    serves, so every write that re-read a prior page's timeline stopped there (engine_capability_missing, raw_sql).
 *  - Why existing coverage misses it: c1-canonical-timeline-insert covers the publication's insert and reads the rows back
 *    through the member directly; sync-legacy-sweep-gbra108 covers only the slice's raw `executeRaw` answer.
 *  - Seam: the SQL capture wraps the SQL engine's own executor slot and is restored after the case; the slice case counts
 *    the statements reaching the engine's `executeRaw`. Everything else is real engines.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine, PageSnapshot } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import { materializeTimeline, pendingTimelineRows, timelineRowsToRemove, STORED_TIMELINE_SQL } from '../../src/core/persistence/canonical-projections.ts';
import { sliceReads } from '../../src/core/persistence/import-reads.ts';

const { arms, resetArm } = parityArms(testBackends());

/** The statement the preparation sent through `engine.executeRaw` at 62f79ac4ed (canonical-projections.ts:452). */
const LEGACY_SQL = 'SELECT id,date::text AS date,source,summary,detail FROM timeline_entries WHERE page_id=$1 AND event_page_id IS NULL ORDER BY date,id';
const SLUG = 'notes/stored-timeline';
const BODY = `---\ntype: note\ntitle: Stored timeline\n---\nA page with a timeline.\n\n<!-- timeline -->\n\n## Timeline\n\n- **2025-01-02** | fixture — In the body\n`;

const shape = (rows: readonly Record<string, unknown>[]) => rows.map(r => ({ date: String(r.date).slice(0, 10), source: r.source, summary: r.summary, detail: r.detail }));

/** A page whose body has one bullet that is stored, plus two database-only rows (stored out of date order), and a page with no rows. */
async function seed(engine: BrainEngine): Promise<PageSnapshot> {
  await engine.transaction(async tx => {
    await tx.putPage(SLUG, { type: 'note', title: 'Stored timeline', compiled_truth: 'A page with a timeline.', timeline: '- **2025-01-02** | fixture — In the body' });
    await tx.putPage('notes/empty', { type: 'note', title: 'Empty', compiled_truth: 'Empty.', timeline: '' });
    await tx.addTimelineEntry(SLUG, { date: '2025-01-02', source: 'fixture', summary: 'In the body', detail: '' });
    await tx.addTimelineEntry(SLUG, { date: '2025-03-01', source: 'db', summary: 'Database only, later', detail: 'b' });
    await tx.addTimelineEntry(SLUG, { date: '2024-12-01', source: 'db', summary: 'Database only, earlier', detail: 'a' });
  });
  return (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!;
}

/** Runs `fn` with every `executeRaw` statement sent through `engine` recorded; restores the slot after. */
async function rawSites<T>(engine: BrainEngine, fn: () => Promise<T>): Promise<{ value: T; sites: string[] }> {
  const raw = engine.executeRaw; const sites: string[] = [];
  engine.executeRaw = (async function (this: BrainEngine, ...args: unknown[]) { sites.push(String(args[0])); return raw.apply(this, args as never); }) as typeof raw;
  try { return { value: await fn(), sites }; } finally { engine.executeRaw = raw; }
}

test('the frozen statement is still the one the preparation names', () => {
  expect(STORED_TIMELINE_SQL).toBe(LEGACY_SQL);
});

test('preparation timeline reads go through the typed member and give the same answer on every arm', async () => {
  const results: Array<{ backend: string; out: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    const prior = await seed(engine);
    const calls: number[] = [];
    const real = engine.listStoredTimelineRowsOrdered;
    engine.listStoredTimelineRowsOrdered = (function (this: BrainEngine, pageId: number) { calls.push(pageId); return real.call(this, pageId); }) as typeof real;
    try {
      const body = parseMarkdown(BODY, SLUG);
      const { value: out, sites } = await rawSites(engine, async () => ({
        materialized: await materializeTimeline(engine, body, SLUG, prior, 'preserving'),
        removed: await timelineRowsToRemove(engine, body, prior, SLUG, 'editing'),
        pending: await pendingTimelineRows(engine, { ...prior.page, timeline: prior.page.timeline ?? '' } as never),
      }));
      expect(sites.filter(sql => sql.replace(/\s+/g, ' ').trim() === LEGACY_SQL)).toEqual([]);
      expect(calls).toEqual([prior.page.id, prior.page.id, prior.page.id]);
      expect(out.materialized.materialized).toBe(2);
      expect(out.pending).toEqual({ materializable: 2, unrenderable: 0 });
      results.push({ backend: arm.backend, out });
    } finally { engine.listStoredTimelineRowsOrdered = real; }
  }
  expect(results.map(r => r.backend)).toEqual([...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]);
  for (const r of results) expect(JSON.stringify(r.out)).toBe(JSON.stringify(results[0]!.out));
}, 120_000);

for (const backend of testBackends()) {
  test(`stored timeline SQL ${backend}: the typed read sends the 62f79ac4ed statement and parameters, and its rows match the raw statement`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    const prior = await seed(engine);
    // Outside a transaction the Postgres member reads on its autocommit executor (preparationRead); PGLite on engineSql.
    const slot = backend === 'pglite' ? 'engineSql' : 'autocommitSql';
    const own = Object.getOwnPropertyDescriptor(engine, slot);
    const base = (engine as unknown as Record<string, unknown>)[slot] as Record<string, (...args: never[]) => unknown>;
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const wrapped = new Proxy(base, { get(target, key) {
      if (key === 'executeRaw') return (sql: string, params: unknown[], ...rest: never[]) => { seen.push({ sql, params }); return target.executeRaw(sql as never, params as never, ...rest); };
      const v = Reflect.get(target, key); return typeof v === 'function' ? v.bind(target) : v;
    } });
    Object.defineProperty(engine, slot, { configurable: true, get: () => wrapped });
    let typed: Record<string, unknown>[];
    try {
      await materializeTimeline(engine, parseMarkdown(BODY, SLUG), SLUG, prior, 'preserving');
      expect(seen).toEqual([{ sql: LEGACY_SQL, params: [prior.page.id] }]);
      typed = await engine.listStoredTimelineRowsOrdered(prior.page.id) as never;
    } finally { if (own) Object.defineProperty(engine, slot, own); else delete (engine as unknown as Record<string, unknown>)[slot]; }
    const raw = await engine.executeRaw<Record<string, unknown>>(LEGACY_SQL, [prior.page.id]);
    expect(typed).toEqual(raw);
    expect(shape(typed).map(r => `${r.date}|${r.source}|${r.summary}|${r.detail}`)).toEqual([
      '2024-12-01|db|Database only, earlier|a', '2025-01-02|fixture|In the body|', '2025-03-01|db|Database only, later|b',
    ]);
  }, 60_000);

  test(`slice view ${backend}: the typed read is answered from the slice's one batch, row for row; outside the slice it runs the member`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    const prior = await seed(engine);
    const empty = (await engine.readPageSnapshot('notes/empty', { sourceId: 'default' }))!.page.id;
    const outside = await engine.transaction(async tx => {
      await tx.putPage('notes/outside', { type: 'note', title: 'Outside', compiled_truth: 'Outside.', timeline: '' });
      await tx.addTimelineEntry('notes/outside', { date: '2025-05-05', source: 'db', summary: 'Outside the slice', detail: '' });
      return (await tx.readPageSnapshot('notes/outside', { sourceId: 'default' }))!.page.id;
    });
    const want = new Map<number, unknown>();
    for (const id of [prior.page.id, empty, outside]) want.set(id, await engine.listStoredTimelineRowsOrdered(id));
    const view = sliceReads(engine, { sourceId: 'default', pageIds: [prior.page.id, empty], origins: [] });
    const memberCalls: number[] = [];
    const real = engine.listStoredTimelineRowsOrdered;
    engine.listStoredTimelineRowsOrdered = (function (this: BrainEngine, pageId: number) { memberCalls.push(pageId); return real.call(this, pageId); }) as typeof real;
    try {
      const { value: got, sites } = await rawSites(engine, async () => ({
        page: await view.listStoredTimelineRowsOrdered(prior.page.id),
        empty: await view.listStoredTimelineRowsOrdered(empty),
        again: await view.listStoredTimelineRowsOrdered(prior.page.id),
        outside: await view.listStoredTimelineRowsOrdered(outside),
      }));
      expect(got.page).toEqual(want.get(prior.page.id) as never);
      expect(got.again).toEqual(want.get(prior.page.id) as never);
      expect(got.empty).toEqual([]);
      expect(got.outside).toEqual(want.get(outside) as never);
      // One batch statement over the slice's page ids; only the page outside it reached the member.
      expect(sites.length).toBe(1);
      expect(sites[0]).toContain('page_id=ANY($1::bigint[])');
      expect(memberCalls).toEqual([outside]);
      // The raw statement through the same view is answered from the same batch (no new statement).
      const { value: viaRaw, sites: rawAgain } = await rawSites(engine, () => view.executeRaw(LEGACY_SQL, [prior.page.id]));
      expect(viaRaw).toEqual(got.page as never);
      expect(rawAgain).toEqual([]);
    } finally { engine.listStoredTimelineRowsOrdered = real; }
    // A failed batch read falls back to the member for each call.
    const broken = new Proxy(engine, { get(target, key) {
      if (key === 'executeRaw') return () => Promise.reject(new Error('batch failed'));
      const v = Reflect.get(target, key, target); return typeof v === 'function' ? v.bind(target) : v;
    } });
    const failing = sliceReads(broken, { sourceId: 'default', pageIds: [prior.page.id], origins: [] });
    expect(await failing.listStoredTimelineRowsOrdered(prior.page.id)).toEqual(want.get(prior.page.id) as never);
  }, 60_000);
}
