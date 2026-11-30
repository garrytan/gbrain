/**
 * The coverage benchmark's success test (scripts/bench/shadow-seed-coverage-gate.ts).
 *
 * Protects: a follower that stopped (stale heartbeat) or fell behind can still hold a valid watermark and a zero queue; that is
 * not coverage. Only a `following` owner in a known evidence epoch, with nothing open, is.
 * Regression it catches: a success test that reads the watermark and queue but not the follower state or the epoch, or one that
 * reads an unknown primary refresh count (no count recorded, as after a full pass whose refresh count failed) as zero.
 */
import { describe, expect, test } from 'bun:test';
import { coverageFromStatus } from '../scripts/bench/shadow-seed-coverage-gate.ts';

const status = (over: { state?: string; epoch?: string | null; valid?: boolean; refreshes?: number | null } = {}): Parameters<typeof coverageFromStatus>[0] => ({
  epoch_id: over.epoch === undefined ? 'epoch-1' : over.epoch,
  follower: { state: over.state ?? 'following', coverage_watermark: { valid: over.valid ?? true, invalidated_reason: null }, queue_depth: 0 },
  write_comparisons: { unresolved_replays: 0 },
  primary_refreshes: { nonterminal_rows: over.refreshes === undefined ? 0 : over.refreshes },
  reconcile: { state: 'ok' },
} as unknown as Parameters<typeof coverageFromStatus>[0]);

describe('coverageFromStatus', () => {
  test('a following owner in a known epoch with nothing open is covered', () => {
    expect(coverageFromStatus(status())).toEqual({ valid: true, reason: null, open: [] });
  });
  test.each(['stopped', 'behind', 'invalid', 'needs_reseed', 'not_seeded'])('a %s follower with a valid watermark and no queue is not covered', (state) => {
    const r = coverageFromStatus(status({ state }));
    expect(r.valid).toBe(false);
    expect(r.open).toContain(`follower:${state}`);
  });
  test('no evidence epoch is not covered', () => {
    const r = coverageFromStatus(status({ epoch: null }));
    expect(r.valid).toBe(false);
    expect(r.open).toContain('no_evidence_epoch');
  });
  // A full pass whose refresh count failed still restores the watermark (reconcile.ts), and a later clean dirty pass sets the
  // reconcile state to `ok`, so the count stays unknown (`null`) while everything else reads covered.
  test('an unknown primary refresh count is not covered', () => {
    const r = coverageFromStatus(status({ refreshes: null }));
    expect(r.valid).toBe(false);
    expect(r.open).toContain('nonterminal_refresh_rows:unknown');
  });
  test('a count that is not a whole number is not covered', () => {
    const r = coverageFromStatus(status({ refreshes: Number.NaN }));
    expect(r.valid).toBe(false);
    expect(r.open).toContain('nonterminal_refresh_rows:unknown');
  });
  test('open primary refresh rows are not covered', () => {
    const r = coverageFromStatus(status({ refreshes: 3 }));
    expect(r.valid).toBe(false);
    expect(r.open).toContain('nonterminal_refresh_rows:3');
  });
});
