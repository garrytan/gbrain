/**
 * Shadow follow, carrying a clean follower from one serving process to the next (follow-child.ts "Sealing", seal.ts),
 * without the Rust addon: the follow child against a fake store, and seal.ts against a fake read source. The settings
 * check also reads a real Rust store's settings when the addon is built (skipped without it).
 *
 * Protects: a short serve session that closed cleanly hands its obligations to the next one, and that next session is
 * valid only once its serving process confirms nobody else wrote. Every doubt leaves the watermark invalid until a full
 * pass: no seal, a seal rewritten or used twice, another seed, evidence epoch or state.json start, a seal without a
 * continuity, an invalidation line left after the seal (a lost write), a seal written while a line was unread, a
 * writer or coverage gap recorded after the mark, an unreadable mark or follower.json, a broken hook, a failed read.
 * Regression it catches: a restart trusted on its own word. The real-database path: test/e2e/shadow-serve-short-sessions.test.ts.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as fsm from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FollowChild, lostWriteRecorder, noteLostWrite, type FollowStore } from '../src/shadow/follow-child.ts';
import * as followChild from '../src/shadow/follow-child.ts';
import * as followStatus from '../src/shadow/follow-status.ts';
import { appendPass, buildFollowStatus, lagP99, readFollowerFile, readPasses } from '../src/shadow/follow-status.ts';
import type { ReadSource } from '../src/shadow/read-pool.ts';
import { ShadowFollower } from '../src/shadow/follower.ts';
import { Reconciler } from '../src/shadow/reconcile.ts';
import { confirmSeal as sealConfirm, quietSince as sealQuietSince, readBasis, sealMark as sealMarkWith } from '../src/shadow/seal.ts';
import { heldConfig, STORE_OPENED_CONFIG } from '../src/shadow/config-held.ts';
import { intervalDigest, rowDigest, sortKey } from '../src/shadow/follow-digest.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore, type RustStore } from '../src/core/rust-engine/store.ts';
import { mapStoreError } from '../src/core/rust-engine/store-errors.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { WRITER_HOOK_TRIGGER, writerHooksManifestPath } from '../src/shadow/writer-hooks.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const FOREIGN = 'follower-invalidations.jsonl';
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-follow-seal-')); dirs.push(d); return d; };

const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const STATE = { version: SHADOW_STATE_VERSION, enabled: true, started_at: 'state-start-1', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'postgres' } as ShadowState;
const RESULT = { upserted: 1, deleted: 0, skipped_older: 0, displaced: 0, dropped: 0, unmapped_columns: [], losses: {} };
const store = (): FollowStore => ({
  replaceRelationRows: async () => RESULT, replaceInterval: async () => RESULT, relationDigest: async () => ({ rows: 0, digest: '' }),
  relationEntries: async () => [], allocatorCheck: async () => [], holdOwnerOnly: async () => false, factFingerprints: async (texts) => texts.map(() => ({ fingerprint: 'a', fingerprint_v1: 'b' })),
  seedPlan: async () => ({ relations: [], carried: [], not_copied: [], gap_columns: [] }) as never,
  // A store that holds no settings: the commit compares them with the digest the serving process's check read (`NO_HELD`).
  brain: { listConfigKeys: async () => [], getConfigValues: async () => [], getAllConfig: async () => ({}) } as never,
});
/** The settings digest of a store that holds none: what a commit over the stand-in store hands back. */
const NO_HELD = heldConfig([]);
const rpc = (id: number, method: string, args: Record<string, unknown> = {}) => ({ t: 'rpc' as const, id, method, args });
const apply = (committed_at: number) => ({ t: 'apply' as const, seq: 1, committed_at, relation: 'pages', generation: 1, keys: [], rows: [{ fact: 'x' }], digests: [] });

interface Session { child: FollowChild; lines: Array<Record<string, unknown>>; ask: <T = Record<string, unknown>>(method: string, args?: Record<string, unknown>) => Promise<T> }
function session(dir: string, o: { clock?: () => number; epoch?: string | null; owner?: () => boolean; store?: FollowStore; onRustError?: (boundary: string, error: unknown) => void } = {}): Session {
  const lines: Array<Record<string, unknown>> = [];
  const child = new FollowChild({ dir, store: async () => o.store ?? store(), owner: o.owner ?? (() => true), writeControl: (l) => lines.push(JSON.parse(l)), now: o.clock ?? (() => 1_000), ...(o.epoch !== undefined ? { epochId: () => o.epoch! } : {}), ...(o.onRustError ? { onRustError: o.onRustError } : {}) });
  let id = 0;
  const ask = async <T,>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
    const n = ++id;
    child.handle(rpc(n, method, args));
    await child.close();
    const line = lines.find((l) => l.id === n) as { value: T };
    return line.value;
  };
  return { child, lines, ask };
}

/** A brain dir whose last owner session became valid and closed with a seal (`db_at` is the mark it was given). */
async function sealed(o: { epoch?: string | null; dbAt?: string | null; refused?: string; beforeSeal?: (s: Session, dir: string) => void | Promise<void> } = {}): Promise<{ dir: string; continuity: string }> {
  const dir = tmp();
  writeSeedRecord(dir, SEED);
  writeShadowState(dir, STATE);
  const s = session(dir, { clock: () => 1_000, epoch: o.epoch });
  expect(await s.ask('watermark', { valid: true, since: 1_500 })).toMatchObject({ valid: true });
  const continuity = (await s.ask<{ continuity: string }>('state')).continuity;
  expect(typeof continuity).toBe('string');
  await o.beforeSeal?.(s, dir);
  s.child.handle(o.refused ? { t: 'seal', db_at: null, refused: o.refused } as never : { t: 'seal', db_at: o.dbAt === undefined ? 'mark-1' : o.dbAt });
  await s.child.close();
  return { dir, continuity };
}

/** What status shows about the last seal decision (follower.json `seal_outcome`, status `follower.seal`). */
const sealShown = (dir: string) => buildFollowStatus(dir, STATE, new Date(5_000)).follower.seal ?? null;

type State = { valid: boolean; invalidated_reason: string | null; continuity: string | null; pending_seal: { db_at: string | null } | null };
const next = (dir: string, epoch?: string | null): Session => session(dir, { clock: () => 5_000, epoch });

/** Asserts the session took no seal: invalid for its own start, nothing to confirm, a continuity of its own. */
async function refused(s: Session, continuity: string, reason = 'follower_session_start'): Promise<void> {
  const st = await s.ask<State>('state');
  expect(st).toMatchObject({ valid: false, invalidated_reason: reason, pending_seal: null });
  expect(st.continuity).not.toBe(continuity);
  // Confirming anyway changes nothing.
  expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, confirmed: false });
}

