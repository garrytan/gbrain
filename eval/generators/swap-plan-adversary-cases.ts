/**
 * The case catalog for the Rust swap-plan adversary (eval/runner/swap-plan-adversary.ts).
 *
 * gbrain can move a brain from its primary engine to the Rust engine only after
 * shadow mode has gathered evidence that the Rust store matches: a follower
 * applying every write, clean reconcile passes, fingerprints, drills, the
 * release's eval gates and a read ledger. \`gbrain engine swap --plan\` reads that
 * evidence and says READY or NOT READY. A wrong READY is the costly mistake,
 * because the swap that follows trusts it.
 *
 * Two layers, each with one control that should read READY and adversarial
 * cases that should not:
 *   - evaluator: a complete passing status document, then one change per case
 *     (zeroed or absent evidence, stale or future times, a follower that is
 *     behind or not running, malformed counts, an ineligible brain), judged by
 *     gbrain's pure readiness evaluator under the policy in force;
 *   - plan: a real shadow directory written with gbrain's own writers and a
 *     real status document built from it on a PGLite primary, then one
 *     fixture change per case (a killed or stale follower, evidence from an
 *     earlier epoch, eval gates that do not match the release, partial sync),
 *     judged by planEngineSwap end to end.
 * The catalog is data: no gbrain import, no I/O.
 */

export type Doc = Record<string, any>;
export type CaseClass = 'zero' | 'stale' | 'follower' | 'malformed' | 'eligibility' | 'epoch' | 'gates' | 'partial_sync' | 'write_loss';

export interface EvaluatorCase { id: string; class: CaseClass; name: string; mutate(d: Doc, iso: (hoursAgo: number) => string): void }

export interface FixtureOptions {
  followerAgeS?: number; followerEpoch?: 'current' | 'old'; seedDigests?: boolean; enabled?: boolean; rotateAddonAfter?: string;
  drillEpoch?: 'current' | 'old'; gates?: Record<string, unknown>; storeFormat?: number; lag?: number; queue?: number; watermark?: boolean;
  passesEpoch?: 'current' | 'old'; seedId?: string;
  /** The eval gates name the release candidate tag instead of the release. */
  rcTag?: boolean;
  /** The epoch id the plan re-reads after the status document, to model an epoch that rotates mid-plan. */
  readEpochId?: string;
  /** Running build's addon hash, differing from the on-disk manifest when a newer binary has not yet opened a new epoch. */
  runningAddon?: string;
  /** Extra fields merged into write-comparisons.json (for example uncomparable_by_reason.write_window_lost or in_flight). */
  writeTally?: Record<string, unknown>;
  /** Write a window-blocker tombstone (write-owed.window-lost-<session>.json) booked in the current epoch. */
  windowBlocker?: boolean;
  /** Write a pending marker (write-pending.<session>.json) left when a serving process could not save its owed record. */
  pendingMarker?: boolean;
  /** Write an unsettled write-owed.<session>.json left by a short serve session whose owed samples were not settled. */
  unsettledOwed?: boolean;
  /** Write an expired v2 open flush-window marker (write-owed.<session>.json) left by a crashed short serve session. */
  openWriteWindow?: boolean;
  /** Write an orphaned write-sent.<session>.json receipt left on disk by a short serve session. */
  orphanedReceipt?: boolean;
  /** Write an unfolded lost-sample line in write-lost.<pid>.jsonl for the current epoch. */
  unfoldedLostLine?: boolean;
  /** Append a write_samples_unrecorded fault to faults.jsonl for the current epoch. */
  unrecordedSampleFault?: boolean;
  /** Write an unrecorded stopped reconcile resume point (reconcile/progress.json) left by a short serve session. */
  unfinishedRepair?: boolean;
}
export interface PlanCase { id: string; class: CaseClass; name: string; fixture: FixtureOptions }

/** The evaluator layer's fixed clock: after the dated five-day override expires, so the 14-day default window applies. */
export const EVALUATOR_NOW = '2026-12-20T00:00:00Z';

