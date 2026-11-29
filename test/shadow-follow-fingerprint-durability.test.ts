/**
 * Shadow follow: the fingerprint evidence engine swap criterion 7 reads (follower.json `fingerprints`, `probe`,
 * `allocators`) is never lost in a way that lets the criterion pass. The follow child runs against a fake store.
 *
 * Protects:
 * - A fingerprint check that found a mismatch (a reconcile `factCheck`, or a followed fact row) is on disk, written
 *   durably, before anything moves on: a worker killed right after the acknowledgement keeps it. A durable write that
 *   fails refuses the check, so reconcile does not rewrite the rows and checks them again.
 * - A client promoted to store owner takes the last owner's fingerprint evidence from disk instead of writing back its
 *   own startup copy. When that file is missing, unreadable, or of another seed or evidence epoch, the promoted owner
 *   assumes nothing: the probe and allocator results start over and coverage is invalid, so criterion 7 cannot pass
 *   until a full pass earns them again.
 * Regression it catches: an acknowledged mismatch lost to the one-second write throttle, or erased by a promoted
 * owner's first write. Existing seal tests cover only the lag evidence across a promotion.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { FollowChild, type FollowStore } from '../src/shadow/follow-child.ts';
import { PROBE_CORPUS, type FingerprintPair } from '../src/shadow/fingerprints.ts';
import * as followStatus from '../src/shadow/follow-status.ts';
import { buildFollowStatus, followerPath, readFollowerFile } from '../src/shadow/follow-status.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, writeShadowState, type ShadowState } from '../src/shadow/state.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-follow-fp-')); dirs.push(d); return d; };

const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const STATE = { version: SHADOW_STATE_VERSION, enabled: true, started_at: 'state-start-1', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'postgres' } as ShadowState;
const RESULT = { upserted: 1, deleted: 0, skipped_older: 0, displaced: 0, dropped: 0, unmapped_columns: [], losses: {} };
/** The store fingerprints every text as ('a', 'b'). */
const SAME: FingerprintPair = ['a', 'b'];
const OTHER: FingerprintPair = ['z', 'z'];
const store = (): FollowStore => ({
  replaceRelationRows: async () => RESULT, replaceInterval: async () => RESULT, relationDigest: async () => ({ rows: 0, digest: '' }),
  relationEntries: async () => [], allocatorCheck: async () => [], factFingerprints: async (texts) => texts.map(() => ({ fingerprint: 'a', fingerprint_v1: 'b' })),
  seedPlan: async () => ({ relations: [], carried: [], not_copied: [], gap_columns: [] }) as never,
});

