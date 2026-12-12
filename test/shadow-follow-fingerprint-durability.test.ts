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
 * - A followed fact row whose fingerprint differs has its mismatch on disk before the row and its digest are committed;
 *   when that write fails nothing is committed and the relation is queued for a repair that checks it again.
 * - Every fact check, a failed probe and a probe reset are on disk before they are acknowledged, and while the file
 *   holds a mismatch or a failed probe no later write (the heartbeat, the close) replaces it without a flush.
 * - Fingerprint counters read from disk that are not whole numbers are not taken (never written back as NaN/null).
 * - A dirty pass for facts that fails for any reason is retried by itself.
 * - A failed allocator check is on disk, durably, before it is acknowledged, and later writes stay durable.
 * - The write that consumes a seal is durable while the file holds a mismatch, a failed probe or a failed allocator check.
 * - A client promoted to store owner holds a full obligation, as a new owner session does: coverage is invalid until a
 *   full pass that started after the promotion. That invalid coverage is on disk, durably, the moment the promotion is
 *   seen (before the store opens); a failed write is retried, durably and unthrottled, by every later write.
 * Regression it catches: an acknowledged mismatch lost to the one-second write throttle, erased by a promoted owner's
 * first write, or hidden by a row committed before its mismatch was recorded. Existing seal tests cover only the lag
 * evidence across a promotion.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { FollowChild, type FollowStore } from '../src/shadow/follow-child.ts';
import { Reconciler } from '../src/shadow/reconcile.ts';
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
  relationEntries: async () => [], allocatorCheck: async () => [], allocatorAdvance: async () => [], factFingerprints: async (texts) => texts.map(() => ({ fingerprint: 'a', fingerprint_v1: 'b' })),
  seedPlan: async () => ({ relations: [], carried: [], not_copied: [], gap_columns: [] }) as never, holdOwnerOnly: async () => false,
});

interface Session {
  child: FollowChild;
  /** Sends one call and waits for its answer only: no close and no tick, so nothing else is written (a kill right after). */
  send: (method: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
  /** Sends one call, then closes (every closing write done). */
  ask: (method: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** Every control line the child wrote (answers, and `dirty` notices for the reconciler). */
  lines: Array<Record<string, unknown>>;
}
function session(dir: string, owner: () => boolean = () => true, st: FollowStore = store()): Session {
  const lines: Array<Record<string, unknown>> = [];
  type Answer = { ok: boolean; value?: unknown; error?: { code: string } };
  // Each call's answer settles its own latch the moment the child writes it: no wall-clock deadline, so a slow runner only waits longer.
  const answers = new Map<unknown, (line: Answer) => void>();
  const control = (l: string): void => {
    const line = JSON.parse(l) as Record<string, unknown>;
    lines.push(line);
    answers.get(line.id)?.(line as Answer);
    answers.delete(line.id);
  };
  // The clock stands still, so after the first write every unforced write is held by the one-second throttle.
  const child = new FollowChild({ dir, store: async () => st, owner, writeControl: control, now: () => 1_000 });
  let id = 0;
  const send = (method: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    const n = ++id;
    const answer = new Promise<Answer>((resolve) => answers.set(n, resolve));
    child.handle({ t: 'rpc', id: n, method, args });
    return answer;
  };
  const ask = async (method: string, args: Record<string, unknown> = {}) => { const r = await send(method, args); await child.close(); return r.value; };
  return { child, send, ask, lines };
}

function brain(): string {
  const dir = tmp();
  writeSeedRecord(dir, SEED);
  writeShadowState(dir, STATE);
  return dir;
}

/** Criterion 7's row (state and the reason in its detail) on what status reads from follower.json now. */
function criterion7Row(dir: string): { state: string; detail: string } {
  const s = buildFollowStatus(dir, STATE, new Date(5_000));
  const doc = { fingerprints: s.fingerprints, allocators: s.allocators } as unknown as ShadowStatus;
  const row = evaluateReadiness(doc, new Date(5_000)).criteria.find((c) => c.n === 7)!;
  return { state: row.state, detail: row.detail };
}
/** Criterion 7's verdict alone. */
const criterion7 = (dir: string): string => criterion7Row(dir).state;
/** Criterion 7 passes only over at least one fingerprinted fact row, so every passing baseline checks one that matches. */
const NOT_RUN = 'no evidence: fingerprints.probe.state is not_run';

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
    // Only this brain's writes: another file's leftover follow child writing its own follower.json is not this check's write.
    const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation((d, f, o) => { if (d === dir) calls.push({ durable: o?.durable === true }); real(d, f, o); });
    try {
      expect((await s.send('factCheck', factCheck(OTHER))).ok).toBe(true);
      expect(calls).toEqual([{ durable: true }]);
      spy.mockImplementation(() => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
      const refused = await s.send('factCheck', factCheck(OTHER));
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe('fingerprint_unrecorded');
    } finally { spy.mockRestore(); }
  });
});