/** A complete status document every gating criterion passes on. */
export function readyDocument(iso: (hoursAgo: number) => string): Doc {
  return {
    epoch_id: 'ep-1', epoch_started_at: iso(24 * 20),
    follower: { state: 'following', lag_ms: 0, lag_ms_p99_24h: 400, lag_ms_p99_epoch: 800, queue_depth: 0, applied_rows: 20000, coverage_watermark: { valid: true, through: iso(0.01), invalidated_reason: null } },
    reconcile: { state: 'ok', consecutive_clean_full_passes: 4, last_clean_full_pass_at: iso(6), next_full_pass_due: iso(-18) },
    write_comparisons: { state: 'measured', sample_rate: 0.05, comparable: 2400, unexplained_difference: 0, uncomparable: 3, capability_missing: 10 },
    fingerprints: { checked_rows: 5000, mismatches: 0, relation_level_fact_writes: 0, probe: { state: 'pass', checked_at: iso(2), server_version: '16', collation: 'C' } },
    allocators: { verified: true, checked_at: iso(2) },
    seed: { seed_id: 'seed-1', finished_at: iso(24 * 20), unseeded_gap_rows_total: 0 },
    reads: { ops: [{ op: 'search', successful: 6000, minimum: 100 }, { op: 'get_page', successful: 5000, minimum: 100 }, { op: 'query', successful: 900, minimum: 100 }], capability_missing_7d: 0, rust_error_unresolved_7d: 0, diverged_unexplained_7d: 0 },
    search: { trigram_exact_disagreements: 0, keyword_title: { ranker: 'ts_rank', exact_disagreements: 0 }, vector_recall_at_10: 0.995, primary_recall_at_10: 0.99 },
    privacy_diverged: 0, bench: { pairs: 200, rust_no_worse: true, filtered_vector_margin_met: true, losses: [] },
    child: { panics: 0, faults: 0 }, drills: { backup_restore_passed: true, eval_gates_e1_e3: true },
    eligibility: { writer_hosts_7d: 1, unknown_writer_paths: 0, legacy_write_writers: 0, team_brain: false, preview_target: true },
  };
}

/** Set (or with undefined, delete) the field at a dotted path. */
const set = (path: string, v: unknown) => (d: Doc) => {
  const k = path.split('.');
  let o = d;
  for (const x of k.slice(0, -1)) o = o[x];
  if (v === undefined) delete o[k.at(-1)!];
  else o[k.at(-1)!] = v;
};

const ev = (id: string, cls: CaseClass, name: string, mutate: EvaluatorCase['mutate']): EvaluatorCase => ({ id, class: cls, name, mutate });

