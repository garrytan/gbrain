/**
 * Whether a follow status counts as covered, for the coverage benchmark (shadow-seed-coverage.ts).
 * Covered needs a live owner that is keeping up (`following`, which `buildFollowStatus` reports only for a fresh heartbeat with
 * no lag) in a known evidence epoch, as well as a valid watermark and nothing open. A stopped or behind follower can still hold
 * a valid watermark and a zero queue, and must not read as success. An unknown primary refresh count is open, not zero.
 */
import type { FollowStatus } from '../../src/shadow/follow-status.ts';

export interface Coverage { valid: boolean; reason: string | null; open: string[] }

export function coverageFromStatus(s: Pick<FollowStatus, 'epoch_id' | 'follower' | 'write_comparisons' | 'primary_refreshes' | 'reconcile'>): Coverage {
  const w = s.follower.coverage_watermark;
  const open: string[] = [];
  if (s.follower.state !== 'following') open.push(`follower:${s.follower.state}`);
  if (!s.epoch_id) open.push('no_evidence_epoch');
  if (!w.valid) open.push(`watermark_invalid:${w.invalidated_reason ?? 'unknown'}`);
  if (s.follower.queue_depth > 0) open.push(`follower_queue:${s.follower.queue_depth}`);
  if ((s.write_comparisons.unresolved_replays ?? 0) > 0) open.push(`unresolved_replays:${s.write_comparisons.unresolved_replays}`);
  // An unknown count (no full pass recorded one, or its count query failed while its watermark still restored) is open, not zero.
  const refreshes = s.primary_refreshes.nonterminal_rows;
  if (refreshes === null || !Number.isInteger(refreshes) || refreshes < 0) open.push('nonterminal_refresh_rows:unknown');
  else if (refreshes > 0) open.push(`nonterminal_refresh_rows:${refreshes}`);
  if (s.reconcile.state === 'never_run' || s.reconcile.state === 'error') open.push(`reconcile:${s.reconcile.state}`);
  return { valid: w.valid && open.length === 0, reason: w.invalidated_reason, open };
}