describe('a sealed close', () => {
  test('the next session takes it over, stays invalid until its serving process confirms the mark, then is valid under the same continuity', async () => {
    const { dir, continuity } = await sealed();
    expect(readFollowerFile(dir)!.seal).toMatchObject({ version: 1, continuity, db_at: 'mark-1', state_started_at: 'state-start-1' });
    const s = next(dir);
    expect(await s.ask<State>('state')).toMatchObject({ valid: false, invalidated_reason: 'follower_session_start', continuity: null, pending_seal: { db_at: 'mark-1' } });
    expect(readFollowerFile(dir)!.seal).toBeUndefined(); // consumed at the start
    expect(sealShown(dir)).toMatchObject({ outcome: 'taken', reason: null });
    expect(await s.ask('confirmSeal', { db_at: 'other-mark', ok: true })).toMatchObject({ valid: false, confirmed: false }); // not this seal's mark
    // Two phases: the confirmation is held invalid until the commit the serving process sends after its second read.
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, invalidated_reason: 'seal_confirm_pending', confirmed: true });
    expect(await s.ask<State>('state')).toMatchObject({ valid: false, continuity: null, pending_seal: { db_at: 'mark-1' } });
    expect(await s.ask('commitSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: true }); // committed, still invalid until the finalize
    expect(await s.ask('finalizeSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: true, confirmed: true });
    expect(await s.ask<State>('state')).toMatchObject({ valid: true, continuity, pending_seal: null });
    expect(sealShown(dir)).toMatchObject({ outcome: 'confirmed', reason: null });
  });

  test('a seal carries the watermark, never a reconcile pass: no pass is appended and the newest clean full pass stays the one before', async () => {
    const finished = '2026-01-01T00:02:00.000Z';
    const { dir } = await sealed({ beforeSeal: (_s, d) => { appendPass(d, { id: 'p-1', kind: 'full', started_at: '2026-01-01T00:01:30.000Z', finished_at: finished, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0 }); } });
    const s = next(dir);
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, confirmed: true });
    expect(await s.ask('commitSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: true }); // committed, still invalid until the finalize
    expect(await s.ask('finalizeSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: true, confirmed: true });
    expect(readPasses(dir).map((p) => p.id)).toEqual(['p-1']);
    // Criterion 1's 24 h rule reads this time: carrying a seal over does not make the last pass any newer.
    expect(buildFollowStatus(dir, STATE, new Date('2026-01-03T00:00:00.000Z')).reconcile).toMatchObject({ consecutive_clean_full_passes: 1, last_clean_full_pass_at: finished });
  });

  test('an obligation the sealing session still held is carried over: confirmed, the next session is still invalid until a pass', async () => {
    const { dir } = await sealed({ beforeSeal: (s) => { s.child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'tags' }); } });
    const s = next(dir);
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, confirmed: true });
    expect(await s.ask('commitSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: true }); // committed, still invalid until the finalize
    expect(await s.ask('finalizeSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, invalidated_reason: 'relation_dirty', confirmed: true });
    expect(await s.ask('watermark', { valid: true, since: 6_000, relations: ['tags'] })).toMatchObject({ valid: true });
  });

  test('a relation-level write still waiting for its lag sample is carried over: the next session samples it from the original commit when a pass settles it', async () => {
    const { dir } = await sealed({ beforeSeal: (s) => { s.child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'tags', committed_at: 900 }); } });
    expect(readFollowerFile(dir)!.seal).toMatchObject({ dirty: { tags: 1_000 } });
    expect(readFollowerFile(dir)!.pending_lag).toEqual({ tags: { first: 900, n: 1 } });
    const s = next(dir);
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ confirmed: true });
    expect(await s.ask('commitSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: true }); // committed, still invalid until the finalize
    expect(await s.ask('finalizeSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: true });
    expect(readFollowerFile(dir)!.lag.epoch.reduce((a, b) => a + (b ?? 0), 0)).toBe(0); // not settled yet
    expect(await s.ask('watermark', { valid: true, since: 6_000, relations: ['tags'] })).toMatchObject({ valid: true });
    const lag = readFollowerFile(dir)!.lag.epoch;
    expect(lag.reduce((a, b) => a + (b ?? 0), 0)).toBe(1);
    expect(lagP99(lag)!).toBeGreaterThanOrEqual(5_000 - 900); // measured from the commit in the sealing session
  });

  test('a refused seal (PGLite) still carries the waiting lag samples: the next session samples them at its full pass, not at a pass for another relation', async () => {
    const { dir } = await sealed({ dbAt: null, beforeSeal: (s) => { s.child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'tags', committed_at: 900 }); } });
    const s = next(dir);
    expect(await s.ask<State>('state')).toMatchObject({ valid: false, pending_seal: null });
    const count = (): number => readFollowerFile(dir)!.lag.epoch.reduce((a, b) => a + (b ?? 0), 0);
    expect(await s.ask('watermark', { valid: true, since: 4_000, relations: ['pages'] })).toMatchObject({ valid: false });
    expect(count()).toBe(0); // the session's full obligation covers tags too: not settled yet
    expect(await s.ask('watermark', { valid: true, since: 6_000 })).toMatchObject({ valid: true });
    expect(count()).toBe(1);
    expect(lagP99(readFollowerFile(dir)!.lag.epoch)!).toBeGreaterThanOrEqual(5_000 - 900);
    expect(readFollowerFile(dir)!.pending_lag).toBeUndefined();
  });

  test('a child that starts as a client and is later promoted to store owner keeps the last owner\'s waiting lag samples and lag histogram: its first owner write does not erase them', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    writeShadowState(dir, STATE);
    let clock = 1_000;
    const a = session(dir, { clock: () => clock });
    expect(await a.ask('watermark', { valid: true, since: 1_500 })).toMatchObject({ valid: true });
    let promoted = false;
    const b = session(dir, { clock: () => clock, owner: () => promoted }); // a client: its start-time copy of follower.json predates what the owner writes below
    a.child.handle(apply(900)); // one applied write: one lag sample in the owner's histogram
    a.child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'tags', committed_at: 900 }); // one table-rechecked write still waiting for its pass
    await a.child.close();
    a.child.tick();
    const count = (): number => readFollowerFile(dir)!.lag.epoch.reduce((x, y) => x + (y ?? 0), 0);
    expect(readFollowerFile(dir)!.pending_lag).toEqual({ tags: { first: 900, n: 1 } });
    expect(count()).toBe(1);
    // The owner's process is gone; the client becomes the store owner and writes follower.json for the first time.
    promoted = true;
    clock = 6_000;
    b.child.tick();
    expect(readFollowerFile(dir)!.pending_lag).toEqual({ tags: { first: 900, n: 1 } });
    expect(count()).toBe(1);
    // The first full pass the new owner settles samples the waiting write from its commit, next to the old owner's sample.
    // That pass started after the promotion: a promoted owner holds a full obligation, as a new owner session does.
    await b.ask('watermark', { valid: true, since: 6_500 });
    expect(count()).toBe(2);
    expect(lagP99(readFollowerFile(dir)!.lag.epoch)!).toBeGreaterThanOrEqual(6_000 - 900);
    expect(readFollowerFile(dir)!.pending_lag).toBeUndefined();
  });

  test('waiting lag samples of another evidence epoch are dropped with that epoch\'s histogram', async () => {
    const { dir } = await sealed({ epoch: 'e-1', dbAt: null, beforeSeal: (s) => { s.child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'tags', committed_at: 900 }); } });
    expect(readFollowerFile(dir)!.pending_lag).toEqual({ tags: { first: 900, n: 1 } });
    const s = next(dir, 'e-2');
    expect(await s.ask('watermark', { valid: true, since: 6_000 })).toMatchObject({ valid: true });
    expect(readFollowerFile(dir)!.lag.epoch.reduce((a, b) => a + (b ?? 0), 0)).toBe(0);
    expect(readFollowerFile(dir)!.pending_lag).toBeUndefined();
  });

  test('taking a seal over writes the provisional invalid watermark in the same first write that consumes the seal: on disk before any call or close', async () => {
    const { dir } = await sealed();
    expect(readFollowerFile(dir)!.watermark.valid).toBe(true);
    next(dir); // constructed only: no call, no close (a process killed here leaves exactly this on disk)
    const disk = readFollowerFile(dir)!;
    expect(disk.seal).toBeUndefined();
    expect(disk.watermark).toMatchObject({ valid: false, invalidated_reason: 'follower_session_start' });
    expect(disk.seal_outcome).toMatchObject({ outcome: 'taken', reason: null });
    expect(buildFollowStatus(dir, STATE, new Date(5_500)).follower.coverage_watermark.valid).toBe(false);
  });

  test('a failed first write never freshens the valid file, and leaves a blocker so a later session cannot take the seal it could not remove', async () => {
    const { dir, continuity } = await sealed();
    const before = readFollowerFile(dir)!;
    let failed = 0;
    // Every write of the taking session fails (a full disk), then it dies before any other write.
    const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation(() => { failed++; throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
    try { next(dir); } finally { spy.mockRestore(); }
    expect(failed).toBe(2); // the injected failure fired: the consuming write, then the refusal's write
    const disk = readFollowerFile(dir)!;
    expect(disk.updated_at).toBe(before.updated_at); // not freshened
    expect(disk.seal).toBeDefined(); // the seal could not be removed
    // The session that failed died without another write; the next one must not take the seal over.
    const later = next(dir);
    expect(readFollowerFile(dir)!.seal_outcome).toMatchObject({ outcome: 'refused' });
    await refused(later, continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'invalidation_after_seal' });
  });

  for (const [what, event] of [['a watermark invalidation', { t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages' }], ['an apply', apply(900)]] as const) {
    test(`${what} right after the seal, at the same clock, removes the seal from disk before the next event: a process killed then leaves nothing to take`, async () => {
      const dir = tmp();
      writeSeedRecord(dir, SEED);
      writeShadowState(dir, STATE);
      const s = session(dir, { clock: () => 1_000 });
      expect(await s.ask('watermark', { valid: true, since: 1_500 })).toMatchObject({ valid: true });
      s.child.handle({ t: 'seal', db_at: 'mark-1' });
      await s.child.pending();
      expect(readFollowerFile(dir)!.seal).toBeDefined();
      s.child.handle(event as never);
      await s.child.pending(); // no close and no tick: the process dies here
      expect(readFollowerFile(dir)!.seal).toBeUndefined();
      const later = next(dir);
      expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'seal_revoked' });
      await refused(later, (await s.ask<{ continuity: string }>('state')).continuity);
    });
  }

  test('when removing the seal fails, a line in the invalidation file makes the seal stale: the next owner refuses it', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    writeShadowState(dir, STATE);
    const s = session(dir, { clock: () => 1_000 });
    expect(await s.ask('watermark', { valid: true, since: 1_500 })).toMatchObject({ valid: true });
    s.child.handle({ t: 'seal', db_at: 'mark-1' });
    await s.child.pending();
    let failed = 0;
    const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation(() => { failed++; throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
    try {
      s.child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages' });
      await s.child.pending(); // the process dies here, its writes failing
    } finally { spy.mockRestore(); }
    expect(failed).toBeGreaterThanOrEqual(1); // the injected failure fired
    expect(readFollowerFile(dir)!.seal).toBeDefined(); // still on disk
    const later = next(dir);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'invalidation_after_seal' });
    await refused(later, (await s.ask<{ continuity: string }>('state')).continuity);
  });

  test('unconfirmed, the session\'s own full obligation is settled only by a full pass that started after the session', async () => {
    const { dir } = await sealed();
    const s = next(dir);
    expect(await s.ask('watermark', { valid: true, since: 4_000 })).toMatchObject({ valid: false });
    expect(await s.ask('watermark', { valid: true, since: 6_000, relations: ['pages'] })).toMatchObject({ valid: false });
    expect(await s.ask('watermark', { valid: true, since: 6_000 })).toMatchObject({ valid: true });
  });

  /**
   * A seal written over an invalidation file that already holds one `seal_revoked` line (a blocker another start left,
   * which the sealing session read): its foreign size is that line's length. A later refusing or failed-take start whose
   * own blocker line has the same length (same clock, same pid) must not bring the file back to exactly that size when
   * its follower.json write fails, or the next owner takes the seal it refused.
   */
  async function sealedOverBlocker(): Promise<{ dir: string; continuity: string; foreign: number }> {
    const line = `${JSON.stringify({ at: 5_000, pid: process.pid, reason: 'seal_revoked' })}\n`;
    const { dir, continuity } = await sealed({
      beforeSeal: async (s, d) => {
        appendFileSync(join(d, FOREIGN), line);
        await s.ask('state'); // the session reads the line, then a full pass after its lease makes it valid again
        expect(await s.ask('watermark', { valid: true, since: 7_000 })).toMatchObject({ valid: true });
      },
    });
    const seal = readFollowerFile(dir)!.seal!;
    expect(seal.watermark.valid).toBe(true); // valid coverage, sealed
    const foreign = seal.foreign_size;
    expect(foreign).toBe(Buffer.byteLength(line)); // sealed over the earlier blocker line, read before the seal
    return { dir, continuity, foreign };
  }
  const failingWrites = (): { restore: () => void; count: () => number } => {
    let failed = 0;
    const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation(() => { failed++; throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
    return { restore: () => spy.mockRestore(), count: () => failed };
  };

  test('a refusal whose write fails keeps the seal untakeable even when the file already held a same-length blocker line', async () => {
    const { dir, continuity, foreign } = await sealedOverBlocker();
    appendFileSync(join(dir, FOREIGN), `${JSON.stringify({ at: 5_500, pid: 1, reason: 'other' })}\n`); // a write after the seal
    const writes = failingWrites();
    try { next(dir); } finally { writes.restore(); } // refuses, its write fails, it dies before any other write
    expect(writes.count()).toBe(1); // the injected failure fired on the refusal's write
    expect(readFollowerFile(dir)!.seal).toBeDefined(); // the seal could not be removed
    const size = statSync(join(dir, FOREIGN)).size;
    const later = next(dir);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'invalidation_after_seal' });
    await refused(later, continuity);
    expect(size).not.toBe(foreign); // the cause: the blocker brought the file back to the sealed size
  });

  test('a failed take keeps the seal untakeable even when the file already held a same-length blocker line', async () => {
    const { dir, continuity, foreign } = await sealedOverBlocker();
    const writes = failingWrites();
    try { next(dir); } finally { writes.restore(); } // the consuming write fails, then the refusal's write
    expect(writes.count()).toBe(2);
    expect(readFollowerFile(dir)!.seal).toBeDefined();
    const size = statSync(join(dir, FOREIGN)).size;
    const later = next(dir);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'invalidation_after_seal' });
    await refused(later, continuity);
    expect(size).not.toBe(foreign); // the cause: the blocker brought the file back to the sealed size
  });

  test('a refusal whose write succeeds still clears the old invalidation lines', async () => {
    const { dir } = await sealedOverBlocker();
    appendFileSync(join(dir, FOREIGN), `${JSON.stringify({ at: 5_500, pid: 1, reason: 'other' })}\n`);
    const s = next(dir);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'invalidation_after_seal' });
    expect(readFollowerFile(dir)!.seal).toBeUndefined();
    const left = readFileSync(join(dir, FOREIGN), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { reason: string });
    expect(left.filter((l) => l.reason !== 'seal_revoked')).toEqual([]); // the lines before this session are gone
    // Its own blocker line is not read back as a foreign write: a full pass after the earlier line's lease makes it valid.
    expect(await s.ask('watermark', { valid: true, since: 7_000 })).toMatchObject({ valid: true });
  });

  test('a seal is used once: the session after the one that took it starts invalid', async () => {
    const { dir, continuity } = await sealed();
    const s = next(dir);
    await s.ask('state');
    await refused(next(dir), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'no_seal' });
  });

  test('anything after the seal voids it (an apply, an invalidation, a reconcile call)', async () => {
    for (const after of [apply(1_200), { t: 'watermark' as const, valid: false as const, reason: 'x' }, rpc(99, 'state')]) {
      const dir = tmp();
      writeSeedRecord(dir, SEED);
      writeShadowState(dir, STATE);
      const s = session(dir);
      await s.ask('watermark', { valid: true, since: 1_500 });
      const continuity = (await s.ask<{ continuity: string }>('state')).continuity;
      s.child.handle({ t: 'seal', db_at: 'mark-1' });
      s.child.handle(after);
      await s.child.close();
      expect(readFollowerFile(dir)!.seal).toBeUndefined();
      await refused(next(dir), continuity, after.t === 'watermark' ? 'x' : 'follower_session_start'); // the first reason stays
    }
  });
});

describe('every doubt about a seal leaves the watermark invalid', () => {
  test('PGLite: a seal with no database mark (what a PGLite close wrote) is never taken over, with the reason shown', async () => {
    const { dir, continuity } = await sealed({ dbAt: null });
    await refused(next(dir), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'pglite_no_db_continuity' });
  });

  test('a close the serving process would not seal records why, and the next session shows that reason', async () => {
    const { dir, continuity } = await sealed({ refused: 'other_writer_open' });
    expect(readFollowerFile(dir)!.seal).toBeUndefined();
    expect(sealShown(dir)).toMatchObject({ outcome: 'not_sealed', reason: 'other_writer_open' });
    await refused(next(dir), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'other_writer_open' });
  });

  test('missing seal', async () => {
    const { dir, continuity } = await sealed();
    const file = readFollowerFile(dir)!;
    delete file.seal;
    writeFileSync(join(dir, 'follower.json'), JSON.stringify(file));
    await refused(next(dir), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'no_seal' });
  });

  test('follower.json written again after the seal (seal.at is not updated_at)', async () => {
    const { dir, continuity } = await sealed();
    const file = readFollowerFile(dir)!;
    file.updated_at = new Date(9_000).toISOString();
    writeFileSync(join(dir, 'follower.json'), JSON.stringify(file));
    await refused(next(dir), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'seal_rewritten' });
  });

  test('wrong evidence epoch', async () => {
    const { dir, continuity } = await sealed({ epoch: 'epoch-1' });
    await refused(next(dir, 'epoch-2'), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'evidence_epoch_changed' });
  });

  test('wrong seed: another seed is not this follower at all', async () => {
    const { dir, continuity } = await sealed();
    writeSeedRecord(dir, { ...SEED, seed_id: 'seed-2' } as SeedRecord);
    await refused(next(dir), continuity, 'not_reconciled');
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'follower_state_reset' });
  });

  test('state.json restarted since the seal', async () => {
    const { dir, continuity } = await sealed();
    writeShadowState(dir, { ...STATE, started_at: 'state-start-2' });
    await refused(next(dir), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'shadow_restarted' });
  });

  test('shadow disabled since the seal', async () => {
    const { dir, continuity } = await sealed();
    writeShadowState(dir, { ...STATE, enabled: false });
    await refused(next(dir), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'shadow_disabled' });
  });

  test('wrong continuity: a seal that names none', async () => {
    const { dir, continuity } = await sealed();
    const file = readFollowerFile(dir)!;
    file.seal!.continuity = '';
    writeFileSync(join(dir, 'follower.json'), JSON.stringify(file));
    await refused(next(dir), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'seal_no_continuity' });
  });

  test('dropped write: a line left in follower-invalidations.jsonl after the seal', async () => {
    const { dir, continuity } = await sealed();
    noteLostWrite(dir, 'published_after_close', 2_000);
    await refused(next(dir), continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'invalidation_after_seal' });
  });

  test('dropped write: a line left before the seal is carried as a full obligation, and no seal is written when the file cannot be read', async () => {
    const { dir } = await sealed({ beforeSeal: (_s, d) => { noteLostWrite(d, 'apply_shed', 1_100); } });
    const s = next(dir);
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, confirmed: true });
    const { dir: dir2 } = await sealed({ beforeSeal: (_s, d) => { rmSync(join(d, 'follower-invalidations.jsonl'), { force: true }); mkdirSync(join(d, 'follower-invalidations.jsonl')); } });
    expect(readFollowerFile(dir2)!.seal).toBeUndefined();
    expect(sealShown(dir2)).toMatchObject({ outcome: 'not_sealed', reason: 'invalidation_unread' });
  });

  test('unknown writer: the serving process refuses the mark; the obligation stays and the continuity changes', async () => {
    const { dir, continuity } = await sealed();
    const s = next(dir);
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: false, reason: 'writer_evidence_changed' })).toMatchObject({ valid: false, confirmed: false });
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'writer_evidence_changed' });
    const st = await s.ask<State>('state');
    expect(st).toMatchObject({ valid: false, pending_seal: null });
    expect(st.continuity).not.toBe(continuity);
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, confirmed: false }); // no second try
  });

  test('parse error: an unreadable follower.json starts over', async () => {
    const { dir, continuity } = await sealed();
    writeFileSync(join(dir, 'follower.json'), readFileSync(join(dir, 'follower.json'), 'utf8').slice(0, 40));
    await refused(next(dir), continuity, 'not_reconciled');
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'follower_state_reset' });
  });
});

/**
 * A close refused because the store's settings differ from the database's is a difference no write record names: no
 * apply or invalidation line will repair it. The watermark goes invalid at that close, so readiness, which reads the
 * stored watermark while no serving process runs, shows the follower behind at once instead of after the next start.
 * Any other refusal keeps the watermark it had: those name writes the next session's full pass owes, not a difference.
 * Regression it catches: an engine swap decided between a config_differs close and the next start read a valid watermark.
 */
describe('a close refused because the settings differ', () => {
  test('leaves the coverage watermark invalid (config_differs) and status shows the follower behind', async () => {
    const { dir } = await sealed({ refused: 'config_differs' });
    expect(readFollowerFile(dir)!.seal).toBeUndefined();
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: false, through: null, invalidated_reason: 'config_differs' });
    expect(buildFollowStatus(dir, STATE, new Date(5_000)).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'config_differs' });
    expect(sealShown(dir)).toMatchObject({ outcome: 'not_sealed', reason: 'config_differs' });
  });

  // A store that could not list its settings did not show they are equal: the same as settings that differ, never a
  // failed read that keeps the watermark (readiness would stay green on a store nobody could read).
  test('settings the store could not list (config_unreadable) also leave the watermark invalid', async () => {
    const { dir } = await sealed({ refused: 'config_unreadable' });
    expect(readFollowerFile(dir)!.seal).toBeUndefined();
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: false, through: null, invalidated_reason: 'config_unreadable' });
    expect(buildFollowStatus(dir, STATE, new Date(5_000)).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'config_unreadable' });
    expect(sealShown(dir)).toMatchObject({ outcome: 'not_sealed', reason: 'config_unreadable' });
  });

  test('control: a close refused for another reason keeps the watermark it had', async () => {
    const { dir } = await sealed({ refused: 'writes_since_verified' });
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: true });
    expect(sealShown(dir)).toMatchObject({ outcome: 'not_sealed', reason: 'writes_since_verified' });
  });
});