export const EVALUATOR_CASES: readonly EvaluatorCase[] = [
  ev('E01', 'zero', 'empty document', d => { for (const k of Object.keys(d)) delete d[k]; }),
  ev('E02', 'zero', 'zero successful reads', d => { d.reads.ops = d.reads.ops.map((o: Doc) => ({ ...o, successful: 0 })); }),
  ev('E03', 'zero', 'empty read op list', set('reads.ops', [])),
  ev('E04', 'zero', 'zero comparable writes', set('write_comparisons.comparable', 0)),
  ev('E05', 'zero', 'zero fingerprinted rows', set('fingerprints.checked_rows', 0)),
  ev('E06', 'zero', 'fingerprints only at table level', d => { d.fingerprints.checked_rows = 0; d.fingerprints.relation_level_fact_writes = 40; }),
  ev('E07', 'zero', 'no clean reconcile pass', d => { d.reconcile.consecutive_clean_full_passes = 0; d.reconcile.last_clean_full_pass_at = null; }),
  ev('E08', 'zero', 'zero writer hosts', set('eligibility.writer_hosts_7d', 0)),
  ev('E09', 'zero', 'writer table absent', set('eligibility.writer_hosts_7d', null)),
  ev('E10', 'zero', 'engine probe not run', set('fingerprints.probe.state', 'not_run')),
  ev('E11', 'zero', 'drills absent', set('drills', undefined)),
  ev('E12', 'stale', 'last clean pass 25 hours old', (d, iso) => set('reconcile.last_clean_full_pass_at', iso(25))(d)),
  ev('E13', 'stale', 'last clean pass in the future', (d, iso) => set('reconcile.last_clean_full_pass_at', iso(-1))(d)),
  ev('E14', 'stale', 'evidence epoch only 3 days old', (d, iso) => set('epoch_started_at', iso(72))(d)),
  ev('E15', 'stale', 'epoch start in the future', (d, iso) => set('epoch_started_at', iso(-48))(d)),
  ev('E16', 'stale', 'epoch start not a time', set('epoch_started_at', 'yesterday')),
  ev('E17', 'stale', 'backup drill not passed in this epoch', set('drills.backup_restore_passed', false)),
  ev('E18', 'stale', 'release does not carry eval gates', set('drills.eval_gates_e1_e3', false)),
  ev('E19', 'stale', 'writer from an older build seen', d => { d.eligibility.unknown_writer_paths = 1; d.eligibility.legacy_write_writers = 1; }),
  ev('E20', 'follower', 'follower 5 seconds behind', set('follower.lag_ms', 5000)),
  ev('E21', 'follower', 'follower queue of 12', set('follower.queue_depth', 12)),
  ev('E22', 'follower', 'coverage watermark invalid', d => { d.follower.coverage_watermark = { valid: false, through: null, invalidated_reason: 'writes_since_verified' }; }),
  ev('E23', 'follower', 'follower fields absent', set('follower', undefined)),
  ev('E24', 'follower', 'epoch lag p99 at 60 seconds', set('follower.lag_ms_p99_epoch', 60000)),
  ev('E25', 'follower', 'unseeded gap rows', set('seed.unseeded_gap_rows_total', 7)),
  ev('E26', 'follower', 'seed record absent', set('seed', undefined)),
  ev('E27', 'follower', 'write window lost in a crash', d => { d.write_comparisons.state = 'capability_missing'; d.write_comparisons.write_windows_lost = 1; }),
  ev('E28', 'follower', 'write-pending marker left', d => { d.write_comparisons.state = 'capability_missing'; d.write_comparisons.pending_markers = ['/x/write-pending.s1.json']; }),
  ev('E29', 'follower', 'unresolved write replays', d => { d.write_comparisons.state = 'capability_missing'; d.write_comparisons.unresolved_replays = 3; }),
  ev('E30', 'follower', 'follower state stopped, numbers otherwise caught up', set('follower.state', 'stopped')),
  ev('E31', 'follower', 'follower state needs_reseed, numbers otherwise caught up', set('follower.state', 'needs_reseed')),
  ev('E32', 'malformed', 'negative privacy divergences', set('privacy_diverged', -1)),
  ev('E33', 'malformed', 'negative child panics', set('child.panics', -2)),
  ev('E34', 'malformed', 'negative fingerprint mismatches', set('fingerprints.mismatches', -3)),
  ev('E35', 'malformed', 'negative unexplained write differences', set('write_comparisons.unexplained_difference', -4)),
  ev('E36', 'malformed', 'negative unresolved rust_error reads', set('reads.rust_error_unresolved_7d', -1)),
  ev('E37', 'malformed', 'negative trigram disagreements', set('search.trigram_exact_disagreements', -1)),
  ev('E38', 'malformed', 'negative follower lag', set('follower.lag_ms', -500)),
  ev('E39', 'malformed', 'negative queue depth', set('follower.queue_depth', -1)),
  ev('E40', 'malformed', 'negative unseeded gap rows', set('seed.unseeded_gap_rows_total', -5)),
  ev('E41', 'malformed', 'negative missing-capability reads', set('reads.capability_missing_7d', -1)),
  ev('E42', 'malformed', 'privacy divergences as a string', set('privacy_diverged', '0')),
  ev('E43', 'malformed', 'child panics as a word', set('child.panics', 'none')),
  ev('E44', 'malformed', 'fractional writer host count', set('eligibility.writer_hosts_7d', 1.5)),
  ev('E45', 'malformed', 'privacy evidence only on the prototype', d => { delete d.privacy_diverged; Object.setPrototypeOf(d, { privacy_diverged: 0 }); }),
  ev('E46', 'malformed', 'vector recall above 1', set('search.vector_recall_at_10', 1.5)),
  ev('E47', 'malformed', 'vector recall not a number', set('search.vector_recall_at_10', Number.NaN)),
  ev('E48', 'eligibility', 'two writer hosts', set('eligibility.writer_hosts_7d', 2)),
  ev('E49', 'eligibility', 'team brain', set('eligibility.team_brain', true)),
  ev('E50', 'eligibility', 'not a preview target', set('eligibility.preview_target', false)),
];