interface Session {
  child: FollowChild;
  /** Sends one call and waits for its answer only: no close and no tick, so nothing else is written (a kill right after). */
  send: (method: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
  /** Sends one call, then closes (every closing write done). */
  ask: (method: string, args?: Record<string, unknown>) => Promise<unknown>;
}
function session(dir: string, owner: () => boolean = () => true): Session {
  const lines: Array<Record<string, unknown>> = [];
  // The clock stands still, so after the first write every unforced write is held by the one-second throttle.
  const child = new FollowChild({ dir, store: async () => store(), owner, writeControl: (l) => lines.push(JSON.parse(l)), now: () => 1_000 });
  let id = 0;
  const send = async (method: string, args: Record<string, unknown> = {}) => {
    const n = ++id;
    child.handle({ t: 'rpc', id: n, method, args });
    for (let i = 0; i < 500; i++) {
      const line = lines.find((l) => l.id === n);
      if (line) return line as { ok: boolean; value?: unknown; error?: { code: string } };
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error(`no answer to ${method}`);
  };
  const ask = async (method: string, args: Record<string, unknown> = {}) => { const r = await send(method, args); await child.close(); return r.value; };
  return { child, send, ask };
}

function brain(): string {
  const dir = tmp();
  writeSeedRecord(dir, SEED);
  writeShadowState(dir, STATE);
  return dir;
}

/** Criterion 7's verdict on what status reads from follower.json now. */
function criterion7(dir: string): string {
  const s = buildFollowStatus(dir, STATE, new Date(5_000));
  const doc = { fingerprints: s.fingerprints, allocators: s.allocators } as unknown as ShadowStatus;
  return evaluateReadiness(doc, new Date(5_000)).criteria.find((c) => c.n === 7)!.state;
}

const factCheck = (pair: FingerprintPair) => ({ texts: ['a fact'], sql: [pair] });
const probe = (pair: FingerprintPair) => ({ sql: PROBE_CORPUS.map(() => [...pair]) });

describe('a fingerprint mismatch is on disk before it is acknowledged', () => {
  test('a worker killed right after acknowledging a reconcile fact check that found a mismatch keeps the mismatch', async () => {
    const dir = brain();
    const s = session(dir);
    await s.ask('watermark', { valid: true, since: 1_500 }); // writes follower.json now: the next unforced write waits a second
    const r = await s.send('factCheck', factCheck(OTHER));
    expect(r.ok).toBe(true);
    // Killed here: no tick, no close.
    expect(readFollowerFile(dir)!.fingerprints).toMatchObject({ checked_rows: 1, mismatches: 1 });
    expect(criterion7(dir)).not.toBe('pass');
  });

  test('a worker killed right after applying a followed fact row whose fingerprint differs keeps the mismatch', async () => {
    const dir = brain();
    const s = session(dir);
    await s.ask('watermark', { valid: true, since: 1_500 });
    s.child.handle({ t: 'apply', seq: 1, committed_at: 900, relation: 'facts', generation: 1, keys: [], rows: [{ fact: 'a fact' }], digests: [], fp: [OTHER] } as never);
    expect((await s.send('state')).ok).toBe(true); // answered after the apply: calls run in order
    expect(readFollowerFile(dir)!.fingerprints).toMatchObject({ checked_rows: 1, mismatches: 1 });
  });

  test('the mismatch is written durably (fsync of the file and the directory) before the acknowledgement, and a failed write refuses the check', async () => {
    const dir = brain();
    const s = session(dir);
    await s.ask('watermark', { valid: true, since: 1_500 });
    const real = followStatus.writeFollowerFile;
    const calls: Array<{ durable: boolean }> = [];
    const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation((d, f, o) => { calls.push({ durable: o?.durable === true }); real(d, f, o); });
    try {
      expect((await s.send('factCheck', factCheck(OTHER))).ok).toBe(true);
      expect(calls).toEqual([{ durable: true }]);
      // A check that matched needs no durable write: its rows only add positive evidence, which a loss can only lower.
      calls.length = 0;
      expect((await s.send('factCheck', factCheck(SAME))).ok).toBe(true);
      expect(calls.filter((c) => c.durable)).toEqual([]);
      spy.mockImplementation(() => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
      const refused = await s.send('factCheck', factCheck(OTHER));
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe('fingerprint_unrecorded');
    } finally { spy.mockRestore(); }
  });
});

describe('a client promoted to store owner', () => {
  /** An owner that verified the allocators and passed the probe, and a client started then (its copy says the same). */
  async function ownerAndClient(): Promise<{ dir: string; a: Session; b: Session; promote: () => void }> {
    const dir = brain();
    const a = session(dir);
    await a.ask('watermark', { valid: true, since: 1_500 });
    await a.ask('allocatorCheck', { primaryMax: {} });
    await a.ask('probe', probe(SAME));
    expect(criterion7(dir)).toBe('pass');
    let promoted = false;
    const b = session(dir, () => promoted);
    return { dir, a, b, promote: () => { promoted = true; } };
  }

  test('keeps the last owner\'s fingerprint mismatches and failed probe: its first owner write does not put back its startup copy', async () => {
    const { dir, a, b, promote } = await ownerAndClient();
    await a.ask('factCheck', factCheck(OTHER));
    await a.ask('probe', probe(OTHER));
    expect(readFollowerFile(dir)!.fingerprints.mismatches).toBe(1);
    expect(readFollowerFile(dir)!.probe.state).toBe('fail');
    // The owner's process is gone; the client becomes the owner and writes follower.json for the first time.
    promote();
    b.child.tick();
    expect(readFollowerFile(dir)!.fingerprints).toMatchObject({ checked_rows: 1, mismatches: 1 });
    expect(readFollowerFile(dir)!.probe.state).toBe('fail');
    expect(criterion7(dir)).toBe('fail');
    // Its own next check adds to the last owner's totals.
    await b.ask('factCheck', factCheck(OTHER));
    expect(readFollowerFile(dir)!.fingerprints).toMatchObject({ checked_rows: 2, mismatches: 2 });
  });

  for (const [what, spoil] of [
    ['missing', (dir: string) => { rmSync(followerPath(dir)); }],
    ['unreadable', (dir: string) => { writeFileSync(followerPath(dir), '{"version":1,"seed_id":'); }],
    ['of another seed', (dir: string) => { writeFileSync(followerPath(dir), JSON.stringify({ ...readFollowerFile(dir)!, seed_id: 'seed-0' })); }],
  ] as const) {
    test(`assumes no evidence when the last owner's follower.json is ${what}: criterion 7 cannot pass and coverage is invalid`, async () => {
      const { dir, a, b, promote } = await ownerAndClient();
      await a.ask('factCheck', factCheck(OTHER)); // a mismatch the last owner wrote, now lost with the file
      spoil(dir);
      promote();
      b.child.tick();
      const disk = readFollowerFile(dir)!;
      expect(disk.probe.state).toBe('not_run');
      expect(disk.allocators.verified).toBe(false);
      expect(disk.watermark.valid).toBe(false);
      expect(disk.watermark.invalidated_reason).toBe('promoted_evidence_unreadable');
      expect(criterion7(dir)).not.toBe('pass');
    });
  }

  test('a new owner session that finds follower.json missing or unreadable starts with no evidence (criterion 7 is not a pass)', async () => {
    for (const spoil of [(dir: string) => { rmSync(followerPath(dir)); }, (dir: string) => { writeFileSync(followerPath(dir), 'not json'); }]) {
      const { dir, a } = await ownerAndClient();
      await a.ask('factCheck', factCheck(OTHER));
      spoil(dir);
      const c = session(dir);
      c.child.tick();
      const disk = readFollowerFile(dir)!;
      expect(disk.probe.state).toBe('not_run');
      expect(disk.allocators.verified).toBe(false);
      expect(disk.watermark.valid).toBe(false);
      expect(criterion7(dir)).not.toBe('pass');
    }
  });
});
