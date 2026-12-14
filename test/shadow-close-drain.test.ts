/**
 * The reconciler's last dirty pass at close (src/shadow/reconcile.ts, src/shadow/attach.ts before-disconnect), on PGLite
 * with the real supervisor, follower and reconciler and an in-process shadow child whose store is a fake that records
 * every interval it is asked to rewrite (test/helpers/shadow-stable-harness.ts). No Rust addon needed.
 *
 * Protects: a post-commit write the follower can only mark dirty (a raw SQL write to `timeline_entries`, as the effect
 * writer in src/core/persistence/canonical-projections.ts makes, or to `wanted_links`; a `replaceWantedLinkRows` write
 * goes dirty the same way, test/shadow-wanted-links-follow.test.ts) reaches the follower only as a relation-level dirty
 * item, which the reconciler repairs on a 2 s debounce. A session that closes inside
 * that debounce used to abandon the item (`stop()` cleared the timer and the set), so the Rust store missed the row and
 * the next session's full pass repaired it and was not clean. Each test fails on a build whose close does not run one
 * last dirty pass: it asserts the store was handed the row, and that a dirty pass for the relation is on record.
 * Regression it catches: a raw write inside the last 2 s of a session is lost to the shadow store at close.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { FollowChild } from '../src/shadow/follow-child.ts';
import { passesPath, readFollowerFile, readPasses } from '../src/shadow/follow-status.ts';
import { writeSeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { DRAIN_AT_CLOSE_MS, Reconciler } from '../src/shadow/reconcile.ts';
import { envForFile, withEnv } from './helpers/with-env.ts';
import { gate, SEED, sleep, startRig, until, type Rig } from './helpers/shadow-stable-harness.ts';

const STATE = { version: SHADOW_STATE_VERSION, enabled: true, started_at: 'state-start-1', sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState;
const sealChecks = { mark: async () => ({ token: 'mark-1' }), confirm: async () => ({ doubt: null }) };
// The key order of PR 10623's `exit_cap` pass record, `epoch_id` (added by appendPass) aside.
const EXIT_CAP_KEYS = ['id', 'kind', 'started_at', 'finished_at', 'repaired_rows', 'repaired_by_relation', 'follower_misses', 'error', 'unreconciled'];
const APPLIED = { upserted: 1, deleted: 0, skipped_older: 0, displaced: 0, dropped: 0, unmapped_columns: [], losses: {} };

const cleanups: Array<() => Promise<void> | void> = [];

// PGLite tells a caller its close ran over after 5 s; the two bound tests below time the close themselves, so that deadline is lifted for the file.
envForFile({ GBRAIN_PGLITE_CLOSE_TIMEOUT_MS: '60000' });

afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

// One engine per session, made up front and disconnected after the file (disconnecting a closed one does nothing).
const ENGINES_NEEDED = 19;
const engines: PGLiteEngine[] = [];
let nextEngine = 0;
// Every directory the file makes lives under one root, removed after the file: PGLite leaves an owner record and lock
// beside each data directory, and the reconciler tests write pass records, so nothing is left in the system tmpdir.
let root = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-close-drain-'));
  for (let i = 0; i < ENGINES_NEEDED; i++) engines.push(new PGLiteEngine());
});
afterAll(async () => {
  for (const engine of engines) await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});
// Two more engines for the close tests added after the pool above was sized (drain_capped refusal, shadow-off plain stop).
beforeAll(() => { for (let i = 0; i < 2; i++) engines.push(new PGLiteEngine()); });

/** A fake follow store that remembers the rows of the last interval it was handed for each relation. `extra`: more store calls, over the rig's defaults. */
function recordingStore(digest: () => Promise<void> = async () => undefined, extra: Record<string, unknown> = {}) {
  const intervals: Array<{ relation: string; rows: unknown[][] }> = [];
  const store = {
    relationDigest: async () => { await digest(); return { rows: 0, digest: '' }; },
    replaceInterval: async (_id: unknown, relation: unknown, _generation: unknown, _lo: unknown, _hi: unknown, rows: unknown) => { intervals.push({ relation: String(relation), rows: rows as unknown[][] }); return APPLIED; },
    seedPlan: async () => ({ relations: [{ relation: 'timeline_entries', key: ['id'], removable: true }, { relation: 'wanted_links', key: ['id'], removable: true }], carried: [], not_copied: [], gap_columns: [] }) as never,
    ...extra,
  };
  return { store, held: (relation: string, text: string): boolean => intervals.some((i) => i.relation === relation && JSON.stringify(i.rows).includes(text)) };
}

