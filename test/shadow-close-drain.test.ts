/**
 * The reconciler's last dirty pass at close (src/shadow/reconcile.ts, src/shadow/attach.ts before-disconnect), on PGLite
 * with the real supervisor, follower and reconciler and an in-process shadow child whose store is a fake that records
 * every interval it is asked to rewrite (test/helpers/shadow-stable-harness.ts). No Rust addon needed.
 *
 * Protects: a post-commit raw SQL write to `timeline_entries` or `wanted_links` (the effect writers in
 * src/core/wanted-links-store.ts and src/core/persistence/canonical-projections.ts) reaches the follower only as a
 * relation-level `raw_sql` dirty item, which the reconciler repairs on a 2 s debounce. A session that closes inside
 * that debounce used to abandon the item (`stop()` cleared the timer and the set), so the Rust store missed the row and
 * the next session's full pass repaired it and was not clean. Each test fails on a build whose close does not run one
 * last dirty pass: it asserts the store was handed the row, and that a dirty pass for the relation is on record.
 * Regression it catches: a raw write inside the last 2 s of a session is lost to the shadow store at close.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readFollowerFile, readPasses } from '../src/shadow/follow-status.ts';
import { writeSeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { envForFile } from './helpers/with-env.ts';
import { gate, SEED, startRig, until, type Rig } from './helpers/shadow-stable-harness.ts';

const STATE = { version: SHADOW_STATE_VERSION, enabled: true, started_at: 'state-start-1', sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState;
const sealChecks = { mark: async () => ({ token: 'mark-1' }), confirm: async () => ({ doubt: null }) };
const APPLIED = { upserted: 1, deleted: 0, skipped_older: 0, displaced: 0, dropped: 0, unmapped_columns: [], losses: {} };

const cleanups: Array<() => Promise<void> | void> = [];

// PGLite tells a caller its close ran over after 5 s; the two bound tests below time the close themselves, so that deadline is lifted for the file.
envForFile({ GBRAIN_PGLITE_CLOSE_TIMEOUT_MS: '60000' });

afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

// One engine per session, made up front and disconnected after the file (disconnecting a closed one does nothing).
const ENGINES_NEEDED = 6;
const engines: PGLiteEngine[] = [];
let nextEngine = 0;
beforeAll(() => { for (let i = 0; i < ENGINES_NEEDED; i++) engines.push(new PGLiteEngine()); });
afterAll(async () => { for (const engine of engines) await engine.disconnect(); });

/** A fake follow store that remembers the rows of the last interval it was handed for each relation. */
function recordingStore(digest: () => Promise<void> = async () => undefined) {
  const intervals: Array<{ relation: string; rows: unknown[][] }> = [];
  const store = {
    relationDigest: async () => { await digest(); return { rows: 0, digest: '' }; },
    replaceInterval: async (_id: unknown, relation: unknown, _generation: unknown, _lo: unknown, _hi: unknown, rows: unknown) => { intervals.push({ relation: String(relation), rows: rows as unknown[][] }); return APPLIED; },
    seedPlan: async () => ({ relations: [{ relation: 'timeline_entries', key: ['id'], removable: true }, { relation: 'wanted_links', key: ['id'], removable: true }], carried: [], not_copied: [], gap_columns: [] }) as never,
  };
  return { store, held: (relation: string, text: string): boolean => intervals.some((i) => i.relation === relation && JSON.stringify(i.rows).includes(text)) };
}

interface Session { rig: Rig; primary: PGLiteEngine; dir: string; held: (relation: string, text: string) => boolean; dirtied: string[]; page: { id: number; source_id: string } }

async function open(digest?: () => Promise<void>): Promise<Session> {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-close-drain-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-close-drain-db-'));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); });
  writeSeedRecord(dir, SEED);
  writeShadowState(dir, STATE);
  const primary = engines[nextEngine++];
  if (!primary) throw new Error(`more than ${ENGINES_NEEDED} sessions in this file: raise ENGINES_NEEDED`);
  await primary.connect({ engine: 'pglite', database_path: dataDir } as never);
  await primary.initSchema();
  const { store, held } = recordingStore(digest);
  const rig = await startRig({ primary, dir, state: STATE as never, store: store as never, attach: { sealChecks } });
  cleanups.push(() => { rig.attached.supervisor.stop(); rig.attached.reconciler?.stop(); });
  const reconciler = rig.attached.reconciler!;
  const dirtied: string[] = [];
  const markDirty = reconciler.markDirty.bind(reconciler);
  reconciler.markDirty = (relation: string) => { dirtied.push(relation); markDirty(relation); };
  await rig.settled();
  await rig.engine.putPage('open/a', { type: 'note', title: 'A', compiled_truth: 'a', timeline: '' });
  await until(() => rig.attached.follower!.idle());
  const [page] = await primary.executeRaw<{ id: number; source_id: string }>(`SELECT id, source_id FROM pages WHERE slug = 'open/a'`);
  return { rig, primary, dir, held, dirtied, page: page! };
}