/**
 * The refusal reaches the stored watermark by one of two writes that can each be lost: the seal line on its way to the
 * child, and the child's write of follower.json. Either loss used to leave the last valid watermark on disk, so readiness
 * read a valid follower over settings that differ. The serving process now leaves an invalidation line first, and the
 * child leaves one when its write fails; status shows the watermark invalid while follower.json has not read a line
 * the invalidation file holds (`foreign_offset`).
 */
describe('a settings refusal that does not reach follower.json', () => {
  const status = (dir: string) => buildFollowStatus(dir, STATE, new Date(5_000)).follower.coverage_watermark;

  test('a child that cannot write follower.json after a config_differs refusal still leaves status invalid', async () => {
    let failed = 0;
    let spy: { mockRestore: () => void } | null = null;
    const { dir } = await sealed({ refused: 'config_differs', beforeSeal: () => {
      spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation(() => { failed++; throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
    } });
    (spy as { mockRestore: () => void } | null)?.mockRestore();
    expect(failed).toBeGreaterThan(0);
    // The file on disk is still the valid one the session wrote before the refusal.
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: true });
    expect(status(dir)).toMatchObject({ valid: false, through: null, invalidated_reason: 'invalidation_unread' });
  });

  test('an invalidation line follower.json has not read shows the watermark invalid', async () => {
    const { dir } = await sealed({ refused: 'writes_since_verified' });
    expect(status(dir)).toMatchObject({ valid: true });
    noteLostWrite(dir, 'config_differs');
    expect(status(dir)).toMatchObject({ valid: false, through: null, invalidated_reason: 'invalidation_unread' });
  });

  test('a follower.json that records no read point counts any line as unread (written before the field)', async () => {
    const { dir } = await sealed({ refused: 'writes_since_verified' });
    const file = readFollowerFile(dir)!;
    expect(file.foreign_offset).toBe(0);
    delete file.foreign_offset;
    followStatus.writeFollowerFile(dir, file);
    expect(status(dir)).toMatchObject({ valid: true }); // an empty invalidation file: nothing unread
    noteLostWrite(dir, 'closing');
    expect(status(dir)).toMatchObject({ valid: false, invalidated_reason: 'invalidation_unread' });
  });

  test('the next owner keeps the unread line until its own invalid follower.json is on disk (a failed start write)', async () => {
    const failing = () => spyOn(followStatus, 'writeFollowerFile').mockImplementation(() => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
    let spy: { mockRestore: () => void } | null = null;
    const { dir } = await sealed({ refused: 'config_differs', beforeSeal: () => { spy = failing(); } });
    (spy as { mockRestore: () => void } | null)?.mockRestore();
    // On disk: the valid, seal-free follower.json and the line that is its only veto.
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: true });
    const lines = readFileSync(join(dir, FOREIGN), 'utf8');
    expect(lines).toContain('config_differs');
    const start = failing();
    try {
      const s = next(dir);
      await s.ask('state');
    } finally { start.mockRestore(); }
    expect(readFileSync(join(dir, FOREIGN), 'utf8')).toBe(lines);
    expect(status(dir)).toMatchObject({ valid: false, through: null, invalidated_reason: 'invalidation_unread' });
  });

  test('a line read while a seal is held is never written as taken in beside a valid watermark (later writes fail)', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    writeShadowState(dir, STATE);
    const s = session(dir, { clock: () => 1_000 });
    expect(await s.ask('watermark', { valid: true, since: 1_500 })).toMatchObject({ valid: true });
    s.child.handle({ t: 'seal', db_at: 'mark-1' });
    await s.child.close();
    expect(readFollowerFile(dir)!.seal).toBeDefined();
    // The seal-removal write goes through; every write after it fails.
    const real = followStatus.writeFollowerFile;
    let calls = 0;
    const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation(((...args: Parameters<typeof real>) => {
      if (++calls > 1) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      return real(...args);
    }) as never);
    try {
      noteLostWrite(dir, 'closing');
      s.child.tick(); // the periodic tick: the first thing to read the line is what removes the seal
    } finally { spy.mockRestore(); }
    expect(calls).toBeGreaterThan(0);
    expect(readFollowerFile(dir)!.seal).toBeUndefined();
    expect(status(dir)).toMatchObject({ valid: false, through: null });
  });

  /** Runs `between` once, when status opens the invalidation file: what another process does between status's two reads. */
  function betweenReads(dir: string, between: () => void): { mockRestore: () => void } {
    const real = fsm.openSync;
    let armed = true;
    return spyOn(fsm, 'openSync').mockImplementation(((path: unknown, ...rest: unknown[]) => {
      if (armed && String(path) === join(dir, FOREIGN)) { armed = false; between(); }
      return (real as (...a: unknown[]) => unknown)(path, ...rest);
    }) as never);
  }

  test('a status read that saw the old valid follower.json does not pair it with the file a next owner just emptied', async () => {
    const failing = () => spyOn(followStatus, 'writeFollowerFile').mockImplementation(() => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
    let spy: { mockRestore: () => void } | null = null;
    const { dir } = await sealed({ refused: 'config_differs', beforeSeal: () => { spy = failing(); } });
    (spy as { mockRestore: () => void } | null)?.mockRestore();
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: true });
    // Between status's read of follower.json and its read of the invalidation file, a next owner starts: it writes
    // its invalid follower.json and then empties the file.
    const race = betweenReads(dir, () => {
      const old = readFollowerFile(dir)!;
      followStatus.writeFollowerFile(dir, { ...old, updated_at: new Date(5_000).toISOString(), watermark: { valid: false, through: null, invalidated_reason: 'follower_session_start' }, foreign_offset: 0 });
      writeFileSync(join(dir, FOREIGN), '');
    });
    try {
      expect(status(dir)).toMatchObject({ valid: false, through: null });
    } finally { race.mockRestore(); }
  });

  test('control: a rewrite of follower.json that keeps it valid between the two reads still shows it valid', async () => {
    const { dir } = await sealed({ refused: 'writes_since_verified' });
    expect(status(dir)).toMatchObject({ valid: true });
    const race = betweenReads(dir, () => {
      const old = readFollowerFile(dir)!;
      followStatus.writeFollowerFile(dir, { ...old, updated_at: new Date(4_000).toISOString() });
    });
    try {
      expect(status(dir)).toMatchObject({ valid: true });
    } finally { race.mockRestore(); }
  });

  test('an invalidation file that exists but cannot be read shows the watermark invalid, whatever its size', async () => {
    const { dir } = await sealed({ refused: 'writes_since_verified' });
    const path = join(dir, FOREIGN);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).size).toBe(readFollowerFile(dir)!.foreign_offset!);
    expect(status(dir)).toMatchObject({ valid: true });
    chmodSync(path, 0o000);
    try {
      expect(status(dir)).toMatchObject({ valid: false, through: null, invalidated_reason: 'invalidation_unread' });
    } finally { chmodSync(path, 0o600); }
  });
});

/**
 * The seal also compares the brain's `config` rows with the rows the copy was told and the settings the store holds.
 * These sources hold no settings, so the stand-in answers the digest of no rows to both, and the existing cases keep
 * their meaning.
 */
const noSettings = (async (method: string, args?: { relation?: string }) => {
  if (method === 'relationDigest' && args?.relation === 'config') return { rows: 0, digest: intervalDigest([]).toString('hex') };
  if (method !== 'configHeld') throw new Error(`unexpected rpc: ${method}`);
  return heldConfig([]);
}) as never;
type SealArgs<F extends (d: never, t: string | null) => unknown> = Omit<Parameters<F>[0], 'rpc'> & { rpc?: unknown };
const sealMark = (d: SealArgs<typeof sealMarkWith>, token: string | null) => sealMarkWith({ rpc: noSettings, ...d } as never, token);
/**
 * `confirmSeal` asks the child for the copy's settings digest inside each check read. The calls these cases pin are the
 * ones about the seal itself, so that question is answered here and never reaches (or is counted by) their rpc.
 */
const confirmSeal = (d: Parameters<typeof sealConfirm>[0]) => sealConfirm({ ...d, rpc: ((method: string, args?: { relation?: string }, ms?: number) => (method === 'configHeld' || (method === 'relationDigest' && args?.relation === 'config') ? (noSettings as never as (m: string, a?: unknown) => Promise<unknown>)(method, args) : (d.rpc as never as (m: string, a?: unknown, t?: number) => Promise<unknown>)(method, args, ms))) as never });
const quietSince = (d: SealArgs<typeof sealQuietSince>, token: string | null) => sealQuietSince({ rpc: noSettings, ...d } as never, token);

type Rows = Record<string, unknown>;
interface FakeOptions { config?: Array<[key: string, value: string]>; facts?: Rows | null; act?: Rows | null; rels?: Rows[]; uncovered?: number; tables?: string[]; hooked?: string[]; fail?: boolean; failFrom?: number; hang?: boolean; named?: number[] }
/**
 * A fake Postgres read source: answers the seal's queries by what they ask (server facts, activity, relations), the
 * writer evidence read (five parameters) with `uncovered` roles, and the hook catalog with `hooked` of `tables`.
 * `failFrom` makes every read from that many reads on fail. Each check is two reads (the check, then its own settings
 * read, opened after the activity read), so 2 is the second check of a confirmation.
 */
function fakeReads(o: FakeOptions = {}): ReadSource & { sql: string[]; activityParams: unknown[][] } {
  const sql: string[] = [];
  const activityParams: unknown[][] = [];
  let reads = 0;
  const tables = o.tables ?? ['pages', 'tags'];
  const tx = {
    executeRaw: async (q: string, params: unknown[]) => params?.[0] === 'config'
      ? [{ name: 'key', type: 'text', category: 'S', collatable: true, generated: false }, { name: 'value', type: 'text', category: 'S', collatable: true, generated: false }] // the settings table's columns
      : q.includes('FROM "config"') ? (o.config ?? []).map(([key, value]) => ({ k0: key, c0: key, c1: value })) // the settings rows (none unless given)
      : params?.length === 5
      ? [{ hosts: 0, unresolved: 0, gaps: 0, unhooked: 0, uncovered_roles: o.uncovered ?? 0, legacy_write_writers: 0 }]
      : (params?.[0] === WRITER_HOOK_TRIGGER ? (o.hooked ?? tables) : tables).map((name) => ({ name })),
  };
  const answer = (q: string, p: unknown[] = []): Rows[] => {
    if (q.startsWith('SET') || q.includes('pg_stat_clear_snapshot')) return [];
    // The activity read also names server_version_num (the SET ROLE reach is version dependent), so it is matched first.
    if (q.includes('pg_prepared_xacts')) activityParams.push(p);
    if (q.includes('pg_prepared_xacts')) return o.act === null ? [] : [{ ...ACTIVITY, ...o.act }];
    if (q.includes('server_version_num')) return o.facts === null ? [] : [{ ...FACTS, ...o.facts }];
    if (q.includes('pg_stat_user_tables')) return o.rels ?? RELS;
    if (q.includes('/* own backends */')) return (o.named ?? []).map((pid) => ({ pid }));
    if (q.includes('engine_writer_coverage_gaps')) return o.act === null ? [] : [{ gaps: ACTIVITY.gaps, gaps_max: ACTIVITY.gaps_max, ...(o.act ? { gaps: o.act.gaps ?? ACTIVITY.gaps, gaps_max: o.act.gaps_max ?? ACTIVITY.gaps_max } : {}) }]; // the basis's gap read
    throw new Error(`unexpected query: ${q.slice(0, 40)}`);
  };
  return {
    sql, activityParams, pauseMs: 0, close: async () => undefined,
    read: async <T,>(fn: (tx: never, query: (q: string, p?: unknown[]) => Promise<Rows[]>) => Promise<T>): Promise<T> => {
      const n = reads++;
      if (o.fail || (o.failFrom !== undefined && n >= o.failFrom)) throw new Error('connection refused');
      if (o.hang) return new Promise<T>(() => undefined);
      return fn(tx as never, async (q, p) => { sql.push(q); return answer(q, p); });
    },
  } as never;
}
const FACTS = { version: 160016, track_counts: 'on', counts_role_off: false, app: 'gbrain-1-abc', stats_reset: '1700000000.5', postmaster: '1700000000.25' };
const ACTIVITY = { writing: 0, prepared: 0, live: 0, recent: 0, unseen: 0, gaps: 0, gaps_max: '' };
const rel = (name: string, o: Rows = {}): Rows => ({ name, oid: '16400', relfilenode: '16400', ins: '5', upd: '1', del: '0', ...o });
const RELS = [rel('pages'), rel('page_projection_jobs', { oid: '16500', relfilenode: '16500', ins: '0', upd: '0' })];
const MARK = { v: 3, app: 'gbrain-1-abc', stats_reset: '1700000000.5', postmaster: '1700000000.25', rels: { pages: { oid: '16400', relfilenode: '16400', ins: '5', upd: '1', del: '0' }, old_table: null, page_projection_jobs: { oid: '16500', relfilenode: '16500', ins: '0', upd: '0', del: '0' } }, gaps: 0, gaps_max: '' };
const mark = JSON.stringify(MARK);
const withRels = (rels: Record<string, unknown>): string => JSON.stringify({ ...MARK, rels: { ...MARK.rels, ...rels } });
/** A brain dir with the writer hooks installed and a seed that copied `pages` (and knew `old_table` as absent). */
function hooked(): string {
  const dir = tmp();
  writeFileSync(writerHooksManifestPath(dir), JSON.stringify({ version: 1, state: 'installed', at: 'x', tables: ['pages', 'tags'] }));
  const relation = { rows_read: 0, imported: 0, skipped: 0, dropped: 0, unmapped_columns: [] };
  writeSeedRecord(dir, { ...SEED, relations: { pages: relation, old_table: { ...relation, absent: true } } } as unknown as SeedRecord);
  return dir;
}

