/**
 * Protects (EMBER-journal-4-12 item 2): `replaceWantedLinks` now writes through the `replaceWantedLinkRows` engine member
 * instead of two `executeRaw` statements, so the follower plans the write with the member's row plan
 * (src/shadow/write-map.ts: the wanted_links rows of `origin_page_id`, deletes included) instead of a relation-level
 * `raw_sql` item. Named effect, pinned here: the batch item changes, the store's end state does not.
 *   - Outside a transaction the item is `rows` with `deletes`. Its selector is not the relation's key (`id`), so the
 *     follower cannot name the deleted rows and marks the relation dirty (src/shadow/follower.ts selectsKey).
 *   - Inside a transaction (every production caller) the plan cannot pre-read, so the item is relation-level
 *     `pre_read_busy`.
 *   - The raw statements gave relation-level `raw_sql`.
 * In all three the reconciler repairs wanted_links and the store ends with exactly the origin rows the primary holds;
 * no row set goes through `replaceRelationRows`. Each test fails on a build whose follow item differs from the pinned
 * one, or whose store ends with rows other than the primary's.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { replaceWantedLinks } from '../src/core/wanted-links-store.ts';
import { writeSeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { SEED, startRig, until, type Rig } from './helpers/shadow-stable-harness.ts';

const STATE = { version: SHADOW_STATE_VERSION, enabled: true, started_at: 'state-start-1', sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState;
const sealChecks = { mark: async () => ({ token: 'mark-1' }), confirm: async () => ({ doubt: null }) };
const APPLIED = { upserted: 1, deleted: 0, skipped_older: 0, displaced: 0, dropped: 0, unmapped_columns: [], losses: {} };
const READ_AT = '2026-01-02T03:04:05.678Z';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
let root = '';
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-wanted-follow-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

type Handed = { relation: string; keys: number; rows: Array<Record<string, string | null>> };
type Interval = { relation: string; rows: unknown[][] };

async function open(): Promise<{ rig: Rig; primary: PGLiteEngine; handed: Handed[]; intervals: Interval[]; dirtied: string[]; page: { id: number; source_id: string } }> {
  const dir = mkdtempSync(join(root, 'dir-'));
  const dataDir = mkdtempSync(join(root, 'db-'));
  const primary = new PGLiteEngine();
  cleanups.push(async () => { await primary.disconnect(); rmSync(dir, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); });
  writeSeedRecord(dir, SEED);
  writeShadowState(dir, STATE);
  await primary.connect({ engine: 'pglite', database_path: dataDir } as never);
  await primary.initSchema();
  const handed: Handed[] = [];
  const intervals: Interval[] = [];
  const store = {
    relationDigest: async () => ({ rows: 0, digest: '' }),
    replaceInterval: async (_id: unknown, relation: unknown, _generation: unknown, _lo: unknown, _hi: unknown, rows: unknown) => {
      intervals.push({ relation: String(relation), rows: rows as unknown[][] });
      return APPLIED;
    },
    replaceRelationRows: async (_seed: unknown, relation: unknown, _generation: unknown, keys: unknown, rows: unknown) => {
      handed.push({ relation: String(relation), keys: (keys as unknown[]).length, rows: rows as Handed['rows'] });
      return APPLIED;
    },
    seedPlan: async () => ({ relations: [{ relation: 'wanted_links', key: ['id'], removable: true }], carried: [], not_copied: [], gap_columns: [] }) as never,
  };
  const rig = await startRig({ primary, dir, state: STATE as never, store: store as never, attach: { sealChecks } });
  cleanups.push(() => { rig.attached.supervisor.stop(); rig.attached.reconciler?.stop(); });
  const reconciler = rig.attached.reconciler!;
  const dirtied: string[] = [];
  const markDirty = reconciler.markDirty.bind(reconciler);
  reconciler.markDirty = (relation: string) => { dirtied.push(relation); markDirty(relation); };
  await rig.settled();
  await rig.engine.putPage('origin/a', { type: 'note', title: 'A', compiled_truth: 'a', timeline: '' });
  await until(() => rig.attached.follower!.idle());
  const [page] = await primary.executeRaw<{ id: number; source_id: string }>(`SELECT id, source_id FROM pages WHERE slug = 'origin/a'`);
  return { rig, primary, handed, intervals, dirtied, page: page! };
}

const primaryRows = (primary: PGLiteEngine, pageId: number) => primary.executeRaw<{ id: string; target_ref: string; ref_kind: string; link_type: string }>(
  `SELECT id::text AS id, target_ref, ref_kind, link_type FROM wanted_links WHERE origin_page_id = $1 ORDER BY id`, [pageId]);

const row = (sourceId: string, ref_kind: 'slug' | 'name', target_ref: string) =>
  ({ producer: 'body' as const, ref_kind, target_source_id: sourceId, target_ref, link_type: 'mentions', context: 'ctx' });
/** The last interval of wanted_links the reconciler handed the store, as JSON text. */
const lastInterval = (intervals: Interval[]) => JSON.stringify(intervals.filter(i => i.relation === 'wanted_links').at(-1)?.rows ?? null);
/** Records the wanted_links items of every batch the follower processes. */
function recordItems(rig: Rig): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  const follower = rig.attached.follower as unknown as { process: (batch: { items: Array<Record<string, unknown>> }) => Promise<void> };
  const process = follower.process.bind(follower);
  follower.process = (batch) => { items.push(...batch.items.filter(i => i.relation === 'wanted_links')); return process(batch); };
  return items;
}