/** The raw post-commit writes the effect writers make, sent through the wrapped engine as the serving process does. */
const rawTimeline = (s: Session): Promise<unknown> => s.rig.engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-12-01', 'effect', 'raw-timeline-write', 'detail')`, [s.page.id]);
const rawWanted = (s: Session): Promise<unknown> => s.rig.engine.executeRaw(
  `INSERT INTO wanted_links (origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, checked_at) VALUES ($1, $2, 'body', 'slug', $2, 'people/raw-wanted-write', now())`, [s.page.id, s.page.source_id]);

const dirtyPassesFor = (dir: string, relation: string) => readPasses(dir).filter((p) => p.kind === 'dirty' && (p.repaired_by_relation[relation] ?? 0) > 0 && p.error === undefined);

describe('a raw write just before close reaches the shadow store (PGLite, in-process child, recording store)', () => {
  test('timeline_entries: a raw INSERT whose dirty item is queued when the session closes is repaired by the close', async () => {
    const s = await open();
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries')); // queued, and well inside the 2 s debounce
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(false);
    await s.primary.disconnect();
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(true);
    expect(dirtyPassesFor(s.dir, 'timeline_entries')).toHaveLength(1);
  }, 60_000);

  test('wanted_links: a raw INSERT whose dirty item is queued when the session closes is repaired by the close', async () => {
    const s = await open();
    await rawWanted(s);
    await until(() => s.dirtied.includes('wanted_links'));
    expect(s.held('wanted_links', 'people/raw-wanted-write')).toBe(false);
    await s.primary.disconnect();
    expect(s.held('wanted_links', 'people/raw-wanted-write')).toBe(true);
    expect(dirtyPassesFor(s.dir, 'wanted_links')).toHaveLength(1);
  }, 60_000);

  // The close does not wait for the child's dirty line to come back: the raw write is followed by an immediate disconnect.
  // The drain has to take the line the child wrote before it answers the close's own request (lines are read in order).
  test('both relations: a raw write followed at once by the close, before the child\'s dirty line was seen, is repaired by the close', async () => {
    const s = await open();
    await rawTimeline(s);
    await rawWanted(s);
    await s.primary.disconnect();
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(true);
    expect(s.held('wanted_links', 'people/raw-wanted-write')).toBe(true);
  }, 60_000);

  test('control: a close with nothing dirty runs no dirty pass and still seals (the drain costs a quiet session nothing)', async () => {
    const s = await open();
    await s.primary.disconnect();
    expect(readPasses(s.dir).filter((p) => p.kind === 'dirty')).toEqual([]);
    expect(s.held('timeline_entries', '')).toBe(false);
    expect(readFollowerFile(s.dir)!.seal).toMatchObject({ db_at: 'mark-1' });
  }, 60_000);

  // Pins the bound (passes on a build with no drain, and must keep passing with one): a store that never answers cannot hang the close.
  test('a store that never answers the drain does not hold the close: it returns within the bound, and the relation stays owed', async () => {
    const never = gate();
    const s = await open(() => never.wait);
    cleanups.push(() => never.open());
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    const started = Date.now();
    await s.primary.disconnect();
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(false);
    expect(dirtyPassesFor(s.dir, 'timeline_entries')).toHaveLength(0); // no pass claims the row repaired
  }, 60_000);

  // Pins the interaction with a pass already in flight (passes on a build with no drain): the close does not wait out a
  // full pass beyond the bound, and the full pass ends as `stopped`, as at any close, with its progress kept.
  test('a full pass in flight at close is stopped, not waited out: the close returns within the bound', async () => {
    const hold = gate();
    const s = await open(() => hold.wait);
    cleanups.push(() => hold.open());
    const full = s.rig.attached.reconciler!.run('full');
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    const started = Date.now();
    await s.primary.disconnect();
    expect(Date.now() - started).toBeLessThan(8_000);
    hold.open();
    expect((await full).error).toBe('stopped');
  }, 60_000);
});