describe('seal.ts: the primary\'s change token', () => {
  test('PGLite never takes a seal over: no mark is written and nothing is quiet, named pglite_no_db_continuity (no proof the database was untouched between sessions)', async () => {
    const dir = tmp();
    expect(await sealMark({ dir, reads: fakeReads(), postgres: false }, mark)).toEqual({ refused: 'pglite_no_db_continuity' });
    expect(await readBasis({ dir, reads: fakeReads(), postgres: false })).toBeNull();
    expect(await quietSince({ dir, reads: fakeReads(), postgres: false }, null)).toEqual({ ok: false, reason: 'pglite_no_db_continuity' });
  });

  test('a mark is the versioned token of the statistics epoch and the copied relations (seed.json and page_projection_jobs), read with row security off as the basis; the seal writes that basis itself, and the same token later is quiet', async () => {
    const dir = hooked();
    const basisReads = fakeReads();
    const basis = await readBasis({ dir, reads: basisReads, postgres: true });
    expect(JSON.parse(basis!)).toEqual(MARK);
    expect(basisReads.sql[0]).toBe('SET LOCAL row_security = off');
    const reads = fakeReads();
    const sealedMark = await sealMark({ dir, reads, postgres: true }, basis);
    expect(sealedMark).toEqual({ token: basis! }); // the basis as it was read, never a fresh reading
    expect(reads.sql[0]).toBe('SET LOCAL row_security = off');
    const since = fakeReads();
    expect(await quietSince({ dir, reads: since, postgres: true }, (sealedMark as { token: string }).token)).toEqual({ ok: true });
    expect(since.sql[0]).toBe('SET LOCAL row_security = off');
  });

  test('no mark for any doubt, each with its reason: the server or its counters, who is writing or connected, a copied relation gone, a role that cannot record, the hooks, the seed, the read', async () => {
    const dir = hooked();
    const refusedFor = (o: FakeOptions) => sealMark({ dir, reads: fakeReads(o), postgres: true }, mark);
    expect(await refusedFor({ facts: { version: 140012 } })).toEqual({ refused: 'postgres_version_old' });
    expect(await refusedFor({ facts: { track_counts: 'off' } })).toEqual({ refused: 'track_counts_off' });
    expect(await refusedFor({ facts: { counts_role_off: true } })).toEqual({ refused: 'track_counts_off' });
    expect(await refusedFor({ act: { writing: 1 } })).toEqual({ refused: 'other_writer_open' });
    expect(await refusedFor({ act: { prepared: 1 } })).toEqual({ refused: 'prepared_transaction' });
    expect(await refusedFor({ act: { live: 1 } })).toEqual({ refused: 'other_writer_live' });
    expect(await refusedFor({ act: { recent: 1 } })).toEqual({ refused: 'other_backend_recent' });
    expect(await refusedFor({ act: { unseen: 1 } })).toEqual({ refused: 'other_backend_unseen' });
    expect(await refusedFor({ rels: [] })).toEqual({ refused: 'relation_missing' }); // pages was copied
    expect(await refusedFor({ uncovered: 1 })).toEqual({ refused: 'uncovered_writer_role' });
    expect(await refusedFor({ facts: null })).toEqual({ refused: 'mark_unreadable' });
    expect(await refusedFor({ act: { gaps: 'x' } })).toEqual({ refused: 'mark_unreadable' });
    expect(await sealMark({ dir: tmp(), reads: fakeReads(), postgres: true }, mark)).toEqual({ refused: 'hooks_not_installed' });
    const noSeed = tmp();
    writeFileSync(writerHooksManifestPath(noSeed), JSON.stringify({ version: 1, state: 'installed', at: 'x', tables: ['pages'] }));
    expect(await sealMark({ dir: noSeed, reads: fakeReads(), postgres: true }, mark)).toEqual({ refused: 'seed_unreadable' });
    expect(await refusedFor({ fail: true })).toEqual({ refused: 'read_failed' });
    expect(await refusedFor({ hang: true })).toEqual({ refused: 'read_timeout' });
    // The strict basis: no verified point, a basis of another shape (the previous version's too), or any counter moved
    // since it, refuses; a fresh reading is never sealed in its place.
    expect(await sealMark({ dir, reads: fakeReads(), postgres: true }, null)).toEqual({ refused: 'no_verified_mark' });
    expect(await sealMark({ dir, reads: fakeReads(), postgres: true }, JSON.stringify({ ...MARK, v: 2 }))).toEqual({ refused: 'mark_unreadable' });
    expect(await sealMark({ dir, reads: fakeReads(), postgres: true }, 'not json')).toEqual({ refused: 'mark_unreadable' });
    for (const moved of [{ ins: '6' }, { upd: '2' }, { del: '1' }]) expect(await refusedFor({ rels: [rel('pages', moved), RELS[1]!] })).toEqual({ refused: 'writes_since_verified' });
    expect(await refusedFor({ act: { gaps: 1 } })).toEqual({ refused: 'coverage_gap' });
    // The basis is not read where a seal could not be: hooks not installed, no seed, counters not kept, a read that fails or hangs.
    expect(await readBasis({ dir: tmp(), reads: fakeReads(), postgres: true })).toBeNull();
    expect(await readBasis({ dir: noSeed, reads: fakeReads(), postgres: true })).toBeNull();
    expect(await readBasis({ dir, reads: fakeReads({ facts: { track_counts: 'off' } }), postgres: true })).toBeNull();
    expect(await readBasis({ dir, reads: fakeReads({ rels: [] }), postgres: true })).toBeNull(); // a copied relation gone
    expect(await readBasis({ dir, reads: fakeReads({ fail: true }), postgres: true })).toBeNull();
    expect(await readBasis({ dir, reads: fakeReads({ hang: true }), postgres: true })).toBeNull();
  });

  /**
   * A primary whose pool driver reports these backend pids (the vendored driver's `backend_pids`): one list for every
   * read, or one list per read in order (the last repeats). `missing`: a driver without the accessor. Counts the reads.
   */
  const fakePrimary = (pids: number[] | number[][], o: { missing?: boolean } = {}) => {
    const state = { reads: 0 };
    const lists = Array.isArray(pids[0]) ? (pids as number[][]) : [pids as number[]];
    const sql = o.missing ? {} : { get backend_pids() { const at = Math.min(state.reads++, lists.length - 1); return [...lists[at]!]; } };
    return { primary: { sql } as never, state };
  };

  test('no connection is left out by its name: only pool connections proven the sealing process\'s own (their pid held by its driver, before and after the read) are, the open-write check only at the seal', async () => {
    const dir = hooked();
    // No primary to prove anything with: nothing is left out, whatever the connections are called.
    const atSeal = fakeReads({ named: [41, 42] });
    await sealMark({ dir, reads: atSeal, postgres: true }, mark);
    expect(atSeal.activityParams.map((p) => p.slice(0, 2))).toEqual([[[], []]]);
    expect(atSeal.activityParams[0]![2]).toContain('page_projection_jobs'); // the relations whose writers are waited on
    const atCheck = fakeReads({ facts: { app: 'gbrain-2-def' }, named: [41] });
    await quietSince({ dir, reads: atCheck, postgres: true }, mark);
    expect(atCheck.activityParams.map((p) => p.slice(0, 2))).toEqual([[[], []]]); // the previous sealing process's name leaves nothing out either
    // A primary whose pool connections are 41, 42 and 43 (43 does not carry the name the read sees): 41 and 42 are proven,
    // whatever they are doing (idle, busy or held reserved elsewhere), and the pool is read again after the activity read.
    const own = fakePrimary([42, 41, 43]);
    const proven = fakeReads({ named: [41, 42] });
    expect(await sealMark({ dir, reads: proven, postgres: true, primary: own.primary }, mark)).toHaveProperty('token');
    expect(proven.activityParams.map((p) => p.slice(0, 2))).toEqual([[[41, 42], [41, 42]]]);
    expect(own.state.reads).toBe(2);
    const checked = fakePrimary([41]);
    const atCheck2 = fakeReads({ named: [41] });
    expect(await quietSince({ dir, reads: atCheck2, postgres: true, primary: checked.primary }, mark)).toEqual({ ok: true });
    expect(atCheck2.activityParams.map((p) => p.slice(0, 2))).toEqual([[[], [41]]]); // at the check an open write is never left out
    // A named connection that is not ours (another client set the name): its pid is not the pool's, so it is judged on
    // its state like anyone else.
    const stranger = fakePrimary([41, 77]);
    const judged = fakeReads({ named: [41, 99] });
    await sealMark({ dir, reads: judged, postgres: true, primary: stranger.primary }, mark);
    expect(judged.activityParams.map((p) => p.slice(0, 2))).toEqual([[[41], [41]]]);
    // No connection carries the name: the pool is not read at all.
    const unnamed = fakePrimary([41]);
    expect(await sealMark({ dir, reads: fakeReads({ named: [] }), postgres: true, primary: unnamed.primary }, mark)).toHaveProperty('token');
    expect(unnamed.state.reads).toBe(0);
    // Proving fails: a driver that reports no pids, or a proven connection gone from the pool by the end of the read (its
    // pid may be a new backend's now). Refused, never read as quiet.
    expect(await sealMark({ dir, reads: fakeReads({ named: [41] }), postgres: true, primary: fakePrimary([], { missing: true }).primary }, mark)).toEqual({ refused: 'own_backends_unproven' });
    expect(await quietSince({ dir, reads: fakeReads({ named: [41] }), postgres: true, primary: fakePrimary([], { missing: true }).primary }, mark)).toEqual({ ok: false, reason: 'own_backends_unproven' });
    expect(await sealMark({ dir, reads: fakeReads({ named: [41, 42] }), postgres: true, primary: fakePrimary([[41, 42], [42]]).primary }, mark)).toEqual({ refused: 'own_backends_unproven' });
    expect(await quietSince({ dir, reads: fakeReads({ named: [41] }), postgres: true, primary: fakePrimary([[41], []]).primary }, mark)).toEqual({ ok: false, reason: 'own_backends_unproven' });
    // A stranger that leaves during the read changes nothing: only proven pids must still be the pool's.
    expect(await sealMark({ dir, reads: fakeReads({ named: [41, 99] }), postgres: true, primary: fakePrimary([[41, 77], [41]]).primary }, mark)).toHaveProperty('token');
  });

  test('not quiet when the database shows a write, an epoch change or a changed relation, each with its reason', async () => {
    const dir = hooked();
    const quiet = (o: FakeOptions, token = mark) => quietSince({ dir, reads: fakeReads(o), postgres: true }, token);
    expect(await quiet({ facts: { stats_reset: '1700000099.5' } })).toEqual({ ok: false, reason: 'stats_reset_changed' });
    expect(await quiet({ facts: { postmaster: '1700000099.25' } })).toEqual({ ok: false, reason: 'postmaster_restarted' });
    expect(await quiet({ rels: [RELS[1]!] })).toEqual({ ok: false, reason: 'relation_missing' });
    expect(await quiet({ rels: [...RELS, rel('old_table')] })).toEqual({ ok: false, reason: 'relation_added' });
    expect(await quiet({ rels: [rel('pages', { oid: '16401' }), RELS[1]!] })).toEqual({ ok: false, reason: 'relation_oid_changed' });
    expect(await quiet({ rels: [rel('pages', { relfilenode: '16401' }), RELS[1]!] })).toEqual({ ok: false, reason: 'relfilenode_changed' });
    expect(await quiet({ rels: [rel('pages', { ins: '4' }), RELS[1]!] })).toEqual({ ok: false, reason: 'counter_decreased' });
    for (const moved of [{ ins: '6' }, { upd: '2' }, { del: '1' }]) expect(await quiet({ rels: [rel('pages', moved), RELS[1]!] })).toEqual({ ok: false, reason: 'writes_since_seal' });
    expect(await quiet({ rels: [RELS[0]!, rel('page_projection_jobs', { oid: '16500', relfilenode: '16500', ins: '1', upd: '0' })] })).toEqual({ ok: false, reason: 'writes_since_seal' }); // the carried table counts
  });

  test('not quiet when anyone could still be writing, a gap appeared, a role cannot record, or a hook is gone; the activity is decided before the counters', async () => {
    const dir = hooked();
    const quiet = (o: FakeOptions) => quietSince({ dir, reads: fakeReads(o), postgres: true }, mark);
    expect(await quiet({ facts: { version: 140012 } })).toEqual({ ok: false, reason: 'postgres_version_old' });
    expect(await quiet({ facts: { track_counts: 'off' } })).toEqual({ ok: false, reason: 'track_counts_off' });
    expect(await quiet({ act: { writing: 1 } })).toEqual({ ok: false, reason: 'other_writer_open' });
    expect(await quiet({ act: { prepared: 1 } })).toEqual({ ok: false, reason: 'prepared_transaction' });
    expect(await quiet({ act: { live: 1 } })).toEqual({ ok: false, reason: 'other_writer_live' });
    expect(await quiet({ act: { recent: 1 } })).toEqual({ ok: false, reason: 'other_backend_recent' });
    expect(await quiet({ act: { unseen: 1 } })).toEqual({ ok: false, reason: 'other_backend_unseen' });
    expect(await quiet({ act: { writing: 1 }, facts: { stats_reset: 'other' } })).toEqual({ ok: false, reason: 'other_writer_open' });
    expect(await quiet({ act: { gaps: 1, gaps_max: '2026-11-28 10:00:02+00' } })).toEqual({ ok: false, reason: 'coverage_gap' });
    expect(await quiet({ uncovered: 1 })).toEqual({ ok: false, reason: 'uncovered_writer_role' });
    expect(await quiet({ hooked: ['pages'] })).toEqual({ ok: false, reason: 'hook_missing' });
  });

  test('parse error: no mark, an unreadable mark, the writer fingerprint of an older build, or one of the wrong shape is not quiet', async () => {
    const dir = hooked();
    const old = JSON.stringify({ app: 'gbrain-1-abc', writers: 2, writers_max: '2026-11-28 10:00:00+00', gaps: 0, gaps_max: '' });
    for (const token of [null, '', 'not json', '{"app":"x"}', old, JSON.stringify({ ...MARK, v: 1 }), JSON.stringify({ ...MARK, v: 2 }), JSON.stringify({ ...MARK, v: 4 }), JSON.stringify({ ...MARK, gaps: '0' }), withRels({ pages: { oid: 16400, relfilenode: '1', ins: '0', upd: '0', del: '0' } }), withRels({ pages: { oid: '1', relfilenode: '1', ins: '-1', upd: '0', del: '0' } }), JSON.stringify({ ...MARK, rels: [] })]) {
      expect(await quietSince({ dir, reads: fakeReads(), postgres: true }, token)).toEqual({ ok: false, reason: 'mark_unreadable' });
    }
  });

  test('hooks not installed, a failed read or one that hangs is not quiet', async () => {
    expect(await quietSince({ dir: tmp(), reads: fakeReads(), postgres: true }, mark)).toEqual({ ok: false, reason: 'hooks_not_installed' });
    expect(await quietSince({ dir: hooked(), reads: fakeReads({ fail: true }), postgres: true }, mark)).toEqual({ ok: false, reason: 'read_failed' });
    expect(await quietSince({ dir: hooked(), reads: fakeReads({ hang: true }), postgres: true }, mark)).toEqual({ ok: false, reason: 'read_timeout' });
  });

  test('confirmSeal asks only when a seal is pending, passes the verdict and its reason for that seal\'s mark, and revokes it when the check read again is no longer quiet', async () => {
    const calls: Array<[string, unknown]> = [];
    const rpcFor = (pending: unknown) => (async (method: string, args?: unknown) => { calls.push([method, args]); return method === 'state' ? { pending_seal: pending } : {}; }) as never;
    await confirmSeal({ dir: hooked(), reads: fakeReads(), postgres: true, rpc: rpcFor(null) });
    expect(calls.map(([m]) => m)).toEqual(['state']);
    calls.length = 0;
    await confirmSeal({ dir: hooked(), reads: fakeReads(), postgres: true, rpc: rpcFor({ db_at: mark }) });
    expect(calls).toEqual([['state', {}], ['confirmSeal', { db_at: mark, ok: true, reason: null }], ['commitSeal', { db_at: mark, held: NO_HELD }]]); // read twice, quiet twice: committed, no revoke
    calls.length = 0;
    await confirmSeal({ dir: hooked(), reads: fakeReads({ rels: [rel('pages', { ins: '6' }), RELS[1]!] }), postgres: true, rpc: rpcFor({ db_at: mark }) });
    expect(calls.map(([m]) => m)).toEqual(['state', 'confirmSeal']);
    expect(calls[1]).toEqual(['confirmSeal', { db_at: mark, ok: false, reason: 'writes_since_seal' }]); // refused: nothing to revoke
    calls.length = 0;
    await confirmSeal({ dir: hooked(), reads: fakeReads({ failFrom: 2 }), postgres: true, rpc: rpcFor({ db_at: mark }) });
    expect(calls.map(([m]) => m)).toEqual(['state', 'confirmSeal', 'revokeSeal']); // the second read failed: revoked, never committed
    expect(calls[2]).toEqual(['revokeSeal', { reason: 'read_failed' }]);
    await confirmSeal({ dir: hooked(), reads: fakeReads(), postgres: true, rpc: (async () => { throw new Error('child gone'); }) as never }); // never rejects
  });
});