describe('a fact check whose durable record is refused', () => {
  test('still takes coverage away: the live watermark is invalid, and a restore from before the failure cannot give it back', async () => {
    const dir = brain();
    const s = session(dir);
    await s.ask('watermark', { valid: true, since: 1_500 });
    const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation(() => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
    try {
      const refused = await s.send('factCheck', factCheck(SAME));
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe('fingerprint_unrecorded');
      // Read through the request channel with no close in between: a close would write the file and change what is on disk.
      expect((await s.send('state')).value).toMatchObject({ valid: false, invalidated_reason: 'fact_fingerprint_failed' });
      // The clock stands at 1_000: a pass that started before the failure cannot settle it, one that started after can.
      expect((await s.send('watermark', { since: 900 })).value).toMatchObject({ valid: false });
      expect((await s.send('state')).value).toMatchObject({ valid: false });
    } finally { spy.mockRestore(); }
  });
});

describe('a client promoted to store owner', () => {
  /** An owner that verified the allocators, passed the probe and fingerprinted one matching fact row, and a client started then (its copy says the same). */
  async function ownerAndClient(): Promise<{ dir: string; a: Session; b: Session; promote: () => void }> {
    const dir = brain();
    const a = session(dir);
    await a.ask('watermark', { valid: true, since: 1_500 });
    await a.ask('allocatorCheck', { primaryMax: {} });
    await a.ask('probe', probe(SAME));
    await a.ask('factCheck', factCheck(SAME));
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
    expect(readFollowerFile(dir)!.fingerprints).toMatchObject({ checked_rows: 2, mismatches: 1 });
    expect(readFollowerFile(dir)!.probe.state).toBe('fail');
    expect(criterion7Row(dir)).toEqual({ state: 'fail', detail: 'the fingerprint probe failed (collation or server semantics differ); 1 fingerprint mismatches' });
    // Its own next check adds to the last owner's totals.
    await b.ask('factCheck', factCheck(OTHER));
    expect(readFollowerFile(dir)!.fingerprints).toMatchObject({ checked_rows: 3, mismatches: 2 });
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
      // Not a pass because the probe starts over, not only because no fact row is counted.
      expect(criterion7Row(dir)).toEqual({ state: 'missing', detail: NOT_RUN });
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
      expect(criterion7Row(dir)).toEqual({ state: 'missing', detail: NOT_RUN });
    }
  });
});

const ENOSPC = (): never => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
const factRow = (fp: FingerprintPair) => ({ t: 'apply', seq: 1, committed_at: 900, relation: 'facts', generation: 1, keys: [], rows: [{ fact: 'a fact' }], digests: [], fp: [fp] }) as never;
type Mark = { valid: boolean; invalidated_reason: string | null };
/** Records each follower.json write (durable or not) and each commit of followed rows, in order. */
function recorder(): { events: string[]; st: FollowStore; spy: ReturnType<typeof spyOn> } {
  const events: string[] = [];
  const real = followStatus.writeFollowerFile;
  // Only this file's own brains count: a child another test file left running (a killed rig's heartbeat) may write its
  // own follower.json in the middle of a test here, and the spy sees every write in the process.
  const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation((d, f, o) => { if (dirs.includes(d)) events.push(`write:${o?.durable === true}`); real(d, f, o); });
  const st = { ...store(), replaceRelationRows: async () => { events.push('commit'); return RESULT; } };
  return { events, st, spy };
}

