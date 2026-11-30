/**
 * The opt-in swap's short shadow, as the maintainer's B1 ruling of 2026-11-29 4:07 PM PST left it ("Do it", master
 * #10726): criterion 1's minimum shadow duration is 2 days for EVERY brain without managed storage, and the override
 * expires at the end of Sun 2026-12-13 PST; after that 14 days stand again. It replaced A1 (the Nov 25 ruling's 5 days
 * until the end of Dec 8 PST), which this file used to pin.
 *
 * Authoring gate (docs/TESTING.md): (1) protects criterion 1 of the swap readiness verdict during the short-shadow
 * window: which brains get 2 days, until when, and that shadow days still count only on the exact Rust build.
 * (2) Fails when the override applies to a managed-storage brain or to one brain only, when it still applies after the
 * end of Dec 13 PST or stops before it, when the verdict ignores the policy in force, when a renamed or re-dated
 * override restarts a running shadow clock (the evidence epoch must not move), or when a new Rust build keeps the old
 * epoch's days. (3) The policy freeze test pins the hash and the shipped override's fields; nothing else checks the
 * override's reach or end. (4) No seam: the shipped policy, the real evaluator, and a real evidence epoch in a temp
 * directory.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { policyHash, policyInForce, READINESS_POLICY } from '../src/core/engine-swap/policy.ts';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { ensureEpoch, type EpochInputs } from '../src/shadow/evidence-epoch.ts';

/** The end of Sun 2026-12-13 in Pacific time (PST, UTC-8). */
const END_OF_DEC_13_PST = '2026-12-14T08:00:00.000Z';
/** An unmanaged brain: the only kind the override reaches. */
const UNMANAGED = { managed: false };
const OWNER = '11111111-1111-4111-8111-111111111111';
const ANOTHER = '22222222-2222-4222-8222-222222222222';

function doc(startedAt: string): ShadowStatus {
  return {
    epoch_id: 'e1', epoch_started_at: startedAt,
    follower: { state: 'following', lag_ms: 0, lag_ms_p99_24h: 900, lag_ms_p99_epoch: 1200, queue_depth: 0, applied_rows: 5000, coverage_watermark: { valid: true, through: 'x', invalidated_reason: null } },
    reconcile: { state: 'idle', consecutive_clean_full_passes: 3, last_clean_full_pass_at: null },
    seed: { seed_id: 's', finished_at: startedAt, unseeded_gap_rows_total: 0 },
  };
}
/** The document as read at `now`: its newest clean full pass finished an hour earlier, so the pass-age rule (master #10635) holds. */
const at = (d: ShadowStatus, now: Date): ShadowStatus => ({ ...d, reconcile: { ...d.reconcile, last_clean_full_pass_at: new Date(now.getTime() - 3_600_000).toISOString() } });
const criterion1 = (d: ShadowStatus, now: Date, brainId: string | null) =>
  evaluateReadiness(at(d, now), now, policyInForce(READINESS_POLICY, brainId, now, UNMANAGED)).criteria.find(c => c.n === 1)!;