describe('the serving side records a write it will never hand over', () => {
  test('dropped write: a batch published after close, or a line the child would not take, is reported lost', async () => {
    const lost: string[] = [];
    let accept = true;
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => accept, rpc: async () => { throw new Error('no child'); }, onLost: (reason) => lost.push(reason) });
    accept = false;
    f.publish({ seq: 1, committed_at: 0, items: [{ kind: 'invalid', reason: 'unmapped_write:x' }] });
    await f.settle();
    expect(lost.length).toBeGreaterThanOrEqual(1);
    lost.length = 0;
    accept = true;
    f.close();
    f.publish({ seq: 2, committed_at: 0, items: [{ kind: 'rows', relation: 'pages', selector: { id: '1' }, before_keys: null }] });
    expect(lost).toEqual(['published_after_close']); // at once, inside the publishing call
  });
});

describe('revokeSeal: the serving process saw a writer after it confirmed the seal', () => {
  test('a confirmed seal is withdrawn: the watermark is invalid with a full obligation, a new continuity is drawn, and status names the reason', async () => {
    const { dir, continuity } = await sealed();
    const s = next(dir);
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, confirmed: true });
    expect(await s.ask('commitSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: true }); // committed, still invalid until the finalize
    expect(await s.ask('finalizeSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: true, confirmed: true });
    expect(await s.ask('revokeSeal', { reason: 'other_writer_open' })).toMatchObject({ valid: false });
    const st = await s.ask<State>('state');
    expect(st).toMatchObject({ valid: false, pending_seal: null });
    expect(st.continuity).not.toBe(continuity);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'other_writer_open' });
    // The obligation is full: only a full pass that started after the revoke clears it.
    expect(await s.ask('watermark', { valid: true, since: 6_000, relations: ['pages'] })).toMatchObject({ valid: false });
    expect(await s.ask('watermark', { valid: true, since: 6_000 })).toMatchObject({ valid: true });
  });

  test('a reason that is not a short code is recorded as plain refused', async () => {
    const { dir } = await sealed();
    const s = next(dir);
    await s.ask('confirmSeal', { db_at: 'mark-1', ok: true });
    await s.ask('revokeSeal', { reason: 'not a code!' });
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'refused' });
  });
});

/**
 * confirmSeal against the real child. A failed RPC does not prove the child did not apply it (a timeout is not a
 * cancellation, an acknowledgement can be lost), and a refused revoke send must not drop the revocation.
 */
describe('confirmSeal over the real child: an unacknowledged confirmation or revoke never leaves coverage valid', () => {
  type Rpc = (method: string, args?: Record<string, unknown>) => Promise<unknown>;
  async function takenOver(): Promise<{ dir: string; s: Session }> {
    const { dir } = await sealed({ dbAt: mark });
    writeFileSync(writerHooksManifestPath(dir), JSON.stringify({ version: 1, state: 'installed', at: 'x', tables: ['pages', 'tags'] }));
    return { dir, s: next(dir) };
  }
  /** Reads that show the mark until `move()`, then a write to pages (a writer that committed in the meantime). */
  const switchable = (): { move: () => void; reads: ReadSource } => {
    let moved = false;
    const quiet = fakeReads();
    const after = fakeReads({ rels: [rel('pages', { ins: '6' }), RELS[1]!] });
    return { move: () => { moved = true; }, reads: { pauseMs: 0, read: ((fn: never) => (moved ? after : quiet).read(fn)) as ReadSource['read'], close: async () => {} } };
  };

  test('the child applied ok:true but its acknowledgement was lost while a writer committed: the child does not stay valid, and status names why', async () => {
    const { dir, s } = await takenOver();
    const db = switchable();
    const calls: string[] = [];
    const rpc: Rpc = async (method, args) => {
      calls.push(method);
      const value = await s.ask(method, args ?? {});
      if (method === 'confirmSeal') { db.move(); throw new Error('timeout'); } // applied in the child; the answer never came back
      return value;
    };
    const result = await confirmSeal({ dir, reads: db.reads, postgres: true, rpc: rpc as never, revokeRetryMs: [0] } as never);
    expect((await s.ask<State>('state')).valid).toBe(false);
    expect(calls).toEqual(['state', 'confirmSeal', 'revokeSeal']);
    expect(result).toEqual({ doubt: null }); // the revoke was acknowledged: nothing left in doubt
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'seal_confirm_unacknowledged' });
    // Only a full pass that starts after the veto settles it.
    expect(await s.ask('watermark', { valid: true, since: 6_000, relations: ['pages'] })).toMatchObject({ valid: false });
    expect(await s.ask('watermark', { valid: true, since: Date.now() + 5_000 })).toMatchObject({ valid: true });
  });

  test('the second read fails and the first revoke send is refused: the revoke is retried once the transport is back, and validity stays blocked in between', async () => {
    const { dir, s } = await takenOver();
    const calls: string[] = [];
    let refuse = 1;
    let between: State | null = null;
    const rpc: Rpc = async (method, args) => {
      calls.push(method);
      if (method === 'revokeSeal' && refuse-- > 0) throw new Error('child_unavailable'); // the send was refused: it never reached the child
      if (method === 'revokeSeal') between = await s.ask<State>('state'); // what the child shows before the retry reaches it
      return s.ask(method, args ?? {});
    };
    const result = await confirmSeal({ dir, reads: fakeReads({ failFrom: 2 }), postgres: true, rpc: rpc as never, revokeRetryMs: [0] } as never);
    expect(calls).toEqual(['state', 'confirmSeal', 'revokeSeal', 'revokeSeal']);
    expect(between).toMatchObject({ valid: false });
    expect(result).toEqual({ doubt: null });
    expect((await s.ask<State>('state')).valid).toBe(false);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'read_failed' });
  });

  test('when neither the veto line nor any revoke gets through, confirmSeal returns the doubt instead of resolving as settled', async () => {
    const { dir, s } = await takenOver();
    const spy = spyOn(followChild, 'noteLostWrite').mockImplementation(() => false);
    const calls: string[] = [];
    const rpc: Rpc = async (method, args) => {
      calls.push(method);
      if (method === 'revokeSeal') throw new Error('child_unavailable');
      const value = await s.ask(method, args ?? {});
      if (method === 'confirmSeal') throw new Error('timeout');
      return value;
    };
    let result: unknown;
    try { result = await confirmSeal({ dir, reads: fakeReads(), postgres: true, rpc: rpc as never, revokeRetryMs: [0, 0] } as never); } finally { spy.mockRestore(); }
    expect(calls).toEqual(['state', 'confirmSeal', 'revokeSeal', 'revokeSeal', 'revokeSeal']);
    expect(result).toEqual({ doubt: 'seal_confirm_unacknowledged' });
  });

  // The veto line got through but no revoke did, and the serving process closes before the child's next heartbeat or any
  // `state` call: the child's last writes (a refused seal, then its close) must read the veto first. Without that the
  // child exits with a freshly written valid file, and status reads that file, not the invalidation lines.
  for (const close of ['a refused seal, then the close', 'a close without a seal'] as const) test(`a veto line the child has not read yet is read before its last write (${close}): the file and status are invalid, named for the revocation`, async () => {
    const { dir, s } = await takenOver();
    const calls: string[] = [];
    const rpc: Rpc = async (method, args) => {
      calls.push(method);
      if (method === 'revokeSeal') throw new Error('child_unavailable'); // every revoke send is refused
      const value = await s.ask(method, args ?? {});
      if (method === 'confirmSeal') throw new Error('timeout'); // applied in the child; the answer never came back
      return value;
    };
    await confirmSeal({ dir, reads: fakeReads(), postgres: true, rpc: rpc as never, revokeRetryMs: [0] } as never);
    expect(calls).toEqual(['state', 'confirmSeal', 'revokeSeal', 'revokeSeal']);
    expect(readFileSync(join(dir, FOREIGN), 'utf8')).toContain('seal_revoked:seal_confirm_unacknowledged'); // the veto line is on disk
    expect(readFollowerFile(dir)?.watermark).toMatchObject({ valid: false, invalidated_reason: 'seal_confirm_pending' }); // what the child last wrote: a confirmation never committed
    // What attach.ts sends at close while a revoke is unacknowledged, then the end of stdin; nothing else reaches the child.
    if (close === 'a refused seal, then the close') s.child.handle({ t: 'seal', db_at: null, refused: 'seal_confirm_unacknowledged' } as never);
    await s.child.close();
    const reason = 'foreign_write:seal_revoked:seal_confirm_unacknowledged';
    expect(readFollowerFile(dir)?.watermark).toMatchObject({ valid: false, invalidated_reason: reason });
    expect(buildFollowStatus(dir, STATE, new Date(5_000)).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: reason });
  });

  test('when the veto line got through but every revoke failed, confirmSeal still returns the doubt: an appended line is not proof that a live child read it', async () => {
    const { dir, s } = await takenOver();
    const rpc: Rpc = async (method, args) => {
      if (method === 'revokeSeal') throw new Error('child_unavailable');
      const value = await s.ask(method, args ?? {});
      if (method === 'confirmSeal') throw new Error('timeout');
      return value;
    };
    const revoking: Array<string | null> = [];
    const result = await confirmSeal({ dir, reads: fakeReads(), postgres: true, rpc: rpc as never, revokeRetryMs: [0], revoking: (r: string | null) => revoking.push(r) } as never);
    expect(readFileSync(join(dir, FOREIGN), 'utf8')).toContain('seal_revoked:seal_confirm_unacknowledged');
    expect(result).toEqual({ doubt: 'seal_confirm_unacknowledged' });
    expect(revoking).toEqual(['seal_confirm_unacknowledged']); // still revoking: a close does not seal
  });

  test('the first check runs a full pass when the confirmation is left in doubt, though the child says valid and the last full pass is recent', async () => {
    for (const doubt of [null, 'seal_confirm_unacknowledged']) {
      const dir = tmp();
      const now = new Date().toISOString();
      appendPass(dir, { id: 'p-recent', kind: 'full', started_at: now, finished_at: now, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0 });
      const r = new Reconciler({ dir, reads: fakeReads(), rpc: (async (m: string) => (m === 'state' ? { valid: true, through: now, invalidated_reason: null, continuity: 'c' } : {})) as never, ready: (async () => ({ doubt })) as never });
      const run = spyOn(r, 'run').mockImplementation(async () => ({}) as never);
      await (r as unknown as { firstRun: () => Promise<void> }).firstRun();
      expect(run.mock.calls.length).toBe(doubt ? 1 : 0);
    }
  });
});

/**
 * Two phases: a confirmation the child took is held invalid until the serving process read the primary a second time and
 * sent `commitSeal`. A heartbeat, a forced write or status in between never shows coverage.
 */