describe('a followed fact row whose fingerprint differs', () => {
  test('has its mismatch on disk, durably, before the row and its digest are committed', async () => {
    const dir = brain();
    const { events, st, spy } = recorder();
    try {
      const s = session(dir, () => true, st);
      await s.ask('watermark', { valid: true, since: 1_500 });
      events.length = 0;
      s.child.handle(factRow(OTHER));
      expect((await s.send('state')).ok).toBe(true);
      expect(events.slice(0, 2)).toEqual(['write:true', 'commit']);
    } finally { spy.mockRestore(); }
  });

  test('is not committed when its mismatch cannot be written durably: the relation is queued for a repair that checks it again', async () => {
    const dir = brain();
    const { events, st, spy } = recorder();
    try {
      const s = session(dir, () => true, st);
      await s.ask('watermark', { valid: true, since: 1_500 });
      events.length = 0;
      spy.mockImplementation(ENOSPC);
      s.child.handle(factRow(OTHER));
      const state = await s.send('state');
      // Nothing committed: the store keeps the old row and digest, so the next pass for facts finds the row differs.
      expect(events).not.toContain('commit');
      expect(s.lines).toContainEqual({ t: 'dirty', relation: 'facts' });
      expect(state.value as Mark).toMatchObject({ valid: false, invalidated_reason: 'fingerprint_unrecorded' });
    } finally { spy.mockRestore(); }
  });
});

describe('fingerprint counters read from disk are whole numbers, or the evidence is not taken', () => {
  const BAD = [{}, { checked_rows: -1, mismatches: 0 }, { checked_rows: '3', mismatches: 0 }, { checked_rows: 2, mismatches: 1.5 }, { checked_rows: 2, mismatches: 0, relation_level_fact_writes: 'x' }];
  const whole = (dir: string): boolean => {
    const fp = readFollowerFile(dir)!.fingerprints;
    return Number.isSafeInteger(fp.checked_rows) && fp.checked_rows >= 0 && Number.isSafeInteger(fp.mismatches) && fp.mismatches >= 0;
  };

  test('a promoted owner never writes NaN or null counters from a malformed fingerprints object, and coverage is invalid', async () => {
    for (const bad of BAD) {
      const dir = brain();
      const a = session(dir);
      await a.ask('watermark', { valid: true, since: 1_500 });
      await a.ask('allocatorCheck', { primaryMax: {} });
      await a.ask('probe', probe(SAME));
      let promoted = false;
      const b = session(dir, () => promoted);
      writeFileSync(followerPath(dir), JSON.stringify({ ...readFollowerFile(dir)!, fingerprints: bad }));
      promoted = true;
      b.child.tick();
      expect(whole(dir)).toBe(true);
      await b.ask('factCheck', factCheck(OTHER));
      expect(whole(dir)).toBe(true);
      expect(readFollowerFile(dir)!.fingerprints.mismatches).toBeGreaterThanOrEqual(1);
      expect(readFollowerFile(dir)!.watermark.valid).toBe(false);
      expect(criterion7(dir)).not.toBe('pass');
    }
  });

  test('a new owner session never writes NaN or null counters from a malformed fingerprints object', async () => {
    for (const bad of BAD) {
      const dir = brain();
      const a = session(dir);
      await a.ask('watermark', { valid: true, since: 1_500 });
      writeFileSync(followerPath(dir), JSON.stringify({ ...readFollowerFile(dir)!, fingerprints: bad }));
      const c = session(dir);
      await c.ask('factCheck', factCheck(OTHER));
      expect(whole(dir)).toBe(true);
      expect(readFollowerFile(dir)!.fingerprints.mismatches).toBeGreaterThanOrEqual(1);
      expect(criterion7(dir)).not.toBe('pass');
    }
  });
});