/** Writes `targets` for the origin with `write`, then waits until the reconciler hands the store an interval holding them. */
async function writeAndSettle(s: Awaited<ReturnType<typeof open>>, write: () => Promise<unknown>, expected: string[]): Promise<void> {
  const marks = s.intervals.length;
  await write();
  await until(() => s.intervals.slice(marks).some(i => i.relation === 'wanted_links'), 20_000);
  const rows = await primaryRows(s.primary, s.page.id);
  expect(rows.map(r => r.target_ref).sort()).toEqual([...expected].sort());
  // The store's interval holds exactly the primary's rows of the relation (one origin page holds every row here).
  const interval = s.intervals.filter(i => i.relation === 'wanted_links').at(-1)!.rows;
  expect(interval.length).toBe(rows.length);
  for (const r of rows) expect(lastInterval(s.intervals)).toContain(JSON.stringify(r.target_ref));
}

describe('replaceWantedLinks follow: the batch item changes to the replaceWantedLinkRows plan, the store end state does not (PGLite, recording store)', () => {
  test('outside a transaction: a rows item with deletes on origin_page_id, the relation goes dirty, the store ends with the primary rows', async () => {
    const s = await open();
    const items = recordItems(s.rig);
    const origin = { pageId: s.page.id, sourceId: s.page.source_id };
    // `resolvedRows` (rows a batch caller already filtered and locked) skips the page-key lock, which needs a transaction.
    const rows1 = [row(s.page.source_id, 'slug', 'people/wanted-one'), row(s.page.source_id, 'name', 'Wanted Two')];
    await writeAndSettle(s, () => replaceWantedLinks(s.rig.engine, origin, { producers: ['body'], readAt: READ_AT, rows: rows1, resolvedRows: rows1 }), ['people/wanted-one', 'Wanted Two']);
    const rows2 = [row(s.page.source_id, 'slug', 'people/wanted-one')];
    await writeAndSettle(s, () => replaceWantedLinks(s.rig.engine, origin, { producers: ['body'], readAt: READ_AT, rows: rows2, resolvedRows: rows2 }), ['people/wanted-one']);
    expect(lastInterval(s.intervals)).not.toContain('Wanted Two');
    const planned = { kind: 'rows', relation: 'wanted_links', selector: { origin_page_id: String(s.page.id) }, before_keys: null, deletes: true };
    expect(items).toEqual([planned, planned]);
    expect(s.dirtied).toContain('wanted_links');
    expect(s.handed.filter(h => h.relation === 'wanted_links')).toEqual([]);
  }, 60_000);

  test('inside a transaction: a relation-level pre_read_busy item, the store ends with the primary rows', async () => {
    const s = await open();
    const items = recordItems(s.rig);
    const origin = { pageId: s.page.id, sourceId: s.page.source_id };
    const rows1 = [row(s.page.source_id, 'slug', 'people/wanted-one'), row(s.page.source_id, 'name', 'Wanted Two')];
    await writeAndSettle(s, () => s.rig.engine.transaction(tx => replaceWantedLinks(tx, origin, { producers: ['body'], readAt: READ_AT, rows: rows1 })), ['people/wanted-one', 'Wanted Two']);
    const rows2 = [row(s.page.source_id, 'slug', 'people/wanted-one')];
    await writeAndSettle(s, () => s.rig.engine.transaction(tx => replaceWantedLinks(tx, origin, { producers: ['body'], readAt: READ_AT, rows: rows2 })), ['people/wanted-one']);
    expect(lastInterval(s.intervals)).not.toContain('Wanted Two');
    const busy = { kind: 'relation', relation: 'wanted_links', reason: 'pre_read_busy' };
    expect(items).toEqual([busy, busy]);
    expect(s.handed.filter(h => h.relation === 'wanted_links')).toEqual([]);
  }, 60_000);

  test('control: the removed raw statements gave a relation-level raw_sql item and the same store end state', async () => {
    const s = await open();
    const items = recordItems(s.rig);
    await writeAndSettle(s, () => s.rig.engine.executeRaw(
      `INSERT INTO wanted_links (origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, link_type, context, checked_at)
       VALUES ($1, $2, 'body', 'slug', $2, 'people/wanted-one', 'mentions', 'ctx', $3::timestamptz)`,
      [s.page.id, s.page.source_id, READ_AT]), ['people/wanted-one']);
    expect(items).toEqual([{ kind: 'relation', relation: 'wanted_links', reason: 'raw_sql' }]);
    expect(s.handed.filter(h => h.relation === 'wanted_links')).toEqual([]);
  }, 60_000);
});