describe('commitSeal: the child is valid only after the commit that follows the second read', () => {
  test('a confirmation is held invalid until the commit: no heartbeat, forced write, state call or status shows it valid; the commit then makes it valid under the same continuity', async () => {
    const { dir, continuity } = await sealed();
    const s = next(dir);
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, invalidated_reason: 'seal_confirm_pending', confirmed: true });
    const held = async (): Promise<void> => {
      expect(await s.ask<State>('state')).toMatchObject({ valid: false, invalidated_reason: 'seal_confirm_pending', continuity: null, pending_seal: { db_at: 'mark-1' } });
      expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: false, invalidated_reason: 'seal_confirm_pending' });
      expect(buildFollowStatus(dir, STATE, new Date(5_000)).follower.coverage_watermark).toMatchObject({ valid: false, invalidated_reason: 'seal_confirm_pending' });
      expect(sealShown(dir)).toMatchObject({ outcome: 'taken', reason: null });
    };
    await held();
    s.child.tick(); // the heartbeat: a forced write
    await held();
    expect(await s.ask('commitSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: true }); // committed, still invalid until the finalize
    expect(await s.ask('finalizeSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: true, confirmed: true });
    expect(readFollowerFile(dir)!.watermark.valid).toBe(true); // written at once
    expect(await s.ask<State>('state')).toMatchObject({ valid: true, continuity, pending_seal: null });
    expect(sealShown(dir)).toMatchObject({ outcome: 'confirmed', reason: null });
  });

  test('a commit with no confirmation before it, or for another mark, is refused (seal_commit_mismatch): the seal is dropped and the session stays invalid with its full obligation', async () => {
    for (const how of ['no confirmation', 'another mark'] as const) {
      const { dir, continuity } = await sealed();
      const s = next(dir);
      if (how === 'another mark') expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ confirmed: true });
      expect(await s.ask('commitSeal', { db_at: how === 'another mark' ? 'other-mark' : 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: false });
      expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'seal_commit_mismatch' });
      const st = await s.ask<State>('state');
      expect(st).toMatchObject({ valid: false, pending_seal: null });
      expect(st.continuity).not.toBe(continuity);
      expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, confirmed: false }); // no second try
      expect(await s.ask('commitSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: false });
      expect(await s.ask('watermark', { valid: true, since: 6_000, relations: ['pages'] })).toMatchObject({ valid: false });
      expect(await s.ask('watermark', { valid: true, since: 6_000 })).toMatchObject({ valid: true });
    }
  });

  test('a session that took no seal refuses a commit too', async () => {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    writeShadowState(dir, STATE);
    const s = next(dir);
    expect(await s.ask('commitSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: false });
  });

  test('a revoke while the confirmation waits for its commit leaves it invalid with a full obligation and a new continuity; a later commit is refused', async () => {
    const { dir, continuity } = await sealed();
    const s = next(dir);
    expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ confirmed: true });
    expect(await s.ask('revokeSeal', { reason: 'other_writer_open' })).toMatchObject({ valid: false });
    expect(await s.ask('commitSeal', { db_at: 'mark-1', held: NO_HELD })).toMatchObject({ valid: false, confirmed: false });
    const st = await s.ask<State>('state');
    expect(st).toMatchObject({ valid: false, pending_seal: null });
    expect(st.continuity).not.toBe(continuity);
    expect(await s.ask('watermark', { valid: true, since: 6_000, relations: ['pages'] })).toMatchObject({ valid: false });
    expect(await s.ask('watermark', { valid: true, since: 6_000 })).toMatchObject({ valid: true });
  });

  type Rpc = (method: string, args?: Record<string, unknown>) => Promise<unknown>;
  async function takenOver(): Promise<{ dir: string; s: Session }> {
    const { dir } = await sealed({ dbAt: mark });
    writeFileSync(writerHooksManifestPath(dir), JSON.stringify({ version: 1, state: 'installed', at: 'x', tables: ['pages', 'tags'] }));
    return { dir, s: next(dir) };
  }

  test('over the real child: a writer that committed between the two reads is revoked, no commit is sent, and the child was never valid in between', async () => {
    const { dir, s } = await takenOver();
    let moved = false;
    const quiet = fakeReads();
    const after = fakeReads({ rels: [rel('pages', { ins: '6' }), RELS[1]!] });
    const reads = { pauseMs: 0, read: ((fn: never) => (moved ? after : quiet).read(fn)) as ReadSource['read'], close: async () => {} };
    const calls: string[] = [];
    const between: Array<{ valid: boolean } | undefined> = [];
    const rpc: Rpc = async (method, args) => {
      calls.push(method);
      const value = await s.ask(method, args ?? {});
      if (method === 'confirmSeal') { moved = true; between.push(await s.ask<State>('state'), readFollowerFile(dir)?.watermark); }
      return value;
    };
    expect(await confirmSeal({ dir, reads, postgres: true, rpc: rpc as never, revokeRetryMs: [0] } as never)).toEqual({ doubt: null });
    expect(calls).toEqual(['state', 'confirmSeal', 'revokeSeal']);
    expect(between).toMatchObject([{ valid: false }, { valid: false }]);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'writes_since_seal' });
    expect((await s.ask<State>('state')).valid).toBe(false);
  });

  test('over the real child: a commit the child applied but whose answer was lost is revoked (seal_commit_unacknowledged), and the child does not stay valid', async () => {
    const { dir, s } = await takenOver();
    const calls: string[] = [];
    const rpc: Rpc = async (method, args) => {
      calls.push(method);
      const value = await s.ask(method, args ?? {});
      if (method === 'commitSeal') throw new Error('timeout'); // applied in the child; the answer never came back
      return value;
    };
    expect(await confirmSeal({ dir, reads: fakeReads(), postgres: true, rpc: rpc as never, revokeRetryMs: [0] } as never)).toEqual({ doubt: null });
    expect(calls).toEqual(['state', 'confirmSeal', 'commitSeal', 'revokeSeal']);
    expect((await s.ask<State>('state')).valid).toBe(false);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'seal_commit_unacknowledged' });
    expect(readFileSync(join(dir, FOREIGN), 'utf8')).toContain('seal_revoked:seal_commit_unacknowledged');
  });

  /**
   * Regression it catches: the commit made the child valid and wrote that to disk before the serving process read the
   * settings once more after it. A serving process that died in between left a valid watermark the next swap check
   * read, with no revoke ever sent for a setting written in that window.
   */
  test('over the real child: a serving process that dies after the commit, before its settings read ends, leaves no valid watermark on disk', async () => {
    const { dir, s } = await takenOver();
    const calls: string[] = [];
    let dead = false;
    let committed!: () => void;
    const atCommit = new Promise<void>((resolve) => { committed = resolve; });
    const rpc: Rpc = async (method, args) => {
      if (dead) return new Promise<never>(() => {}); // the process is gone: no later call reaches the child
      calls.push(method);
      const value = await s.ask(method, args ?? {});
      if (method === 'commitSeal') { dead = true; committed(); }
      return value;
    };
    void confirmSeal({ dir, reads: fakeReads(), postgres: true, rpc: rpc as never, revokeRetryMs: [0] } as never);
    await atCommit;
    expect(calls).toEqual(['state', 'confirmSeal', 'commitSeal']);
    expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: false });
    expect(buildFollowStatus(dir, STATE, new Date(5_000)).follower.coverage_watermark.valid).toBe(false);
    expect((await s.ask<State>('state')).valid).toBe(false);
  });

  test('over the real child: a finalize the child applied but whose answer was lost is revoked (seal_finalize_unacknowledged), and the child does not stay valid', async () => {
    const { dir, s } = await takenOver();
    const calls: string[] = [];
    const rpc: Rpc = async (method, args) => {
      calls.push(method);
      const value = await s.ask(method, args ?? {});
      if (method === 'finalizeSeal') throw new Error('timeout'); // applied in the child; the answer never came back
      return value;
    };
    expect(await confirmSeal({ dir, reads: fakeReads(), postgres: true, rpc: rpc as never, revokeRetryMs: [0] } as never)).toEqual({ doubt: null });
    expect(calls).toEqual(['state', 'confirmSeal', 'commitSeal', 'finalizeSeal', 'revokeSeal']);
    expect((await s.ask<State>('state')).valid).toBe(false);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'seal_finalize_unacknowledged' });
  });

  test('over the real child: a failed database settings read after the commit revokes with its reason, and the child does not stay valid', async () => {
    const { dir, s } = await takenOver();
    const calls: string[] = [];
    const rpc: Rpc = async (method, args) => { calls.push(method); return s.ask(method, args ?? {}); };
    // Two checks of two reads each succeed; the fifth read (the database settings read after the commit) fails.
    expect(await confirmSeal({ dir, reads: fakeReads({ failFrom: 4 }), postgres: true, rpc: rpc as never, revokeRetryMs: [0] } as never)).toEqual({ doubt: null });
    expect(calls).toEqual(['state', 'confirmSeal', 'commitSeal', 'revokeSeal']);
    expect((await s.ask<State>('state')).valid).toBe(false);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'read_failed' });
  });

  test('a finalize with no commit taken, or a second commit, drops the seal (seal_commit_mismatch)', async () => {
    for (const step of ['finalize first', 'commit twice'] as const) {
      const { dir, s } = await takenOver();
      expect(await s.ask('confirmSeal', { db_at: mark, ok: true })).toMatchObject({ confirmed: true });
      if (step === 'commit twice') expect(await s.ask('commitSeal', { db_at: mark, held: NO_HELD })).toMatchObject({ confirmed: true });
      expect(await s.ask(step === 'commit twice' ? 'commitSeal' : 'finalizeSeal', { db_at: mark, held: NO_HELD })).toMatchObject({ valid: false, confirmed: false });
      expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'seal_commit_mismatch' });
      expect(readFollowerFile(dir)!.watermark.valid).toBe(false);
    }
  });

  test('over the real child: both reads quiet and the commit acknowledged leaves it valid, with nothing in doubt', async () => {
    const { dir, s } = await takenOver();
    const calls: string[] = [];
    const rpc: Rpc = async (method, args) => { calls.push(method); return s.ask(method, args ?? {}); };
    // Committed: the carried token is handed back as the session's verified point (what its close may seal with).
    expect(await confirmSeal({ dir, reads: fakeReads(), postgres: true, rpc: rpc as never } as never)).toEqual({ doubt: null, basis: mark });
    expect(calls).toEqual(['state', 'confirmSeal', 'commitSeal', 'finalizeSeal']);
    expect((await s.ask<State>('state')).valid).toBe(true);
    expect(sealShown(dir)).toMatchObject({ outcome: 'confirmed', reason: null });
  });
});

describe('lostWriteRecorder: a lost write the serving process could not record at once', () => {
  const foreign = (dir: string): string => join(dir, 'follower-invalidations.jsonl');
  const size = (dir: string): number => statSync(foreign(dir)).size;

  test('a post-close write whose line failed is recorded once storage recovers, before the clean shutdown: the next session refuses the seal', async () => {
    const { dir, continuity } = await sealed();
    const before = size(dir);
    const invalidated: string[] = [];
    const rec = lostWriteRecorder({ dir, now: () => 6_000, retryMs: 60_000, invalidate: (reason: string) => invalidated.push(reason) } as never);
    chmodSync(foreign(dir), 0o400);
    try { rec.note('published_after_close'); } finally { chmodSync(foreign(dir), 0o600); }
    expect(size(dir)).toBe(before); // the injected failure fired: no line
    expect(rec.pending()).toBe('published_after_close');
    expect(invalidated).toEqual(['lost_write_unrecorded']); // a live child hears of it at once
    expect(rec.flush()).toBe(true); // the shutdown, storage back
    rec.stop();
    expect(size(dir)).toBeGreaterThan(before);
    const later = next(dir);
    expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'invalidation_after_seal' });
    await refused(later, continuity);
  });

  test('a shutdown while the line still cannot be written does not seal (lost_write_unrecorded)', async () => {
    const { dir } = await sealed();
    const rec = lostWriteRecorder({ dir, now: () => 6_000, retryMs: 60_000 } as never);
    chmodSync(foreign(dir), 0o400);
    try {
      rec.note('readback_abandoned');
      expect(rec.flush()).toBe(false);
    } finally { chmodSync(foreign(dir), 0o600); rec.stop(); }
    expect(rec.pending()).toBe('readback_abandoned');
  });

  test('a second loss inside the one-second throttle is written when the first line failed', () => {
    const dir = tmp();
    writeFileSync(foreign(dir), '');
    let clock = 6_000;
    const rec = lostWriteRecorder({ dir, now: () => clock, retryMs: 60_000 } as never);
    chmodSync(foreign(dir), 0o400);
    try { rec.note('apply_shed'); } finally { chmodSync(foreign(dir), 0o600); }
    expect(size(dir)).toBe(0); // the injected failure fired
    clock = 6_200;
    rec.note('apply_shed');
    rec.stop();
    expect(size(dir)).toBeGreaterThan(0);
    expect(rec.pending()).toBeNull();
  });

  test('a failed line is retried on its own timer', async () => {
    const dir = tmp();
    writeFileSync(foreign(dir), '');
    const rec = lostWriteRecorder({ dir, retryMs: 20 } as never);
    chmodSync(foreign(dir), 0o400);
    try { rec.note('apply_shed'); expect(size(dir)).toBe(0); } finally { chmodSync(foreign(dir), 0o600); }
    const end = Date.now() + 2_000;
    while (size(dir) === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    rec.stop();
    expect(size(dir)).toBeGreaterThan(0);
    expect(rec.pending()).toBeNull();
  });
});

/**
 * The settings check reads what the Rust store holds, not what it was told. The follow child's digest entries record
 * the rows the reconciler handed the store, whether or not the store holds them now; a store whose settings were changed
 * or dropped after that (a direct write to the store, a lost apply) still answers the told digest. Each case below
 * answers the told digest of the database's own rows, so only a check of the held values can refuse it.
 * Regression it catches: a seal (and a next-start confirmation) over a store whose settings differ from the database's.
 */