describe('a failed probe, a reset probe and every fact check are on disk before they are acknowledged', () => {
  test('a worker killed right after acknowledging a failed probe does not leave the earlier passing probe on disk', async () => {
    const dir = brain();
    const a = session(dir);
    await a.ask('watermark', { valid: true, since: 1_500 });
    await a.ask('allocatorCheck', { primaryMax: {} });
    await a.ask('probe', probe(SAME));
    await a.ask('factCheck', factCheck(SAME));
    expect(criterion7(dir)).toBe('pass');
    expect((await a.send('probe', probe(OTHER))).ok).toBe(true);
    // Killed here: no tick, no close.
    expect(readFollowerFile(dir)!.probe.state).toBe('fail');
    expect(criterion7Row(dir)).toEqual({ state: 'fail', detail: 'the fingerprint probe failed (collation or server semantics differ)' });
  });

  test('a failed probe and a probe reset are written durably, and a failed write refuses them', async () => {
    const dir = brain();
    const s = session(dir);
    await s.ask('watermark', { valid: true, since: 1_500 });
    const { events, spy } = recorder();
    try {
      expect((await s.send('probe', probe(OTHER))).ok).toBe(true);
      expect(events).toEqual(['write:true']);
      events.length = 0;
      expect((await s.send('probeReset')).ok).toBe(true);
      expect(events).toEqual(['write:true']);
      spy.mockImplementation(ENOSPC);
      for (const [method, args] of [['probe', probe(OTHER)], ['probeReset', {}]] as const) {
        const refused = await s.send(method, args);
        expect(refused.ok).toBe(false);
        expect(refused.error?.code).toBe('fingerprint_unrecorded');
      }
    } finally { spy.mockRestore(); }
  });

  test('a fact check that matched is written durably too, and a failed write refuses it', async () => {
    const dir = brain();
    const s = session(dir);
    await s.ask('watermark', { valid: true, since: 1_500 });
    const { events, spy } = recorder();
    try {
      expect((await s.send('factCheck', factCheck(SAME))).ok).toBe(true);
      expect(events).toEqual(['write:true']);
      expect(readFollowerFile(dir)!.fingerprints).toMatchObject({ checked_rows: 1, mismatches: 0 });
      spy.mockImplementation(ENOSPC);
      const refused = await s.send('factCheck', factCheck(SAME));
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe('fingerprint_unrecorded');
    } finally { spy.mockRestore(); }
  });
});

describe('once follower.json holds a mismatch or a failed probe, no later write replaces it without a flush', () => {
  for (const [what, spoil] of [
    ['a mismatch', (s: Session) => s.send('factCheck', factCheck(OTHER))],
    ['a failed probe', (s: Session) => s.send('probe', probe(OTHER))],
  ] as const) {
    test(`the heartbeat and the closing write are durable while the file holds ${what}`, async () => {
      const dir = brain();
      const s = session(dir);
      await s.ask('watermark', { valid: true, since: 1_500 });
      expect((await spoil(s)).ok).toBe(true);
      const { events, spy } = recorder();
      try {
        s.child.tick();
        await s.child.close();
        expect(events.length).toBeGreaterThan(0);
        expect(events.every((e) => e === 'write:true')).toBe(true);
      } finally { spy.mockRestore(); }
    });
  }

  test('a clean heartbeat stays a plain write (no flush while there is nothing a loss could hide)', async () => {
    const dir = brain();
    const s = session(dir);
    await s.ask('watermark', { valid: true, since: 1_500 });
    const { events, spy } = recorder();
    try {
      s.child.tick();
      expect(events).toEqual(['write:false']);
    } finally { spy.mockRestore(); }
  });
});