describe('the opt-in short shadow: 2 days for every brain without managed storage until the end of Dec 13 PST', () => {
  test('the shipped override is bound to no brain, gives 2 days and quotes the B1 ruling', () => {
    const o = READINESS_POLICY.overrides![0]!;
    expect(o.brain_ref).toBeNull();
    expect(o.shadow_min).toEqual({ kind: 'days', days: 2 });
    expect(o.expires).toBe(END_OF_DEC_13_PST);
    expect(o.ruling.place).toContain('B1');
  });

  test('a brain that is not the owner\'s gets 2 days too, and so does a brain with no persistence identity', () => {
    const now = new Date('2026-12-03T17:00:00Z');
    for (const id of [OWNER, ANOTHER, null]) {
      const p = policyInForce(READINESS_POLICY, id, now, UNMANAGED);
      expect({ id, applies: p.override?.applies, days: p.policy.shadow_min }).toEqual({ id, applies: true, days: { kind: 'days', days: 2, expires: END_OF_DEC_13_PST } });
      expect(p.text).toContain('2 days');
    }
    // 3.5 days in the epoch passes criterion 1 for a non-owner brain; 1.5 days does not.
    expect(criterion1(doc('2026-11-30T05:00:00Z'), now, ANOTHER).state).toBe('pass');
    const short = criterion1(doc('2026-12-02T05:00:00Z'), now, ANOTHER);
    expect(short.state).toBe('fail');
    expect(short.detail).toContain('of 2 days');
  });

  test('a brain with managed storage, or one whose managed mode is unknown, never gets the override: 14 days stand', () => {
    const now = new Date('2026-12-03T17:00:00Z');
    for (const managed of [true, undefined as unknown as boolean]) {
      const p = policyInForce(READINESS_POLICY, ANOTHER, now, { managed });
      expect(p.override).toMatchObject({ applies: false, why: 'managed' });
      expect(p.policy.shadow_min).toEqual({ kind: 'days', days: 14 });
    }
  });

  test('the override ends at the end of Dec 13 PST: 14 days stand from that instant on', () => {
    const last = new Date(Date.parse(END_OF_DEC_13_PST) - 1);
    const after = new Date(END_OF_DEC_13_PST);
    expect(policyInForce(READINESS_POLICY, ANOTHER, last, UNMANAGED).override?.applies).toBe(true);
    const p = policyInForce(READINESS_POLICY, ANOTHER, after, UNMANAGED);
    expect(p.override).toMatchObject({ applies: false, why: 'expired' });
    // Six days in the epoch passes at the last instant of Dec 13 PST and fails one millisecond later, against 14 days.
    const six = doc(new Date(Date.parse(END_OF_DEC_13_PST) - 6 * 86_400_000).toISOString());
    expect(criterion1(six, last, ANOTHER).state).toBe('pass');
    const late = criterion1(six, after, ANOTHER);
    expect(late.state).toBe('fail');
    expect(late.detail).toContain('of 14 days');
    // Late on Dec 13 PST (still Dec 13 locally, already Dec 14 in UTC) the override still applies.
    expect(policyInForce(READINESS_POLICY, ANOTHER, new Date('2026-12-14T07:30:00Z'), UNMANAGED).override?.applies).toBe(true);
  });

  test('every other criterion still gates: a 6-day epoch with a lagging follower fails criterion 1', () => {
    const now = new Date('2026-12-04T00:00:00Z');
    const d = doc('2026-11-28T00:00:00Z');
    d.follower!.lag_ms_p99_epoch = 90_000;
    expect(criterion1(d, now, ANOTHER).state).toBe('fail');
    expect(evaluateReadiness(at(d, now), now, policyInForce(READINESS_POLICY, ANOTHER, now, UNMANAGED)).verdict).toBe('NOT READY');
  });
});

describe('shadow days count only on the exact Rust build', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const inputs = (addon: string): EpochInputs => ({
    seed_id: 's', rust_addon_sha256: addon, comparator_version: 1, adapter_version: 'a1', capability_set_hash: 'caps',
    readiness_policy_hash: policyHash(READINESS_POLICY),
  });

  test('a new Rust build opens a new epoch, and criterion 1 counts its days from the new start, override or not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-policy-dec3-'));
    dirs.push(dir);
    const first = ensureEpoch(dir, inputs('a'.repeat(64)), Date.parse('2026-11-27T00:00:00Z'));
    const same = ensureEpoch(dir, inputs('a'.repeat(64)), Date.parse('2026-12-02T00:00:00Z'));
    expect(same.epoch_id).toBe(first.epoch_id);
    const rebuilt = ensureEpoch(dir, inputs('b'.repeat(64)), Date.parse('2026-12-02T00:00:00Z'));
    expect(rebuilt.epoch_id).not.toBe(first.epoch_id);
    expect(rebuilt.started_at).toBe('2026-12-02T00:00:00.000Z');
    const now = new Date('2026-12-03T12:00:00Z'); // the first epoch is 6.5 days old, the rebuilt one 1.5
    expect(criterion1(doc(first.started_at), now, ANOTHER).state).toBe('pass');
    expect(criterion1(doc(rebuilt.started_at), now, ANOTHER).state).toBe('fail');
  });

  test('renaming or re-dating the override leaves the evidence epoch input unchanged, so no running shadow restarts', () => {
    const o = READINESS_POLICY.overrides![0]!;
    const before = policyHash(READINESS_POLICY);
    expect(policyHash({ ...READINESS_POLICY, overrides: [{ ...o, id: 'renamed', expires: '2027-01-01T00:00:00.000Z' }] })).toBe(before);
    expect(policyHash({ ...READINESS_POLICY, overrides: [] })).toBe(before);
  });
});