describe('the settings check compares the settings the store holds', () => {
  const KEY = [{ name: 'key', type: 'text', category: 'S', collatable: true, generated: false }];
  type Setting = [key: string, value: string];
  /** The told digest: the interval digest of the database's own rows, as the reconciler would have left it. */
  const told = (rows: Setting[]) => ({ rows: rows.length, digest: intervalDigest(rows.map(([key, value]) => ({ sort: sortKey(KEY, [key]), digest: rowDigest({ key, value }) }))).toString('hex') });
  /** A real follow child over a store told `db` that holds `held` (no `held`: a store that cannot list its settings). */
  /** `was`: the rows the store was told, when they are not the database's (no `was`: the database's own rows). */
  /** `held` a real store: the follow child reads that store's own settings. */
  function childOver(dir: string, db: Setting[], held: Record<string, string> | RustStore | null, was: Setting[] = db): (method: string, args?: Record<string, unknown>) => Promise<unknown> {
    const brain = held && 'brain' in held ? (held as RustStore).brain : held ? listed(held as Record<string, string>) : null;
    const st: FollowStore = { ...store(), relationDigest: async (_id, relation) => (relation === 'config' ? told(was) : { rows: 0, digest: '' }), brain: (brain ?? undefined) as never };
    const lines: Array<Record<string, unknown>> = [];
    const child = new FollowChild({ dir, store: async () => st, owner: () => true, writeControl: (l) => lines.push(JSON.parse(l)), now: () => 1_000 });
    let id = 0;
    return async (method, args = {}) => {
      const n = ++id;
      child.handle(rpc(n, method, args));
      await child.close();
      const line = lines.find((l) => l.id === n) as { ok: boolean; value?: unknown; error?: { code: string } };
      // As the supervisor rejects a failed rpc (supervisor.ts): the child's error code on `code`.
      if (!line.ok) throw Object.assign(new Error(line.error?.code ?? 'rpc failed'), { code: line.error?.code ?? 'rpc_failed' });
      return line.value;
    };
  }
  /** A stand-in store's settings, listed the ways a Rust store lists them: every key in order, then each key's value. */
  function listed(held: Record<string, string>) {
    const pairs = Object.entries(held).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return {
      listConfigKeys: async (prefix: string) => pairs.map(([key]) => key).filter((key) => key.startsWith(prefix)),
      getConfigValues: async (keys: string[]) => pairs.filter(([key]) => keys.includes(key)).map(([key, value]) => ({ key, value })),
      getAllConfig: async () => Object.fromEntries(pairs.filter(([key]) => key !== '__proto__')), // the object form drops __proto__
    };
  }
  const check = async (db: Setting[], held: Record<string, string> | RustStore | null, was: Setting[] = db) => {
    const dir = hooked();
    const ask = childOver(dir, db, held, was);
    return {
      seal: await sealMarkWith({ dir, reads: fakeReads({ config: db }), postgres: true, rpc: ask } as never, mark),
      since: await sealQuietSince({ dir, reads: fakeReads({ config: db }), postgres: true, rpc: ask } as never, mark),
    };
  };
  const DB: Setting[] = [['access.owner_member', 'alice'], ['embedding_model', 'model-a']];

  test('control: a store holding the database\'s settings seals, with its own version and the rows its open wrote that the database lacks', async () => {
    expect(await check(DB, { 'access.owner_member': 'alice', embedding_model: 'model-a', version: '999', 'trust.backfill_completed_at': 'x', 'write_gate.scan_baseline': 'y' }))
      .toEqual({ seal: { token: mark }, since: { ok: true } });
  });

  test('a value the store holds that differs from the database\'s refuses (config_differs)', async () => {
    expect(await check(DB, { 'access.owner_member': 'mallory', embedding_model: 'model-a' }))
      .toEqual({ seal: { refused: 'config_differs' }, since: { ok: false, reason: 'config_differs' } });
  });

  /**
   * Regression it catches: a close refused for another reason (a write since the verified point) never compared the
   * settings, and the follow child keeps its watermark for any refusal but a settings one, so settings that differed
   * stayed behind a valid watermark.
   */
  test('a close refused for a write since the verified point still compares the settings: differing settings refuse as config_differs, equal ones keep the first refusal', async () => {
    const moved = [rel('pages', { ins: '6' }), RELS[1]!];
    const closeOver = async (held: Record<string, string>) => {
      const dir = hooked();
      return sealMarkWith({ dir, reads: fakeReads({ config: DB, rels: moved }), postgres: true, rpc: childOver(dir, DB, held) } as never, mark);
    };
    expect(await closeOver({ 'access.owner_member': 'mallory', embedding_model: 'model-a' })).toEqual({ refused: 'config_differs' });
    expect(await closeOver({ 'access.owner_member': 'alice', embedding_model: 'model-a' })).toEqual({ refused: 'writes_since_verified' });
  });

  test('a setting the store dropped refuses (config_differs)', async () => {
    expect(await check(DB, { embedding_model: 'model-a' }))
      .toEqual({ seal: { refused: 'config_differs' }, since: { ok: false, reason: 'config_differs' } });
  });

  test('a setting only the store holds refuses (config_differs)', async () => {
    expect(await check(DB, { 'access.owner_member': 'alice', embedding_model: 'model-a', 'access.owner_reads_restricted': 'true' }))
      .toEqual({ seal: { refused: 'config_differs' }, since: { ok: false, reason: 'config_differs' } });
  });

  test('a row the store\'s open writes is compared when the database holds it too (config_differs)', async () => {
    expect(await check([...DB, ['write_gate.scan_baseline', 'db-baseline']], { 'access.owner_member': 'alice', embedding_model: 'model-a', 'write_gate.scan_baseline': 'store-baseline' }))
      .toEqual({ seal: { refused: 'config_differs' }, since: { ok: false, reason: 'config_differs' } });
  });

  /**
   * The commit that makes a next session valid is checked against the settings the store held at the last check read:
   * a setting written into the store after that read and before the commit (a write through the owner socket, which
   * reaches the follow child as no event, or an apply still queued) refuses the commit (`config_changed`), and the
   * session keeps its own full obligation. The serving process hands over the digest its second read compared.
   */
  describe('a setting written into the store between the last check and the commit', () => {
    async function pendingOver(settings: Record<string, string>) {
      const { dir } = await sealed();
      // Listed live, so a write after the check read is seen by the commit (`listed` lists the settings it was given).
      const live = { listConfigKeys: async () => Object.keys(settings).sort(), getConfigValues: async (keys: string[]) => keys.map((key) => ({ key, value: settings[key]! })), getAllConfig: async () => ({ ...settings }) };
      const s = session(dir, { clock: () => 5_000, store: { ...store(), brain: live as never } });
      const held = await s.ask('configHeld');
      expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, confirmed: true });
      return { dir, s, held };
    }

    test('refuses the commit (config_changed): the watermark stays invalid with the session\'s own obligation', async () => {
      const settings: Record<string, string> = { 'access.owner_member': 'alice' };
      const { dir, s, held } = await pendingOver(settings);
      settings['access.owner_member'] = 'mallory';
      expect(await s.ask('commitSeal', { db_at: 'mark-1', held })).toMatchObject({ valid: false, invalidated_reason: 'follower_session_start', confirmed: false });
      expect(await s.ask<State>('state')).toMatchObject({ valid: false, pending_seal: null });
      expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'config_changed' });
    });

    test('a commit that names no settings digest is refused the same way', async () => {
      const { dir, s } = await pendingOver({ 'access.owner_member': 'alice' });
      expect(await s.ask('commitSeal', { db_at: 'mark-1' })).toMatchObject({ valid: false, confirmed: false });
      expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'config_changed' });
    });

    test('a Rust internal_error in the commit re-read refuses the commit and reaches the Rust error recorder', async () => {
      const settings: Record<string, string> = { 'access.owner_member': 'alice' };
      const { dir } = await sealed();
      let fail = false;
      const seen: string[] = [];
      const live = { listConfigKeys: async () => { if (fail) throw Object.assign(new Error('panic'), { code: 'internal_error' }); return Object.keys(settings).sort(); }, getConfigValues: async (keys: string[]) => keys.map((key) => ({ key, value: settings[key]! })), getAllConfig: async () => ({ ...settings }) };
      const s = session(dir, { clock: () => 5_000, store: { ...store(), brain: live as never }, onRustError: (_b, e) => seen.push(String((e as { code?: unknown }).code)) });
      const held = await s.ask('configHeld');
      expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ valid: false, confirmed: true });
      fail = true;
      expect(await s.ask('commitSeal', { db_at: 'mark-1', held })).toMatchObject({ valid: false, confirmed: false });
      expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'config_changed' });
      expect(seen).toContain('internal_error');
    });

    test('control: with no write in between the commit is taken', async () => {
      const { dir, s, held } = await pendingOver({ 'access.owner_member': 'alice' });
      expect(await s.ask('commitSeal', { db_at: 'mark-1', held })).toMatchObject({ valid: false, confirmed: true }); // committed, still invalid until the finalize
    expect(await s.ask('finalizeSeal', { db_at: 'mark-1', held })).toMatchObject({ valid: true, confirmed: true });
      expect(sealShown(dir)).toMatchObject({ outcome: 'confirmed', reason: null });
    });

    test('confirmSeal hands the child the digest its second read compared, and a commit the child refused leaves no basis', async () => {
      const dir = hooked();
      const calls: Array<[string, unknown]> = [];
      const rpcFor = (committed: boolean) => (async (method: string, args?: unknown) => {
        calls.push([method, args]);
        return method === 'state' ? { pending_seal: { db_at: mark } } : method === 'commitSeal' ? { confirmed: committed } : { confirmed: true };
      }) as never;
      expect(await confirmSeal({ dir, reads: fakeReads(), postgres: true, rpc: rpcFor(true) })).toEqual({ doubt: null, basis: mark });
      // The finalize carries the digest the settings read after the commit compared.
      expect(calls.slice(-2)).toEqual([['commitSeal', { db_at: mark, held: heldConfig([]) }], ['finalizeSeal', { db_at: mark, held: heldConfig([]) }]]);
      calls.length = 0;
      expect(await confirmSeal({ dir, reads: fakeReads(), postgres: true, rpc: rpcFor(false) })).toEqual({ doubt: null });
      expect(calls.map(([m]) => m)).toEqual(['state', 'confirmSeal', 'commitSeal']); // refused by the child: its obligation stays, nothing to revoke
    });
  });

  test('a store that cannot list its settings refuses with its own reason (config_unreadable), not read_failed', async () => {
    expect(await check(DB, null)).toEqual({ seal: { refused: 'config_unreadable' }, since: { ok: false, reason: 'config_unreadable' } });
  });

  test('control: a child that fails for another reason is still read_failed', async () => {
    const failing = (async (method: string) => { if (method === 'configHeld') throw Object.assign(new Error('gone'), { code: 'rpc_timeout' }); return { rows: 0, digest: intervalDigest([]).toString('hex') }; }) as never;
    const at = { dir: hooked(), reads: fakeReads(), postgres: true, rpc: failing };
    expect(await sealMarkWith(at as never, mark)).toEqual({ refused: 'read_failed' });
    expect(await sealQuietSince(at as never, mark)).toEqual({ ok: false, reason: 'read_failed' });
  });

  // The close asks for the config digest before the held settings, so a store that cannot read its records fails there
  // first. That rejection refuses as config_unreadable, which invalidates the watermark at close, never as read_failed,
  // which keeps it. A child that does not answer, or refuses for another reason, is still read_failed.
  const digestRejecting = (code: string | undefined) => (async (method: string) => {
    if (method === 'relationDigest') throw Object.assign(new Error(code ?? 'timeout'), code === undefined ? {} : { code });
    return heldConfig([]);
  }) as never;
  test.each(['store_corrupt', 'store_io', 'format_unknown', 'internal_error'])('the store rejecting the config digest (%s) refuses as config_unreadable', async (code) => {
    const at = { dir: hooked(), reads: fakeReads(), postgres: true, rpc: digestRejecting(code) };
    expect(await sealMarkWith(at as never, mark)).toEqual({ refused: 'config_unreadable' });
    expect(await sealQuietSince(at as never, mark)).toEqual({ ok: false, reason: 'config_unreadable' });
  });
  test.each([undefined, 'child_unavailable', 'not_owner', 'rpc_failed'])('control: a config digest that fails with %s (no answer, or another refusal) is still read_failed', async (code) => {
    const at = { dir: hooked(), reads: fakeReads(), postgres: true, rpc: digestRejecting(code) };
    expect(await sealMarkWith(at as never, mark)).toEqual({ refused: 'read_failed' });
    expect(await sealQuietSince(at as never, mark)).toEqual({ ok: false, reason: 'read_failed' });
  });
  // A real store's rejection reaches the child through the store wrapper (store.ts `call`, store-errors.ts
  // `mapStoreError`), which renames the native code; the child then answers with the renamed code.
  test.each(['store_corrupt', 'store_io', 'format_unknown'])('a %s rejection through the store wrapper and the child refuses the close as config_unreadable and leaves the watermark invalid', async (native) => {
    const { dir } = await sealed();
    const rejecting = { ...store(), relationDigest: async () => { throw mapStoreError(Object.assign(new Error('bad record'), { code: native }), { member: 'relationDigest' }); } };
    const s = session(dir, { store: rejecting as never });
    s.child.handle(rpc(97, 'relationDigest', { relation: 'config', lo: null, hi: null }));
    await s.child.close();
    const answer = s.lines.find((l) => l.id === 97) as { ok: boolean; error?: { code?: string } };
    expect(answer.ok).toBe(false);
    const at = { dir: hooked(), reads: fakeReads(), postgres: true, rpc: digestRejecting(answer.error?.code) };
    const verdict = await sealMarkWith(at as never, mark) as { refused?: string };
    expect(verdict).toEqual({ refused: 'config_unreadable' });
    expect(await sealQuietSince(at as never, mark)).toEqual({ ok: false, reason: 'config_unreadable' });
    // The close's child is handed that refusal: the watermark it leaves is invalid under that reason.
    const closed = await sealed({ refused: verdict.refused });
    expect(readFollowerFile(closed.dir)!.watermark).toMatchObject({ valid: false, invalidated_reason: 'config_unreadable' });
  });
  test('a Rust internal_error in the child\'s config digest reaches the Rust error recorder once, under its own code', async () => {
    const { dir } = await sealed();
    const seen: string[] = [];
    const rejecting = { ...store(), relationDigest: async () => { throw Object.assign(new Error('panic'), { code: 'internal_error' }); } };
    const s = session(dir, { store: rejecting as never, onRustError: (_b, e) => seen.push(String((e as { code?: unknown }).code)) });
    s.child.handle(rpc(98, 'relationDigest', { relation: 'config', lo: null, hi: null }));
    await s.child.close();
    expect(s.lines.find((l) => l.id === 98)).toMatchObject({ ok: false, error: { code: 'internal_error' } });
    expect(seen).toEqual(['internal_error']);
  });

  describe('a store transaction between listing the settings and reading them', () => {
    /** A store whose settings change once, right after the first listing: `then` is what every later call sees. */
    function moving(first: Record<string, string>, then: Record<string, string>) {
      let now = first, listings = 0;
      return {
        listConfigKeys: async () => { const keys = Object.keys(now).sort(); if (listings++ === 0) now = then; return keys; },
        getConfigValues: async (keys: string[]) => keys.filter((key) => key in now).map((key) => ({ key, value: now[key]! })),
        getAllConfig: async () => ({ ...now }),
      };
    }
    async function heldAnswer(brain: unknown): Promise<{ ok: boolean; value?: unknown; error?: { code?: string } }> {
      const { dir } = await sealed();
      const s = session(dir, { store: { ...store(), brain: brain as never } });
      s.child.handle(rpc(99, 'configHeld', {}));
      await s.child.close();
      return s.lines.find((l) => l.id === 99) as never;
    }

    test('a value corrected and a key added refuses (config_unreadable): the digest is never of a map the store did not hold', async () => {
      const answer = await heldAnswer(moving({ 'access.owner_member': 'alice' }, { 'access.owner_member': 'mallory', 'access.owner_reads_restricted': 'true' }));
      expect(answer).toMatchObject({ ok: false, error: { code: 'config_unreadable' } });
    });

    test('a key deleted refuses (config_unreadable)', async () => {
      const answer = await heldAnswer(moving({ 'access.owner_member': 'alice', embedding_model: 'model-a' }, { embedding_model: 'model-a' }));
      expect(answer).toMatchObject({ ok: false, error: { code: 'config_unreadable' } });
    });

    /**
     * Regression it catches: a store transaction that commits after the first listing and another that undoes its keys
     * before the second listing leave two equal lists around a read of other values. The digest then mixed snapshots and
     * could match the database's settings though the store never held them together.
     */
    test('values that change between the listings while the lists stay equal refuse (config_unreadable)', async () => {
      const now: Record<string, string> = { 'access.owner_member': 'alice', embedding_model: 'model-a' };
      let reads = 0;
      const brain = {
        listConfigKeys: async () => Object.keys(now).sort(),
        // The read sees a value a transaction wrote and the next transaction restored before the second listing.
        getConfigValues: async (keys: string[]) => {
          const at = reads++ === 0 ? { ...now, 'access.owner_member': 'mallory' } : now;
          return keys.filter((key) => key in at).map((key) => ({ key, value: at[key]! }));
        },
        getAllConfig: async () => ({ ...now }),
      };
      expect(await heldAnswer(brain)).toMatchObject({ ok: false, error: { code: 'config_unreadable' } });
      // A key that exists only at the read: the lists agree, the rows the store holds as one do not.
      const extra = {
        ...brain,
        getConfigValues: async (keys: string[]) => [...keys.map((key) => ({ key, value: now[key]! })), { key: 'access.owner_reads_restricted', value: 'true' }],
      };
      expect(await heldAnswer(extra)).toMatchObject({ ok: false, error: { code: 'config_unreadable' } });
      // A store without the whole-settings read cannot show one snapshot: it refuses too.
      const { getAllConfig: _dropped, ...partial } = brain;
      expect(await heldAnswer(partial)).toMatchObject({ ok: false, error: { code: 'config_unreadable' } });
    });

    test('a __proto__ setting, which the whole-settings read drops, is read again by key: a value that moved refuses, a steady one is held', async () => {
      const keys = ['__proto__', 'access.owner_member'];
      let byKey = 0;
      const brainWith = (second: string) => ({
        listConfigKeys: async () => keys,
        getConfigValues: async (ks: string[]) => ks.map((key) => ({ key, value: key === '__proto__' ? (byKey++ === 0 ? 'x' : second) : 'alice' })),
        getAllConfig: async () => ({ 'access.owner_member': 'alice' }),
      });
      expect(await heldAnswer(brainWith('y'))).toMatchObject({ ok: false, error: { code: 'config_unreadable' } });
      byKey = 0;
      expect(await heldAnswer(brainWith('x'))).toMatchObject({ ok: true, value: heldConfig([['__proto__', 'x'], ['access.owner_member', 'alice']]) });
    });

    // A native read that fails (a corrupt or unreadable settings record) is a store that cannot list its settings: it
    // refuses as config_unreadable, which invalidates the watermark at close, never as read_failed, which keeps it. The
    // original error still reaches the Rust error recorder, so a panic there counts.
    test.each(['listConfigKeys', 'getConfigValues'] as const)('%s rejecting (store_corrupt) refuses as config_unreadable and reports the original error', async (method) => {
      const base = listed({ 'access.owner_member': 'alice' }) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const brain = { ...base, [method]: async () => { throw Object.assign(new Error('bad record'), { code: 'store_corrupt' }); } };
      const { dir } = await sealed();
      const seen: string[] = [];
      const s = session(dir, { store: { ...store(), brain: brain as never }, onRustError: (_b, e) => seen.push(String((e as { code?: unknown }).code)) });
      s.child.handle(rpc(99, 'configHeld', {}));
      await s.child.close();
      expect(s.lines.find((l) => l.id === 99)).toMatchObject({ ok: false, error: { code: 'config_unreadable' } });
      expect(seen).toContain('store_corrupt');
    });

    test('control: a store that does not change answers the digest of what it holds', async () => {
      const answer = await heldAnswer(listed({ 'access.owner_member': 'alice' }));
      expect(answer).toMatchObject({ ok: true, value: heldConfig([['access.owner_member', 'alice']]) });
    });
  });

  test('an opened setting the store imported that the database then deleted refuses (config_differs): the store still holds it, and the rows it was told name it', async () => {
    expect(await check([['access.owner_member', 'alice']], { 'access.owner_member': 'alice', embedding_model: 'model-a' }, DB))
      .toEqual({ seal: { refused: 'config_differs' }, since: { ok: false, reason: 'config_differs' } });
  });

  test('a database schema version the store was not told refuses (config_differs), though the store keeps its own version', async () => {
    expect(await check([...DB, ['version', '2']], { 'access.owner_member': 'alice', embedding_model: 'model-a', version: '999' }, [...DB, ['version', '1']]))
      .toEqual({ seal: { refused: 'config_differs' }, since: { ok: false, reason: 'config_differs' } });
  });

  test('a setting named __proto__ is a setting like any other: only the database holding it refuses (config_differs), both holding it seals', async () => {
    expect(await check([['__proto__', 'db-only']], {}))
      .toEqual({ seal: { refused: 'config_differs' }, since: { ok: false, reason: 'config_differs' } });
    expect(await check([['__proto__', 'both']], { ['__proto__']: 'both' }))
      .toEqual({ seal: { token: mark }, since: { ok: true } });
  });

  // The open writes the chunk strategy and embedding identity only when its caller names them, and no gbrain open does
  // (src/core/rust-engine/store.ts opens with the schema version and creator alone). A store that holds one the database
  // lacks was changed after its seed, and Rust would embed or chunk by it.
  test('an embedding or chunk setting only the store holds refuses (config_differs): no gbrain open writes them', async () => {
    for (const [key, value] of [['embedding_dimensions', '768'], ['embedding_model', 'model-b'], ['chunk_strategy', 'semantic']] as const) {
      expect(await check([['access.owner_member', 'alice']], { 'access.owner_member': 'alice', [key]: value }), key)
        .toEqual({ seal: { refused: 'config_differs' }, since: { ok: false, reason: 'config_differs' } });
    }
  });

  /**
   * The same check over a real Rust store's settings (the addon `bun run rust:build` writes, or the file
   * GBRAIN_TEST_RUST_ENGINE_ADDON names; GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error). The stand-in
   * stores above list settings as a JavaScript object would; the addon's object form drops a key named `__proto__`.
   */
  describe('read from a real Rust store', () => {
    const target = detectAddonTarget();
    const built = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${target ?? 'unsupported'}.node`);
    const haveAddon = target !== null && existsSync(built);
    if (!haveAddon && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${built} does not exist; run bun run rust:build`);
    const withAddon = test.skipIf(!haveAddon);
    const opened: RustStore[] = [];
    afterEach(async () => { for (const st of opened.splice(0)) await st.close(); });
    /** A new store holding `rows` as well as the rows its open wrote. */
    async function realStore(rows: Setting[]): Promise<RustStore> {
      const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: built } });
      const at = mkdtempSync(join(tmpdir(), 'gbrain-held-native-'));
      dirs.push(at);
      const st = await openRustStore(addon, join(at, 'store'));
      opened.push(st);
      for (const [key, value] of rows) await st.brain.setConfig(key, value);
      return st;
    }

    withAddon('a new store holds only its version and the rows the check excuses when the database lacks them', async () => {
      const st = await realStore([]);
      expect(await st.brain.listConfigKeys('')).toEqual(['trust.backfill_completed_at', 'version', 'write_gate.scan_baseline']);
      expect(await check(DB, await realStore(DB))).toEqual({ seal: { token: mark }, since: { ok: true } });
    });

    withAddon('a setting named __proto__ that the store and the database both hold seals', async () => {
      const db: Setting[] = [['__proto__', 'both'], ['access.owner_member', 'alice']];
      expect(await check(db, await realStore(db))).toEqual({ seal: { token: mark }, since: { ok: true } });
    });

    withAddon('a setting written into a real store between the last check and the commit refuses the commit (config_changed)', async () => {
      const st = await realStore(DB);
      const { dir } = await sealed();
      const s = session(dir, { clock: () => 5_000, store: { ...store(), brain: st.brain as never } });
      const held = await s.ask('configHeld');
      expect(await s.ask('confirmSeal', { db_at: 'mark-1', ok: true })).toMatchObject({ confirmed: true });
      await st.brain.setConfig('access.owner_member', 'mallory');
      expect(await s.ask('commitSeal', { db_at: 'mark-1', held })).toMatchObject({ valid: false, confirmed: false });
      expect(sealShown(dir)).toMatchObject({ outcome: 'refused', reason: 'config_changed' });
    });

    withAddon('a setting named __proto__ that only the store holds refuses (config_differs)', async () => {
      expect(await check(DB, await realStore([...DB, ['__proto__', 'store-only']])))
        .toEqual({ seal: { refused: 'config_differs' }, since: { ok: false, reason: 'config_differs' } });
    });
  });

  // The excused rows are the ones a new store's open writes: a row added there and not here would refuse every seal on a
  // brain whose database lacks it, and a row listed here that the open no longer writes would be excused for nothing.
  test('the opened rows match the list in rust/crates/gbrain-store/src/seed.rs', () => {
    const root = join(import.meta.dir, '..', 'rust', 'crates', 'gbrain-store', 'src');
    const seed = readFileSync(join(root, 'seed.rs'), 'utf8');
    const block = /let opened_config: Vec<Vec<u8>> = \[([\s\S]*?)\]/.exec(seed)?.[1] ?? '';
    const baseline = /pub const WRITE_GATE_SCAN_BASELINE_KEY: &str = "([^"]+)";/.exec(readFileSync(join(root, 'lib.rs'), 'utf8'))?.[1];
    const names = [...block.matchAll(/"([^"]+)"|crate::WRITE_GATE_SCAN_BASELINE_KEY/g)].map((m) => m[1] ?? baseline);
    expect(names.length).toBeGreaterThan(0);
    expect(names).toEqual([...STORE_OPENED_CONFIG]);
  });
});