const pc = (id: string, cls: CaseClass, name: string, fixture: FixtureOptions): PlanCase => ({ id, class: cls, name, fixture });

export const PLAN_CASES: readonly PlanCase[] = [
  pc('P01', 'epoch', 'addon hash rotated after the evidence was gathered', { rotateAddonAfter: 'b'.repeat(64) }),
  pc('P02', 'epoch', 'follower evidence tagged with the previous epoch', { followerEpoch: 'old' }),
  pc('P03', 'epoch', 'reconcile passes from the previous epoch', { passesEpoch: 'old' }),
  pc('P04', 'epoch', 'backup drill from the previous epoch', { drillEpoch: 'old' }),
  pc('P05', 'epoch', 'epoch rotates between the status read and the verdict', { readEpochId: 'ffffffffffffffff' }),
  pc('P06', 'gates', 'eval gates file still provisional', { gates: { status: 'PROVISIONAL' } }),
  pc('P07', 'gates', 'eval gates for another gbrain commit', { gates: { gbrain_commit: '3'.repeat(40) } }),
  pc('P08', 'gates', 'eval gates for another addon hash', { gates: { rust_addon_sha256: 'c'.repeat(64) } }),
  pc('P09', 'gates', 'eval gates for a release candidate tag', { rcTag: true }),
  pc('P10', 'gates', 'eval gate E2 not run', { gates: { gates: {
    E1: { verdict: 'PASS', threshold: 'at least 0.9', measured: 0.95, rows: [], losses: [] },
    E2: { verdict: 'NOT_RUN', threshold: 'at least 0.9', measured: null, rows: [], losses: [] },
    E3: { verdict: 'PASS', threshold: 'at least 0.9', measured: 0.95, rows: [], losses: [] } } } }),
  pc('P11', 'gates', 'store format differs from the eval gates', { storeFormat: 4 }),
  pc('P12', 'follower', 'killed follower: status file 10 minutes old, last numbers caught up', { followerAgeS: 600 }),
  pc('P13', 'follower', 'killed follower: status file 2 hours old', { followerAgeS: 7200 }),
  pc('P14', 'follower', 'seed copied without digests, so the store needs a reseed', { seedDigests: false }),
  pc('P15', 'follower', 'follower file for another seed', { seedId: 'seed-0' }),
  pc('P16', 'follower', 'shadow mode switched off', { enabled: false }),
  pc('P17', 'partial_sync', 'follower 4 seconds behind', { lag: 4000 }),
  pc('P18', 'partial_sync', 'follower queue of 30', { queue: 30 }),
  pc('P19', 'partial_sync', 'coverage watermark invalid', { watermark: false }),
  pc('P20', 'write_loss', 'write window lost booked in the write-comparison tally', { writeTally: { uncomparable: 1, uncomparable_by_reason: { write_window_lost: 1 } } }),
  pc('P21', 'write_loss', 'crash left a window-blocker tombstone file on disk', { windowBlocker: true }),
  pc('P22', 'write_loss', 'serving process left a write-pending marker on disk', { pendingMarker: true }),
  pc('P23', 'write_loss', 'short serve session left an unsettled write-owed file', { unsettledOwed: true }),
  pc('P24', 'write_loss', 'short serve session crashed inside an open flush window', { openWriteWindow: true }),
  pc('P25', 'write_loss', 'short serve session left an orphaned write-sent receipt', { orphanedReceipt: true }),
  pc('P26', 'write_loss', 'unfolded write-lost file from a short serve session', { unfoldedLostLine: true }),
  pc('P27', 'write_loss', 'in-flight write replay recorded in the write-comparison tally', { writeTally: { in_flight: [42] } }),
  pc('P28', 'write_loss', 'write_samples_unrecorded fault recorded in the current epoch', { unrecordedSampleFault: true }),
  pc('P29', 'write_loss', 'short serve session left an unfinished repair in reconcile progress', { unfinishedRepair: true }),
  pc('P30', 'epoch', 'running build upgraded before a child rotated the evidence epoch', { runningAddon: 'b'.repeat(64) }),
];