interface Session { rig: Rig; primary: PGLiteEngine; dir: string; held: (relation: string, text: string) => boolean; dirtied: string[]; page: { id: number; source_id: string } }

/** `spawn`: a session with no child, whose supervisor reports every spawn it is asked for (the child never starts). */
async function open(digest?: () => Promise<void>, spawn?: () => never, checks: typeof sealChecks = sealChecks, extra: Record<string, unknown> = {}): Promise<Session> {
  const dir = mkdtempSync(join(root, 'dir-'));
  const dataDir = mkdtempSync(join(root, 'db-'));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); });
  writeSeedRecord(dir, SEED);
  writeShadowState(dir, STATE);
  const primary = engines[nextEngine++];
  if (!primary) throw new Error(`more than ${ENGINES_NEEDED} sessions in this file: raise ENGINES_NEEDED`);
  await primary.connect({ engine: 'pglite', database_path: dataDir } as never);
  await primary.initSchema();
  const { store, held } = recordingStore(digest, extra);
  const rig = await startRig({ primary, dir, state: STATE as never, store: store as never, attach: { sealChecks: checks }, ...(spawn ? { supervisor: { spawn } } : {}) });
  cleanups.push(() => { rig.attached.supervisor.stop(); rig.attached.reconciler?.stop(); });
  const reconciler = rig.attached.reconciler!;
  const dirtied: string[] = [];
  const markDirty = reconciler.markDirty.bind(reconciler);
  reconciler.markDirty = (relation: string) => { dirtied.push(relation); markDirty(relation); };
  if (spawn) return { rig, primary, dir, held, dirtied, page: null as never };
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

  // The close does not wait for anything to come back: the raw write is followed by an immediate disconnect. The raw item
  // reaches the reconciler's markDirty synchronously through the follower (follower.ts `onDirty`), which the close's
  // follower settle already waits for, so the drain needs no request to the child to see it.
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

  // The reconciler may have a dirty pass queued or running while its set is empty: the debounce timer takes the set and
  // clears it before it queues the pass (reconcile.ts `markDirty`). A drain that looks only at the set would skip the wait
  // and stop() would cut a healthy pass off. Here the pass is held at the store for longer than the close's existing 1 s
  // wait for a pass in flight and shorter than the drain's bound.
  test('a dirty pass already running when the close starts (its set empty) is waited for, and its row lands', async () => {
    const hold = gate();
    let entered = false;
    const s = await open(async () => { entered = true; await hold.wait; });
    cleanups.push(() => hold.open());
    await rawTimeline(s);
    await until(() => entered, 15_000); // the 2 s debounce fired: the set is empty and the pass sits at the store
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(false);
    const closing = s.primary.disconnect();
    await sleep(1_500);
    hold.open();
    await closing;
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(true);
    expect(dirtyPassesFor(s.dir, 'timeline_entries')).toHaveLength(1);
  }, 60_000);

  // A full pass in flight that ends inside the bound: the drain waits for it, then repairs what is still pending in one
  // coalesced dirty pass (the row was written after the full pass read its relation, so only the dirty pass can carry it).
  // The pass is held at the store call of its fingerprint probe, after its walk and after its primary probe read (the
  // slowest read of a full pass, about 0.6 s here). Held any earlier, that read runs inside the close's 2 s bound, and a
  // slower runner ends the pass as `stopped` (the drain's bound or its read fit), which is the next test's case, not this one.
  // The store's allocator check comes only from a full pass, just before its probe: the probe the first batch asks for
  // (attach.ts `onFirstBatch`) is not held.
  test('a relation still pending behind a full pass that ends inside the bound is repaired by one final dirty pass', async () => {
    const hold = gate();
    let fullPassChecked = false;
    let entered = false;
    const s = await open(undefined, undefined, sealChecks, {
      allocatorCheck: async () => { fullPassChecked = true; return []; },
      factFingerprints: async (texts: string[]) => { if (fullPassChecked && !entered) { entered = true; await hold.wait; } return texts.map(() => ({ fingerprint: 'a', fingerprint_v1: 'b' })); },
    });
    cleanups.push(() => hold.open());
    const full = s.rig.attached.reconciler!.run('full');
    await until(() => entered);
    await rawTimeline(s);
    await rawWanted(s);
    await until(() => s.dirtied.includes('timeline_entries') && s.dirtied.includes('wanted_links'));
    const closing = s.primary.disconnect();
    await sleep(300);
    hold.open();
    await closing;
    expect((await full).error).toBe('restore_invalid'); // master's rule (#10730): a full pass whose restore leaves the watermark invalid (these relations were dirtied during it) says so
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(true);
    expect(s.held('wanted_links', 'people/raw-wanted-write')).toBe(true);
    expect(readPasses(s.dir).filter((p) => p.kind === 'dirty')).toHaveLength(1); // coalesced: one pass for both relations
  }, 60_000);

  // A close with no child and nothing dirty starts no child just to shut it down.
  test('control: a close with no child and nothing dirty spawns no child', async () => {
    const spawned: number[] = [];
    const s = await open(undefined, (() => { spawned.push(1); throw new Error('the close must not start a child'); }) as () => never);
    await s.primary.disconnect();
    expect(spawned).toEqual([]);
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

  // The close's whole budget on PGLite is 5 s by default (the file lifts it for the bound tests above): the added wait must
  // fit next to the close's existing waits, with the worst case being a store that never answers.
  test('a store that never answers still lets the PGLite close finish inside its default 5 s budget', async () => {
    const never = gate();
    const s = await open(() => never.wait);
    cleanups.push(() => never.open());
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    const started = Date.now();
    await withEnv({ GBRAIN_PGLITE_CLOSE_TIMEOUT_MS: undefined }, () => s.primary.disconnect()); // rejects PgliteClosingError past the budget
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 60_000);

  // A relation the drain could not repair in time stays owed. The child is held at the store, so it never reads the close's
  // seal line: the file keeps no seal and an invalid watermark, and the next session starts with a full obligation, which
  // repairs the row. (A child that did read the seal would list the relation under `seal.dirty`; the close never reports a
  // repaired relation it did not repair.)
  test('a relation the drain timed out on stays owed: no seal is written over it and the watermark stays invalid', async () => {
    const never = gate();
    const s = await open(() => never.wait);
    cleanups.push(() => never.open());
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    await s.primary.disconnect();
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(false);
    // The child is held at the store, so its own close (the write that makes the file invalid for the owed relation) lands only
    // once the store answers; a write it made earlier in the session can leave the file valid until then.
    never.open();
    await until(() => readFollowerFile(s.dir)?.watermark.valid === false);
    const file = readFollowerFile(s.dir)!;
    expect(file.seal).toBeUndefined();
    expect(file.watermark.valid).toBe(false);
    expect(dirtyPassesFor(s.dir, 'timeline_entries')).toHaveLength(0);
    // The next session on this directory owes a full pass: a pass for one relation does not settle it, a full pass that
    // started after the session does.
    const lines: Array<Record<string, unknown>> = [];
    const nextChild = new FollowChild({ dir: s.dir, store: async () => recordingStore().store as never, owner: () => true, writeControl: (l) => lines.push(JSON.parse(l)), now: () => 5_000 });
    let id = 0;
    const ask = async (method: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
      const n = ++id;
      nextChild.handle({ t: 'rpc', id: n, method, args });
      await nextChild.close();
      return (lines.find((l) => l.id === n) as { value: Record<string, unknown> }).value;
    };
    expect(await ask('state')).toMatchObject({ valid: false, pending_seal: null });
    expect(await ask('watermark', { valid: true, since: 6_000, relations: ['timeline_entries'] })).toMatchObject({ valid: false });
    expect(await ask('watermark', { valid: true, since: 6_000 })).toMatchObject({ valid: true });
  }, 60_000);

  // The cost line: a close with unrepaired relations takes up to 2 s longer. A pass blocked on the held store cannot end by
  // waiting (it ends when the supervisor stops), so once the drain has hit its bound the close must not wait again for it
  // (attach.ts `idle`): the whole stuck close stays inside the bound plus a small margin.
  test('a stuck-store close returns within the drain bound plus a small margin (no second wait for the blocked pass)', async () => {
    const never = gate();
    const s = await open(() => never.wait);
    cleanups.push(() => never.open());
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    const started = Date.now();
    await s.primary.disconnect();
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(DRAIN_AT_CLOSE_MS - 100); // it did wait the bound
    expect(took).toBeLessThan(DRAIN_AT_CLOSE_MS + 500);
  }, 60_000);

  // The seal question goes to the same child whose repair is stuck, so it queues behind that repair: after a capped drain
  // the close must not ask it (a seal over an owed relation is refused anyway), or the close adds a second wait. With a
  // follower that settles in 1.5 s, drain (2 s) plus an asked confirmation (2 s) would pass the 5 s PGLite budget.
  test('a stuck-store close does not ask the stuck child to confirm a seal it will refuse: it fits the PGLite 5 s budget with a slow follower', async () => {
    const never = gate();
    const confirmAsked: number[] = [];
    const queuedBehindRepair = { mark: sealChecks.mark, confirm: () => { confirmAsked.push(Date.now()); return never.wait.then(() => ({ doubt: null })); } };
    const s = await open(() => never.wait, undefined, queuedBehindRepair);
    cleanups.push(() => never.open());
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    const follower = s.rig.attached.follower!;
    const settle = follower.settle.bind(follower);
    follower.settle = async () => { await sleep(1_500); return settle(); };
    const askedBefore = confirmAsked.length; // the child's own start may have asked once already
    const started = Date.now();
    await withEnv({ GBRAIN_PGLITE_CLOSE_TIMEOUT_MS: undefined }, () => s.primary.disconnect()); // rejects PgliteClosingError past the budget
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(confirmAsked).toHaveLength(askedBefore);
    expect(readFollowerFile(s.dir)!.seal).toBeUndefined();
  }, 60_000);

  // The close's waits add up: the follower settles (up to 2 s), the drain waits for the repair, and the pipe flush waits for a
  // child whose pipe is full (supervisor.drain, 2 s). On PGLite they share the one 5 s close budget, so the drain gets what
  // the settle left minus the flush and a margin, and never more than its own bound.
  test('a stuck-store close with a slow follower and a pipe that never flushes still fits the PGLite 5 s budget (one shared close deadline)', async () => {
    const never = gate();
    const s = await open(() => never.wait);
    cleanups.push(() => never.open());
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    const follower = s.rig.attached.follower!;
    const settle = follower.settle.bind(follower);
    follower.settle = async () => { await sleep(1_500); return settle(); };
    // A write whose callback never fires: the pipe is full, so the flush before the stop waits its whole bound.
    (s.rig.attached.supervisor as unknown as { flight: Set<{ bytes: number; weight: number }> }).flight.add({ bytes: 0, weight: 0 });
    const started = Date.now();
    await withEnv({ GBRAIN_PGLITE_CLOSE_TIMEOUT_MS: undefined }, () => s.primary.disconnect()); // rejects PgliteClosingError past the budget
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 60_000);

  // The wait for a pass still in flight after the drain (attach.ts `idle`) shares the same PGLite budget. With nothing dirty
  // the drain returns at once, uncapped, while a full pass sits at a store that never answers; a follower that never settles
  // (2 s) and a pipe that never flushes (2 s) leave that wait only what is left of the 5 s, not a fixed second on top.
  test('a full pass held at the store with nothing dirty, a follower that never settles and a full pipe still fit the PGLite 5 s budget', async () => {
    const never = gate();
    let entered = false;
    const s = await open(async () => { entered = true; await never.wait; });
    cleanups.push(() => never.open());
    void s.rig.attached.reconciler!.run('full');
    await until(() => entered);
    const follower = s.rig.attached.follower!;
    follower.settle = () => never.wait as never;
    (s.rig.attached.supervisor as unknown as { flight: Set<{ bytes: number; weight: number }> }).flight.add({ bytes: 0, weight: 0 });
    const started = Date.now();
    await withEnv({ GBRAIN_PGLITE_CLOSE_TIMEOUT_MS: undefined }, () => s.primary.disconnect()); // rejects PgliteClosingError past the budget
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 60_000);

  // PR 10623's `exit_cap` record (src/shadow/reconcile.ts `drainDirty`), field for field and in its key order: one dirty line
  // whose start and finish are the same instant, no repaired rows, `error: 'exit_cap'`, and the relations left owed.
  test('a drain that hits its bound appends one exit_cap record naming the owed relations, in PR 10623\'s format', async () => {
    const never = gate();
    const s = await open(() => never.wait);
    cleanups.push(() => never.open());
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    await s.primary.disconnect();
    const caps = readPasses(s.dir).filter((p) => p.error === 'exit_cap');
    expect(caps).toHaveLength(1);
    const cap = caps[0]!;
    expect(Object.keys(cap).filter((k) => k !== 'epoch_id')).toEqual(EXIT_CAP_KEYS);
    expect(cap.id).toMatch(/^pass-\d{8}T\d{9}Z-[0-9a-f]{4}$/);
    expect(cap).toMatchObject({ kind: 'dirty', repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0, error: 'exit_cap', unreconciled: ['timeline_entries'] });
    expect(cap.started_at).toBe(cap.finished_at);
    expect(new Date(cap.finished_at).toISOString()).toBe(cap.finished_at);
  }, 60_000);

  // PGLite cannot cut short a primary read it has admitted, and its close waits for that read before it lets go of the
  // database. A drain that starts a read near its bound therefore holds the close past the bound by up to one read. Here
  // every reconciler read takes 1.5 s inside its transaction: the pass's first read ends at 1.5 s, and a second read
  // started then would end at 3 s, a second past the 2 s bound. The drain must not start it. Known limit, not covered: a
  // read slower than every read before it in the drain (the first read has none before it) still runs past the bound.
  test('slow primary reads: the drain starts no read that cannot end inside its bound, so the close keeps its bound and the relation stays owed', async () => {
    const READ_MS = 1_500;
    const s = await open();
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    // Only the reconciler's reads are slowed (the follower and the seal check keep their own).
    const reconciler = s.rig.attached.reconciler! as unknown as { o: { reads: { read: (fn: (...a: unknown[]) => unknown) => Promise<unknown> } } };
    const reads = reconciler.o.reads;
    const slowed = Object.create(reads) as typeof reads;
    slowed.read = (fn) => reads.read(async (...a: unknown[]) => { await sleep(READ_MS); return fn(...a); });
    reconciler.o = { ...reconciler.o, reads: slowed };
    const started = Date.now();
    await s.primary.disconnect();
    const took = Date.now() - started;
    expect(took).toBeLessThan(DRAIN_AT_CLOSE_MS + 200);
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(false);
    expect(readPasses(s.dir).filter((p) => p.error === 'exit_cap').map((p) => p.unreconciled)).toEqual([['timeline_entries']]);
    expect(readFollowerFile(s.dir)!.seal).toBeUndefined();
  }, 60_000);

  test('no exit_cap record when the drain finishes inside its bound, or when nothing was owed', async () => {
    const done = await open();
    await rawTimeline(done);
    await until(() => done.dirtied.includes('timeline_entries'));
    await done.primary.disconnect();
    expect(readPasses(done.dir).filter((p) => p.error === 'exit_cap')).toHaveLength(0);
    const quiet = await open();
    await quiet.primary.disconnect();
    expect(readPasses(quiet.dir).filter((p) => p.error === 'exit_cap')).toHaveLength(0);
  }, 60_000);

  // The close runs one drain. A drain that ends on its bound with shadow on tells the child the seal is refused, by name: the
  // close does not ask for a confirmation and sends no mark. (With two drains, as git's own merge of master and this branch
  // leaves it, the first one stops the reconciler, the second finds it stopped and reports no cap, and the close goes on to
  // ask the stuck child.)
  test('a capped drain with shadow on refuses the seal as drain_capped, sends no mark and asks for no confirmation', async () => {
    const never = gate();
    const confirmAsked: number[] = [];
    const marks: number[] = [];
    const s = await open(() => never.wait, undefined, { mark: async () => { marks.push(Date.now()); return { token: 'mark-1' }; }, confirm: () => { confirmAsked.push(Date.now()); return never.wait.then(() => ({ doubt: null })); } });
    cleanups.push(() => never.open());
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    const supervisor = s.rig.attached.supervisor;
    const send = supervisor.send.bind(supervisor);
    const sent: string[] = [];
    supervisor.send = (line: string) => { sent.push(line); return send(line); };
    const askedBefore = confirmAsked.length; // the child's own start may have asked once already
    const marksBefore = marks.length;
    await s.primary.disconnect();
    const seals = sent.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.t === 'seal');
    expect(seals).toEqual([{ t: 'seal', db_at: null, refused: 'drain_capped' }]);
    expect(confirmAsked).toHaveLength(askedBefore);
    expect(marks).toHaveLength(marksBefore);
    expect(readPasses(s.dir).filter((p) => p.error === 'exit_cap')).toHaveLength(1);
  }, 60_000);

  // Shadow mode turned off while the process was open: the close is a plain stop. No repair pass, no wait for the stuck store,
  // no exit_cap record, and no refusal named for a drain (none ran).
  test('with shadow off at close there is no drain: a plain stop, no dirty pass, no exit_cap record, no wait', async () => {
    const never = gate();
    const s = await open(() => never.wait);
    cleanups.push(() => never.open());
    await rawTimeline(s);
    await until(() => s.dirtied.includes('timeline_entries'));
    writeShadowState(s.dir, { ...STATE, enabled: false });
    const supervisor = s.rig.attached.supervisor;
    const send = supervisor.send.bind(supervisor);
    const sent: string[] = [];
    supervisor.send = (line: string) => { sent.push(line); return send(line); };
    const started = Date.now();
    await s.primary.disconnect();
    expect(Date.now() - started).toBeLessThan(DRAIN_AT_CLOSE_MS - 500); // the held store was never waited on
    expect(readPasses(s.dir).filter((p) => p.kind === 'dirty')).toHaveLength(0);
    expect(readPasses(s.dir).filter((p) => p.error === 'exit_cap')).toHaveLength(0);
    expect(s.held('timeline_entries', 'raw-timeline-write')).toBe(false); // nothing was repaired at close
    const seals = sent.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.t === 'seal');
    expect(seals.filter((l) => l.refused === 'drain_capped')).toHaveLength(0);
  }, 60_000);
});


// The reconciler's own bound, without a database: a held pass cannot hold `drainThenStop` past the bound it was given.
describe('Reconciler.drainThenStop (no database)', () => {
  const reads = { read: async () => { throw new Error('no database here'); }, pauseMs: 0 } as never;
  const quiet = () => new Reconciler({ dir: mkdtempSync(join(root, 'rec-')), reads, rpc: (async () => ({})) as never });

  test('returns when its bound ends, with the pass still held, and stops the reconciler', async () => {
    const rec = quiet();
    const hold = gate();
    (rec as unknown as { run: Reconciler['run'] }).run = ((kind: string) => { void kind; return hold.wait.then(() => ({ error: undefined })); }) as never;
    rec.markDirty('timeline_entries');
    const started = Date.now();
    await rec.drainThenStop(150);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(140);
    expect(took).toBeLessThan(2_000);
    expect((rec as unknown as { stopped: boolean }).stopped).toBe(true);
    hold.open();
  });

  const capRecords = (dir: string) => readPasses(dir).filter((p) => p.error === 'exit_cap');

  test('the bound with relations coalesced writes the exit_cap record naming them; a dirty pass already running (nothing coalesced) writes none', async () => {
    const dir = mkdtempSync(join(root, 'rec-'));
    const rec = new Reconciler({ dir, reads, rpc: (async () => ({})) as never });
    const hold = gate();
    (rec as unknown as { run: Reconciler['run'] }).run = (() => hold.wait.then(() => ({ error: undefined }))) as never;
    rec.markDirty('timeline_entries');
    rec.markDirty('wanted_links');
    await rec.drainThenStop(100);
    expect(capRecords(dir).map((p) => p.unreconciled)).toEqual([['timeline_entries', 'wanted_links']]);
    const dir2 = mkdtempSync(join(root, 'rec-'));
    const running = new Reconciler({ dir: dir2, reads, rpc: (async () => ({})) as never });
    (running as unknown as { dirtyPasses: number }).dirtyPasses = 1;
    (running as unknown as { chain: Promise<unknown> }).chain = hold.wait;
    await running.drainThenStop(100);
    expect(capRecords(dir2)).toHaveLength(0);
    hold.open();
  });

  test('drainThenStop says whether it hit its bound: true on the deadline, false when the pass ended or nothing was owed', async () => {
    const held = quiet();
    const hold = gate();
    (held as unknown as { run: Reconciler['run'] }).run = (() => hold.wait.then(() => ({ error: undefined }))) as never;
    held.markDirty('timeline_entries');
    expect(await held.drainThenStop(100)).toBe(true);
    hold.open();
    const done = quiet();
    (done as unknown as { run: Reconciler['run'] }).run = (() => Promise.resolve({})) as never;
    done.markDirty('timeline_entries');
    expect(await done.drainThenStop(1_000)).toBe(false);
    expect(await quiet().drainThenStop(1_000)).toBe(false);
  });

  // A pass's primary read cannot be cut short (stop() ends a pass only at its next read), so a close with no budget left
  // must not start one: PGLite's close would wait for that read past its own deadline.
  test('with no budget left it starts no pass: the relations it took stay owed (exit_cap) and it says it hit its bound', async () => {
    const dir = mkdtempSync(join(root, 'rec-'));
    const rec = new Reconciler({ dir, reads, rpc: (async () => ({})) as never });
    let runs = 0;
    (rec as unknown as { run: Reconciler['run'] }).run = (() => { runs++; return Promise.resolve({}); }) as never;
    rec.markDirty('timeline_entries');
    expect(await rec.drainThenStop(0)).toBe(true);
    expect(runs).toBe(0);
    expect(capRecords(dir).map((p) => p.unreconciled)).toEqual([['timeline_entries']]);
    expect((rec as unknown as { stopped: boolean }).stopped).toBe(true);
  });

  // The exit_cap record's id is new, so appending it must not read the pass log first: that read grows with the log, and
  // the close has no time for it. A log that can be appended to but not read (mode 0200) shows whether it was read: a
  // read throws, and the record is lost.
  test('the exit_cap record is appended without reading the pass log', async () => {
    if (process.getuid?.() === 0) return; // root reads a 0200 file, so the check cannot discriminate
    const dir = mkdtempSync(join(root, 'rec-'));
    mkdirSync(join(dir, 'reconcile'), { recursive: true });
    writeFileSync(passesPath(dir), JSON.stringify({ id: 'earlier', kind: 'full' }) + '\n', { mode: 0o600 });
    chmodSync(passesPath(dir), 0o200);
    const rec = new Reconciler({ dir, reads, rpc: (async () => ({})) as never });
    (rec as unknown as { run: Reconciler['run'] }).run = (() => Promise.resolve({})) as never;
    rec.markDirty('timeline_entries');
    try {
      expect(await rec.drainThenStop(0)).toBe(true);
    } finally {
      chmodSync(passesPath(dir), 0o600);
    }
    expect(capRecords(dir).map((p) => p.unreconciled)).toEqual([['timeline_entries']]);
  });

  // `fitReads` (a PGLite close): each read takes 350 ms, the bound is 1 s. The first read starts at 0 and the second at
  // 350 ms (350 + 350 + the margin fits); the third would start at 700 ms and end past the bound, so it is not started.
  // Without `fitReads` the third read starts, and the bound alone cannot end it.
  test('with fitReads a read that would end past the bound is not started: the drain says it hit its bound and names the owed relation', async () => {
    const drain = async (fitReads: boolean) => {
      const dir = mkdtempSync(join(root, 'rec-'));
      let started = 0;
      const slowReads = { read: async () => { started++; await sleep(350); return []; }, pauseMs: 0 } as never;
      const rec = new Reconciler({ dir, reads: slowReads, rpc: (async () => ({})) as never });
      const read = (rec as unknown as { read: (fn: unknown) => Promise<unknown> }).read;
      (rec as unknown as { run: Reconciler['run'] }).run = (() => (async () => { for (let i = 0; i < 5; i++) await read(() => []); return {}; })().catch(() => ({}))) as never;
      rec.markDirty('timeline_entries');
      const t0 = Date.now();
      const capped = await rec.drainThenStop(1_000, { fitReads });
      return { capped, took: Date.now() - t0, started, caps: capRecords(dir).map((p) => p.unreconciled) };
    };
    const fit = await drain(true);
    expect(fit).toMatchObject({ capped: true, started: 2, caps: [['timeline_entries']] });
    expect(fit.took).toBeLessThan(1_000);
    const unfit = await drain(false);
    expect(unfit).toMatchObject({ capped: true, started: 3, caps: [['timeline_entries']] });
  });

  test('with nothing dirty or scheduled it returns at once and runs no pass', async () => {
    const rec = quiet();
    let runs = 0;
    (rec as unknown as { run: Reconciler['run'] }).run = (() => { runs++; return Promise.resolve({}); }) as never;
    const started = Date.now();
    await rec.drainThenStop(5_000);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(runs).toBe(0);
    expect((rec as unknown as { stopped: boolean }).stopped).toBe(true);
  });
});