describe('a dirty pass for facts that fails is retried by itself', () => {
  const NO_READS = { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => undefined };
  /** Waits for the retry with no wall-clock deadline of its own: the test's timeout bounds it, so a slow runner only waits longer. */
  const waitUntil = async (done: () => boolean): Promise<void> => {
    while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  test('a pass that fails before its fact check (the state call) queues the relations again and retries them', async () => {
    const dir = tmp();
    let states = 0;
    const rpc = (async (method: string) => {
      if (method === 'state') states++;
      throw Object.assign(new Error('busy'), { code: 'store_busy' });
    }) as never;
    const r = new Reconciler({ dir, rpc, reads: NO_READS as never, retryMs: { first: 10, max: 20 } });
    try {
      const pass = await r.run('dirty', ['facts']);
      expect(pass.error).toContain('store_busy');
      await waitUntil(() => states >= 2);
      expect(states).toBeGreaterThanOrEqual(2);
    } finally { r.stop(); await r.idle(2_000); }
  });

  test('a pass whose probe fails queues the relations again and retries them', async () => {
    const dir = tmp();
    let probes = 0;
    let reads = 0;
    const rpc = (async (method: string) => {
      if (method === 'state') return { valid: false, through: null, invalidated_reason: 'relation_dirty' };
      if (method === 'seedPlan') return { relations: [], carried: [], not_copied: [], gap_columns: [] };
      if (method === 'probeReset') return {};
      throw Object.assign(new Error(`unexpected ${method}`), { code: 'unexpected' });
    }) as never;
    // Each pass reads twice: the primary's tables (none), then the probe, which fails.
    const read = async () => { reads++; if (reads % 2 === 1) return []; probes++; throw Object.assign(new Error('refused'), { code: 'probe_refused' }); };
    const r = new Reconciler({ dir, rpc, reads: { pauseMs: 0, read, close: async () => undefined } as never, retryMs: { first: 10, max: 20 } });
    try {
      const pass = await r.run('dirty', ['facts']);
      expect(pass.error).toBe('probe:probe_refused');
      await waitUntil(() => probes >= 2);
      expect(probes).toBeGreaterThanOrEqual(2);
    } finally { r.stop(); await r.idle(2_000); }
  });

  test('a failed dirty pass that holds no facts is not retried by itself (the next write or full pass repairs it)', async () => {
    const dir = tmp();
    let states = 0;
    const rpc = (async (method: string) => {
      if (method === 'state') states++;
      throw Object.assign(new Error('busy'), { code: 'store_busy' });
    }) as never;
    const r = new Reconciler({ dir, rpc, reads: NO_READS as never, retryMs: { first: 10, max: 20 } });
    try {
      await r.run('dirty', ['pages']);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(states).toBe(1);
    } finally { r.stop(); await r.idle(2_000); }
  });
});

describe('a failed allocator check is on disk before it is acknowledged', () => {
  /** A store whose allocator check and allocator advance pass until `fail` is set. */
  const allocators = (): { st: FollowStore; fail: () => void } => {
    let ok = true;
    return { st: { ...store(), allocatorCheck: async () => [{ ok }] as never, allocatorAdvance: async () => [{ ok }] as never }, fail: () => { ok = false; } };
  };

  test('a worker killed right after acknowledging a failed allocator check does not leave the earlier verified check on disk', async () => {
    const dir = brain();
    const { st, fail } = allocators();
    const a = session(dir, () => true, st);
    await a.ask('watermark', { valid: true, since: 1_500 });
    await a.ask('allocatorCheck', { primaryMax: {} });
    await a.ask('probe', probe(SAME));
    await a.ask('factCheck', factCheck(SAME));
    expect(criterion7(dir)).toBe('pass');
    fail();
    expect((await a.send('allocatorCheck', { primaryMax: {} })).ok).toBe(true);
    // Killed here: no tick, no close.
    expect(readFollowerFile(dir)!.allocators.verified).toBe(false);
    expect(criterion7Row(dir)).toEqual({ state: 'fail', detail: 'allocator verification has not passed' });
  });

  test('a worker killed right after acknowledging a failed allocator advance does not leave the earlier verified check on disk', async () => {
    const dir = brain();
    const { st, fail } = allocators();
    const a = session(dir, () => true, st);
    await a.ask('watermark', { valid: true, since: 1_500 });
    await a.ask('allocatorAdvance', { primaryFloor: {} });
    await a.ask('probe', probe(SAME));
    await a.ask('factCheck', factCheck(SAME));
    expect(criterion7(dir)).toBe('pass');
    fail();
    expect((await a.send('allocatorAdvance', { primaryFloor: {} })).ok).toBe(true);
    // Killed here: no tick, no close.
    expect(readFollowerFile(dir)!.allocators.verified).toBe(false);
    expect(criterion7Row(dir)).toEqual({ state: 'fail', detail: 'allocator verification has not passed' });
  });

  test('a failed allocator advance is written durably, and a failed write refuses it', async () => {
    const dir = brain();
    const { st, fail } = allocators();
    const s = session(dir, () => true, st);
    await s.ask('watermark', { valid: true, since: 1_500 });
    fail();
    const { events, spy } = recorder();
    try {
      expect((await s.send('allocatorAdvance', { primaryFloor: {} })).ok).toBe(true);
      expect(events).toEqual(['write:true']);
      spy.mockImplementation(ENOSPC);
      const refused = await s.send('allocatorAdvance', { primaryFloor: {} });
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe('fingerprint_unrecorded');
    } finally { spy.mockRestore(); }
  });

  test('a failed allocator check is written durably, a failed write refuses it, and later writes stay durable', async () => {
    const dir = brain();
    const { st, fail } = allocators();
    const s = session(dir, () => true, st);
    await s.ask('watermark', { valid: true, since: 1_500 });
    fail();
    const { events, spy } = recorder();
    try {
      expect((await s.send('allocatorCheck', { primaryMax: {} })).ok).toBe(true);
      expect(events).toEqual(['write:true']);
      events.length = 0;
      s.child.tick();
      expect(events).toEqual(['write:true']);
      spy.mockImplementation(ENOSPC);
      const refused = await s.send('allocatorCheck', { primaryMax: {} });
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe('fingerprint_unrecorded');
    } finally { spy.mockRestore(); }
  });
});

describe('taking a seal over keeps flushed evidence flushed', () => {
  for (const [what, method, args, failing] of [
    ['a mismatch', 'factCheck', factCheck(OTHER), false],
    ['a failed probe', 'probe', probe(OTHER), false],
    ['a failed allocator check', 'allocatorCheck', { primaryMax: {} }, true],
  ] as const) {
    test(`the write that consumes the seal is durable while the file holds ${what}`, async () => {
      const dir = brain();
      const st = failing ? { ...store(), allocatorCheck: async () => [{ ok: false }] as never } : store();
      const a = session(dir, () => true, st);
      await a.ask('watermark', { valid: true, since: 1_500 });
      await a.ask(method, args);
      a.child.handle({ t: 'seal', db_at: 'mark-1' } as never);
      await a.child.close();
      expect(readFollowerFile(dir)!.seal).toBeDefined();
      const { events, spy } = recorder();
      try {
        session(dir);
        expect(readFollowerFile(dir)!.seal_outcome?.outcome).toBe('taken');
        expect(events[0]).toBe('write:true');
      } finally { spy.mockRestore(); }
    });
  }
});

describe('a client promoted to store owner holds a full obligation, as a new owner session does', () => {
  test('coverage is invalid after the promotion until a full pass that started after it, so a write the last owner left unrepaired is never shown covered', async () => {
    const dir = brain();
    const a = session(dir);
    await a.ask('watermark', { valid: true, since: 1_500 });
    let promoted = false;
    const b = session(dir, () => promoted); // a client: its start-time copy shows valid coverage
    // The last owner gets a write a table recheck must repair, then its process is gone before that pass.
    a.child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'facts', committed_at: 900 } as never);
    await a.child.close();
    expect(readFollowerFile(dir)!.watermark.valid).toBe(false);
    promoted = true;
    b.child.tick();
    expect(readFollowerFile(dir)!.watermark.valid).toBe(false);
    // A pass for other relations, or one that started before the promotion, settles nothing.
    await b.ask('watermark', { valid: true, since: 1_500, relations: ['pages'] });
    expect(readFollowerFile(dir)!.watermark.valid).toBe(false);
    await b.ask('watermark', { valid: true, since: 900 });
    expect(readFollowerFile(dir)!.watermark.valid).toBe(false);
    // A full pass that started after it does.
    await b.ask('watermark', { valid: true, since: 1_500 });
    expect(readFollowerFile(dir)!.watermark.valid).toBe(true);
  });

  /** An owner whose valid coverage is on disk, and a client started then whose store never opens (it is opening when killed). */
  async function promotedWhileOpening(evidence = false, row = true): Promise<{ dir: string; child: FollowChild; promote: () => void }> {
    const dir = brain();
    const a = session(dir);
    await a.ask('watermark', { valid: true, since: 1_500 });
    expect(readFollowerFile(dir)!.watermark.valid).toBe(true);
    if (evidence) {
      await a.ask('allocatorCheck', { primaryMax: {} });
      await a.ask('probe', probe(SAME));
      if (row) {
        await a.ask('factCheck', factCheck(SAME));
        expect(criterion7(dir)).toBe('pass');
      } else {
        expect(criterion7Row(dir)).toEqual({ state: 'missing', detail: 'no evidence: zero fact rows were fingerprinted this epoch' });
      }
    }
    let promoted = false;
    const child = new FollowChild({ dir, store: () => new Promise<FollowStore | null>(() => {}), owner: () => promoted, writeControl: () => {}, now: () => 1_000 });
    return { dir, child, promote: () => { promoted = true; } };
  }
  const coverage = (dir: string) => buildFollowStatus(dir, STATE, new Date(5_000)).follower.coverage_watermark;

  test('writes its invalid coverage to disk, durably, the moment it is promoted: killed while its store opens, follower.json and status both say not valid', async () => {
    const { dir, child, promote } = await promotedWhileOpening();
    const real = followStatus.writeFollowerFile;
    const calls: boolean[] = [];
    const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation((d, f, o) => { if (d === dir) calls.push(o?.durable === true); real(d, f, o); });
    try {
      promote();
      child.handle({ t: 'rpc', id: 1, method: 'factCheck', args: factCheck(SAME) });
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Killed here: the store never opened, no answer, no tick, no close.
      expect(calls[0]).toBe(true);
      expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: false, invalidated_reason: 'owner_promoted' });
      expect(coverage(dir).valid).toBe(false);
    } finally { spy.mockRestore(); }
  });

  test('a fact write that promotes it still reaches disk with its count and lag sample: killed right after, criterion 7 does not pass', async () => {
    // No fact row fingerprinted before: a matching row would carry checked_rows 1 across the promotion and rightly
    // let criterion 7 pass, so the write's own count is what this checks, by the reason criterion 7 gives.
    const { dir, child, promote } = await promotedWhileOpening(true, false);
    promote();
    // The fact write is what makes it the owner: the promotion's own write goes out first, then this event's.
    child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'facts', committed_at: 900 } as never);
    await child.pending();
    // Killed here: no tick, no close.
    const disk = readFollowerFile(dir)!;
    expect(disk.fingerprints).toMatchObject({ checked_rows: 0, mismatches: 0, relation_level_fact_writes: 1 });
    expect(disk.pending_lag).toEqual({ facts: { first: 900, n: 1 } });
    expect(disk.watermark).toMatchObject({ valid: false, invalidated_reason: 'owner_promoted' });
    expect(criterion7Row(dir)).toEqual({ state: 'missing', detail: 'no evidence: 1 fact writes this epoch were rechecked table-level and no fact row was fingerprinted' });
  });

  test('when that write fails it never reports valid, and every later write is durable and unthrottled until one lands', async () => {
    const { dir, child, promote } = await promotedWhileOpening();
    const real = followStatus.writeFollowerFile;
    const calls: boolean[] = [];
    const spy = spyOn(followStatus, 'writeFollowerFile').mockImplementation(ENOSPC);
    try {
      promote();
      child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'pages', committed_at: 900 } as never);
      await child.pending();
      spy.mockImplementation((d, f, o) => { calls.push(o?.durable === true); real(d, f, o); });
      // The next write is an unforced one inside the one-second throttle (the clock stands still): it still goes out, flushed.
      child.handle({ t: 'watermark', valid: false, reason: 'relation_dirty', relation: 'tags', committed_at: 900 } as never);
      await child.pending();
      expect(calls).toEqual([true]);
      expect(readFollowerFile(dir)!.watermark).toMatchObject({ valid: false, invalidated_reason: 'owner_promoted' });
      expect(coverage(dir).valid).toBe(false);
    } finally { spy.mockRestore(); }
  });
});