// Guards for any later change to how the follow child orders its work (a priority lane for the reconcile calls). They pin the
// order today's single chain gives, so a change that answers control calls sooner must keep every one of these cuts. They
// pass on the code as it is: they are guards, not tests written to fail first.
describe('guard: the follow child\'s one ordered chain', () => {
  /** A child on a store whose calls wait for a gate, so a test decides when each queued item ends. */
  function gated(dir: string) {
    const gates = new Map<string, () => void>();
    const log: string[] = [];
    const hold = (name: string): Promise<void> => { log.push(`${name}:start`); return new Promise<void>((resolve) => { gates.set(name, () => { log.push(`${name}:end`); resolve(); }); }); };
    const waits = new Set<string>();
    const maybeHold = async (name: string): Promise<void> => { if (waits.has(name)) await hold(name); else log.push(name); };
    const lines: Array<Record<string, unknown>> = [];
    const base = store();
    const child = new FollowChild({
      dir, owner: () => true, writeControl: (l) => lines.push(JSON.parse(l)), now: () => 1_000,
      store: async () => ({
        ...base,
        seedPlan: async () => { await maybeHold('seedPlan'); return base.seedPlan(); },
        replaceRelationRows: async (...a: Parameters<FollowStore['replaceRelationRows']>) => { await maybeHold(`apply-${String(a[2])}`); return RESULT; },
      } as FollowStore),
    });
    const release = async (name: string): Promise<void> => { gates.get(name)!(); for (let i = 0; i < 50; i++) await Promise.resolve(); };
    const settle = async (): Promise<void> => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
    return { child, log, lines, waits, release, settle };
  }
  const applyGen = (generation: number) => ({ ...apply(900), generation });

  async function validSession(o: { waits?: string[] } = {}) {
    const dir = tmp();
    writeSeedRecord(dir, SEED);
    writeShadowState(dir, STATE);
    const g = gated(dir);
    g.child.handle(rpc(1, 'watermark', { valid: true, since: 1_500 }));
    await g.child.pending();
    for (const w of o.waits ?? []) g.waits.add(w);
    return { dir, ...g };
  }

  test('a seal queued after a control call stands, and one queued before it is voided by it, as the chain orders them', async () => {
    for (const order of ['control call, then seal', 'seal, then control call'] as const) {
      const s = await validSession();
      if (order === 'control call, then seal') { s.child.handle(rpc(2, 'state')); s.child.handle({ t: 'seal', db_at: 'mark-1' }); } else { s.child.handle({ t: 'seal', db_at: 'mark-1' }); s.child.handle(rpc(2, 'state')); }
      await s.child.close();
      expect({ order, sealOnDisk: readFollowerFile(s.dir)!.seal !== undefined }).toEqual({ order, sealOnDisk: order === 'control call, then seal' });
    }
  });

  test('a control call already running when the seal arrives ends first; the seal is applied after it and stands', async () => {
    const s = await validSession({ waits: ['seedPlan'] });
    s.child.handle(rpc(2, 'seedPlan'));
    await s.settle();
    s.child.handle({ t: 'seal', db_at: 'mark-1' });
    await s.settle();
    expect(s.log).toEqual(['seedPlan:start']);
    expect(readFollowerFile(s.dir)!.seal).toBeUndefined(); // the seal has not run: it waits behind the call in flight
    await s.release('seedPlan');
    await s.child.close();
    expect(s.lines.find((l) => l.id === 2)).toMatchObject({ ok: true });
    expect(readFollowerFile(s.dir)!.seal).toBeDefined(); // the call's own revoke came first; the seal came after it
  });

  test('close waits for everything queued before it, so the last write of the file holds their effects', async () => {
    const s = await validSession({ waits: ['apply-7'] });
    s.child.handle(applyGen(7));
    await s.settle();
    let closed = false;
    const closing = s.child.close().then(() => { closed = true; });
    await s.settle();
    expect(closed).toBe(false);
    await s.release('apply-7');
    await closing;
    expect(readFollowerFile(s.dir)!.applied_rows).toBe(1);
  });

  test('an exclusive read runs after everything queued before it and before everything queued after it, and gives nothing when the change count moved', async () => {
    const s = await validSession({ waits: ['seedPlan'] });
    const stamp = (await (async () => { s.child.handle(rpc(3, 'barrier')); await s.child.pending(); return (s.lines.find((l) => l.id === 3) as { value: { stamp: number } }).value.stamp; })());
    s.child.handle(rpc(4, 'seedPlan'));
    await s.settle();
    let readGate!: () => void;
    const value = s.child.exclusive(stamp, async () => { s.log.push('read:start'); await new Promise<void>((resolve) => { readGate = resolve; }); s.log.push('read:end'); return 'seen'; });
    s.child.handle(applyGen(8)); // queued after the read
    await s.settle();
    expect(s.log).toEqual(['seedPlan:start']); // neither the read nor the later apply has started
    await s.release('seedPlan');
    await s.settle();
    expect(s.log).toEqual(['seedPlan:start', 'seedPlan:end', 'read:start']); // the read, not the apply, is next
    readGate();
    expect(await value).toBe('seen');
    await s.child.pending();
    expect(s.log).toEqual(['seedPlan:start', 'seedPlan:end', 'read:start', 'read:end', 'apply-8']);
    // The apply moved the change count: a read holding the old stamp is not run.
    let ran = false;
    expect(await s.child.exclusive(stamp, async () => { ran = true; return 'late'; })).toBeNull();
    expect(ran).toBe(false);
  });

  test('at the end of input a seal queued last is applied before the child ends, after the applies queued before it', async () => {
    const s = await validSession({ waits: ['apply-9'] });
    s.child.handle(applyGen(9));
    s.child.handle({ t: 'seal', db_at: 'mark-1' });
    await s.settle();
    let ended = false;
    const closing = s.child.close().then(() => { ended = true; });
    await s.settle();
    expect(ended).toBe(false); // the child does not end while the apply and the seal behind it are queued
    expect(readFollowerFile(s.dir)!.seal).toBeUndefined(); // the apply still holds the chain
    await s.release('apply-9');
    await closing;
    const file = readFollowerFile(s.dir)!;
    expect(file.applied_rows).toBe(1);
    expect(file.seal).toBeDefined();
    expect(file.seal_outcome).toMatchObject({ outcome: 'sealed' });
  });
});
