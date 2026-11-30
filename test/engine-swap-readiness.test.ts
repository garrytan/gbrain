/**
 * The swap readiness evaluator (docs/designs/RUST_ENGINE.md "Swap readiness", D14; D23 for criterion 8).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the verdict `gbrain engine swap --to rust --plan` shows: READY only when
 * every gating criterion has passing evidence. (2) Fails when a criterion passes on missing or failing evidence, when
 * a criterion row is dropped, when speed (criterion 8) blocks the opt-in swap, or when a refusal maps to the wrong
 * reason. (3) Nothing else evaluates readiness. (4) No seam: a pure function over a status document.
 */
import { describe, expect, test } from 'bun:test';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { policyHash, policyInForce, READINESS_POLICY } from '../src/core/engine-swap/policy.ts';

const NOW = new Date('2026-12-01T00:00:00Z');

/** `n` qualifying write calls on each of the 20 UTC days up to NOW. */
function everyDay(n: number): { by_day: Record<string, number>; first_seen: string } {
  const by_day: Record<string, number> = {};
  for (let i = 0; i < 20; i++) by_day[new Date(NOW.getTime() - i * 86_400_000).toISOString().slice(0, 10)] = n;
  return { by_day, first_seen: new Date(NOW.getTime() - 20 * 86_400_000).toISOString() };
}

function ready(): ShadowStatus {
  return {
    epoch_id: 'e1', epoch_started_at: '2026-11-10T00:00:00Z',
    follower: { state: 'following', lag_ms: 0, lag_ms_p99_24h: 900, lag_ms_p99_epoch: 1200, queue_depth: 0, applied_rows: 5000, coverage_watermark: { valid: true, through: 'x', invalidated_reason: null } },
    reconcile: { state: 'idle', consecutive_clean_full_passes: 3, last_clean_full_pass_at: '2026-11-30T12:00:00Z' },
    // 100 qualifying writes a day for 20 days: criterion 5's bar is the 1,000 cap (14-day window under the base policy).
    write_comparisons: { state: 'on', sample_rate: 1, comparable: 1500, unexplained_difference: 0, uncomparable: 2, capability_missing: 0, qualifying_writes: everyDay(100) },
    fingerprints: { checked_rows: 900, mismatches: 0, probe: { state: 'pass', checked_at: '2026-11-30T00:00:00Z', server_version: '16', collation: 'C' } },
    allocators: { verified: true, checked_at: '2026-11-30T00:00:00Z' },
    seed: { seed_id: 's', finished_at: '2026-11-10T01:00:00Z', unseeded_gap_rows_total: 0 },
    reads: { ops: [{ op: 'search', successful: 8000, minimum: 1000 }, { op: 'get_page', successful: 4000, minimum: 1000 }], capability_missing_7d: 0, rust_error_unresolved_7d: 0, diverged_unexplained_7d: 0 },
    search: { trigram_exact_disagreements: 0, keyword_title: { ranker: 'ts_rank', exact_disagreements: 0 }, vector_recall_at_10: 0.99, primary_recall_at_10: 0.985 },
    privacy_diverged: 0,
    bench: { pairs: 150, rust_no_worse: true, filtered_vector_margin_met: true, losses: [] },
    child: { panics: 0, faults: 0 },
    drills: { backup_restore_passed: true, eval_gates_e1_e3: true },
    eligibility: { writer_hosts_7d: 1, unknown_writer_paths: 0, team_brain: false, preview_target: true },
  };
}

function edit(patch: (d: ShadowStatus) => void): ShadowStatus { const d = ready(); patch(d); return d; }
const row = (v: ReturnType<typeof evaluateReadiness>, n: number) => v.criteria.find(c => c.n === n)!;

describe('swap readiness', () => {
  test('a complete passing document is READY, with all 11 criteria listed', () => {
    const v = evaluateReadiness(ready(), NOW);
    expect(v.verdict).toBe('READY');
    expect(v.reason).toBeNull();
    expect(v.criteria.map(c => c.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(v.criteria.filter(c => c.n !== 8).every(c => c.state === 'pass')).toBe(true);
    expect(v.missing_fields).toEqual([]);
  });

  test('no shadow: NOT READY, every gating criterion missing, reason no_shadow', () => {
    const v = evaluateReadiness(null, NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(v.reason).toBe('no_shadow');
    expect(v.criteria).toHaveLength(11);
    expect(v.criteria.filter(c => c.gating).every(c => c.state === 'missing')).toBe(true);
  });

  describe('criterion 8 (speed) is reported, never gating (D23, C1 ruling 2026-11-19)', () => {
    test('a speed loss keeps the verdict READY and is reported', () => {
      const v = evaluateReadiness(edit(d => { d.bench = { pairs: 150, rust_no_worse: false, filtered_vector_margin_met: false, losses: ['p99 get_page'] }; }), NOW);
      expect(v.verdict).toBe('READY');
      expect(row(v, 8).state).toBe('reported');
      expect(row(v, 8).gating).toBe(false);
      expect(row(v, 8).detail).toContain('losses: p99 get_page');
    });
    test('no speed evidence keeps the verdict READY and adds no missing field', () => {
      const v = evaluateReadiness(edit(d => { delete d.bench; }), NOW);
      expect(v.verdict).toBe('READY');
      expect(row(v, 8).state).toBe('reported');
      expect(v.missing_fields).toEqual([]);
    });
  });

  const fails: Array<[string, number, (d: ShadowStatus) => void]> = [
    ['fewer than 14 days', 1, d => { d.epoch_started_at = '2026-11-25T00:00:00Z'; }],
    ['lag p99 at 60 s', 1, d => { d.follower!.lag_ms_p99_epoch = 60_000; }],
    ['two clean reconciles', 1, d => { d.reconcile!.consecutive_clean_full_passes = 2; }],
    ['an unseeded gap', 1, d => { d.seed!.unseeded_gap_rows_total = 4; }],
    ['under 10,000 reads', 2, d => { d.reads!.ops = [{ op: 'search', successful: 9000, minimum: 10 }]; }],
    ['a class under its minimum', 2, d => { d.reads!.ops![1]!.successful = 10; }],
    ['capability_missing in 7 days', 2, d => { d.reads!.capability_missing_7d = 1; }],
    ['an unresolved rust_error', 3, d => { d.reads!.rust_error_unresolved_7d = 1; }],
    ['an unexplained diverged', 3, d => { d.reads!.diverged_unexplained_7d = 2; }],
    ['a trigram disagreement', 4, d => { d.search!.trigram_exact_disagreements = 1; }],
    ['recall under 0.98', 4, d => { d.search!.vector_recall_at_10 = 0.97; d.search!.primary_recall_at_10 = 0.9; }],
    ['recall under the primary', 4, d => { d.search!.primary_recall_at_10 = 0.995; }],
    ['a default ranker without E1/E2', 4, d => { d.search!.keyword_title = { ranker: 'default', e1_e2_at_least_both: false }; }],
    ['under 1,000 write comparisons', 5, d => { d.write_comparisons!.comparable = 999; }],
    ['an unexplained write difference', 5, d => { d.write_comparisons!.unexplained_difference = 1; }],
    ['a privacy_diverged event', 6, d => { d.privacy_diverged = 1; }],
    ['a fingerprint mismatch', 7, d => { d.fingerprints!.mismatches = 1; }],
    ['unverified allocators', 7, d => { d.allocators!.verified = false; }],
    ['a panic', 9, d => { d.child!.panics = 1; }],
    ['a child fault', 9, d => { d.child!.faults = 1; }],
    ['no restore drill', 10, d => { d.drills!.backup_restore_passed = false; }],
    ['no eval gates', 10, d => { d.drills!.eval_gates_e1_e3 = false; }],
    ['not a preview target', 11, d => { d.eligibility!.preview_target = false; }],
  ];
  test.each(fails)('%s fails criterion %i and the verdict', (_name, n, patch) => {
    const v = evaluateReadiness(edit(patch), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(row(v, n).state).toBe('fail');
    expect(v.criteria.filter(c => c.n !== n && c.gating).every(c => c.state === 'pass')).toBe(true);
  });

  test('criterion 2 names the capability_missing reasons, a named refusal apart from its capability', () => {
    const v = evaluateReadiness(edit(d => { d.reads!.capability_missing_7d = 3; d.reads!.uncomparable_by_reason = { 'pages:withdrawal_overlay': 1, 'timeline:owner_only_lineage': 2 }; }), NOW);
    expect(row(v, 2)).toMatchObject({ state: 'fail', detail: expect.stringContaining('3 capability_missing in the last 7 days (by reason: pages:withdrawal_overlay 1, timeline:owner_only_lineage 2)') });
  });

  const missing: Array<[string, number, (d: ShadowStatus) => void]> = [
    ['epoch_started_at', 1, d => { delete d.epoch_started_at; }],
    ['seed.unseeded_gap_rows_total', 1, d => { delete d.seed; }],
    ['reads.ops', 2, d => { d.reads!.ops = []; }],
    ['search.vector_recall_at_10', 4, d => { delete d.search!.vector_recall_at_10; }],
    ['write_comparisons.state', 5, d => { delete d.write_comparisons!.state; }],
    ['write_comparisons.qualifying_writes', 5, d => { delete d.write_comparisons!.qualifying_writes; }],
    ['privacy_diverged', 6, d => { delete d.privacy_diverged; }],
    ['allocators.verified', 7, d => { delete d.allocators; }],
    ['child.faults', 9, d => { delete d.child!.faults; }],
    ['drills.backup_restore_passed', 10, d => { delete d.drills!.backup_restore_passed; }],
  ];
  test.each(missing)('a missing %s is missing evidence, never a pass', (field, n, patch) => {
    const v = evaluateReadiness(edit(patch), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(v.reason).toBe('not_ready');
    expect(row(v, n).state).toBe('missing');
    expect(v.missing_fields).toContain(field);
  });

  test('missing current follower evidence is never caught up (no lag, queue or watermark)', () => {
    const v = evaluateReadiness(edit(d => { delete d.follower!.lag_ms; delete d.follower!.queue_depth; delete d.follower!.coverage_watermark; }), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(row(v, 1).state).toBe('missing');
    expect(v.missing_fields).toEqual(expect.arrayContaining(['follower.lag_ms', 'follower.queue_depth', 'follower.coverage_watermark.valid']));
  });

  test.each([
    ['NaN lag', (d: ShadowStatus) => { d.follower!.lag_ms_p99_epoch = Number.NaN; }, 1],
    ['a string count', (d: ShadowStatus) => { (d as Record<string, unknown>).privacy_diverged = '0'; }, 6],
    ['a malformed reads row', (d: ShadowStatus) => { d.reads!.ops = [{ op: 'search', successful: Number.POSITIVE_INFINITY, minimum: 1 }]; }, 2],
    ['an unparsable epoch start', (d: ShadowStatus) => { d.epoch_started_at = 'yesterday'; }, 1],
  ] as Array<[string, (d: ShadowStatus) => void, number]>)('malformed evidence (%s) never passes', (_name, patch, n) => {
    const v = evaluateReadiness(edit(patch), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(['missing', 'fail']).toContain(row(v, n).state);
  });

  test('ts_rank keyword disagreements fail, and a default ranker with E1 and E2 passes', () => {
    expect(row(evaluateReadiness(edit(d => { d.search!.keyword_title = { ranker: 'ts_rank', exact_disagreements: 2 }; }), NOW), 4).state).toBe('fail');
    expect(evaluateReadiness(edit(d => { d.search!.keyword_title = { ranker: 'default', e1_e2_at_least_both: true }; }), NOW).verdict).toBe('READY');
    expect(row(evaluateReadiness(edit(d => { d.search!.keyword_title = { ranker: 'ts_rank' }; }), NOW), 4).state).toBe('missing');
  });

  test('write comparisons the shadow cannot make refuse (capability_missing)', () => {
    const v = evaluateReadiness(edit(d => { d.write_comparisons!.state = 'capability_missing'; }), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(row(v, 5).state).toBe('missing');
  });

  test('a fingerprint probe that was not run is missing evidence', () => {
    const v = evaluateReadiness(edit(d => { d.fingerprints!.probe!.state = 'not_run'; }), NOW);
    expect(row(v, 7).state).toBe('missing');
    expect(v.reason).toBe('not_ready');
  });

  test.each([
    ['team_brain', (d: ShadowStatus) => { d.eligibility!.team_brain = true; }],
    ['multiple_writer_hosts', (d: ShadowStatus) => { d.eligibility!.writer_hosts_7d = 2; }],
    ['writer_coverage_unknown', (d: ShadowStatus) => { d.eligibility!.unknown_writer_paths = 1; }],
    ['writer_coverage_unknown', (d: ShadowStatus) => { d.eligibility!.writer_hosts_7d = null; }],
    ['fingerprint_semantics_differ', (d: ShadowStatus) => { d.fingerprints!.probe!.state = 'fail'; }],
    ['follower_behind', (d: ShadowStatus) => { d.follower!.queue_depth = 3; }],
    ['follower_behind', (d: ShadowStatus) => { d.follower!.lag_ms = 40; }],
    ['follower_behind', (d: ShadowStatus) => { d.follower!.coverage_watermark!.valid = false; d.privacy_diverged = 1; }],
  ] as Array<[string, (d: ShadowStatus) => void]>)('maps to %s', (reason, patch) => {
    const v = evaluateReadiness(edit(patch), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(v.reason as string | null).toBe(reason);
  });

  test.each([
    ['zero observed writer hosts', (d: ShadowStatus) => { d.eligibility!.writer_hosts_7d = 0; }],
    ['a fractional host count', (d: ShadowStatus) => { d.eligibility!.writer_hosts_7d = 0.5; }],
  ] as Array<[string, (d: ShadowStatus) => void]>)('%s is no writer evidence: NOT READY, writer_coverage_unknown', (_name, patch) => {
    const v = evaluateReadiness(edit(patch), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(v.reason as string | null).toBe('writer_coverage_unknown');
    expect(row(v, 11).state).not.toBe('pass');
  });

  test('an invalid watermark names its reason and the last seal\'s in the criterion 1 detail (follower_behind)', () => {
    const v = evaluateReadiness(edit((d) => {
      d.follower!.coverage_watermark = { valid: false, through: null, invalidated_reason: 'seal_confirm_pending' };
      (d.follower as Record<string, unknown>).seal = { outcome: 'not_sealed', reason: 'writes_since_verified', at: '2026-11-30T00:00:00Z' };
    }), NOW);
    expect(v.reason as string | null).toBe('follower_behind');
    expect(row(v, 1).detail).toBe('the follower is behind: lag 0 ms, queue 0, coverage watermark invalid (seal_confirm_pending); last seal not_sealed (writes_since_verified)');
    // A reason that is not a short code is left out, never echoed.
    const odd = evaluateReadiness(edit((d) => { d.follower!.coverage_watermark = { valid: false, through: null, invalidated_reason: 'a b\nc' }; }), NOW);
    expect(row(odd, 1).detail).toBe('the follower is behind: lag 0 ms, queue 0, coverage watermark invalid');
  });

  // GBEV-143: a killed follower's last file still reads as caught up (lag 0, queue 0, a valid watermark); only its state says it stopped.
  test.each(['stopped', 'needs_reseed', 'not_seeded'])('a follower in state %s fails criterion 1 with follower_behind, whatever its last lag and queue', (state) => {
    const v = evaluateReadiness(edit(d => { d.follower!.state = state; }), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(v.reason as string | null).toBe('follower_behind');
    expect(row(v, 1)).toMatchObject({ state: 'fail', detail: `the follower is not following (state ${state}): lag 0 ms, queue 0, coverage watermark valid` });
    expect(v.criteria.filter(c => c.n !== 1 && c.gating).every(c => c.state === 'pass')).toBe(true);
  });

  test('a follower without a state is missing evidence, never caught up', () => {
    const v = evaluateReadiness(edit(d => { delete d.follower!.state; }), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(row(v, 1).state).toBe('missing');
    expect(v.missing_fields).toContain('follower.state');
  });

  // GBEV-143: counts must be non-negative integers, lags non-negative and recalls within [0, 1]; anything else is malformed.
  test.each([
    ['privacy_diverged', -1, 6], ['child.panics', -2, 9], ['child.faults', 1.5, 9], ['fingerprints.mismatches', -3, 7],
    ['write_comparisons.unexplained_difference', -4, 5], ['write_comparisons.comparable', 1500.5, 5],
    ['reads.rust_error_unresolved_7d', -1, 3], ['reads.diverged_unexplained_7d', 0.5, 3], ['reads.capability_missing_7d', -1, 2],
    ['search.trigram_exact_disagreements', -1, 4], ['search.keyword_title.exact_disagreements', -1, 4],
    ['search.vector_recall_at_10', 1.5, 4], ['search.vector_recall_at_10', -0.1, 4], ['search.primary_recall_at_10', 1.2, 4],
    ['follower.lag_ms', -500, 1], ['follower.lag_ms_p99_epoch', -1, 1], ['follower.queue_depth', -1, 1], ['follower.queue_depth', 0.5, 1],
    ['reconcile.consecutive_clean_full_passes', 3.5, 1], ['seed.unseeded_gap_rows_total', -5, 1], ['eligibility.unknown_writer_paths', -1, 11],
  ] as Array<[string, number, number]>)('a malformed %s (%d) is missing evidence for criterion %i, never a pass', (path, value, n) => {
    const v = evaluateReadiness(edit(d => {
      const keys = path.split('.');
      let o = d as Record<string, unknown>;
      for (const k of keys.slice(0, -1)) o = o[k] as Record<string, unknown>;
      o[keys.at(-1)!] = value;
    }), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(row(v, n).state).toBe('missing');
    expect(v.missing_fields).toContain(path);
    expect(v.criteria.filter(c => c.n !== n && c.gating).every(c => c.state === 'pass')).toBe(true);
  });

  test.each([
    ['a negative successful count', { op: 'search', successful: -1, minimum: 1000 }],
    ['a fractional successful count', { op: 'search', successful: 8000.5, minimum: 1000 }],
    ['a zero minimum', { op: 'search', successful: 12000, minimum: 0 }],
    ['a negative minimum', { op: 'search', successful: 12000, minimum: -1 }],
  ] as Array<[string, { op: string; successful: number; minimum: number }]>)('a reads.ops row with %s is malformed: criterion 2 missing', (_name, op) => {
    const v = evaluateReadiness(edit(d => { d.reads!.ops = [op, { op: 'get_page', successful: 4000, minimum: 1000 }]; }), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(row(v, 2)).toMatchObject({ state: 'missing', detail: 'no evidence: reads.ops has 1 malformed row(s)' });
  });

  test.each([
    ['a fractional checked_rows', (d: ShadowStatus) => { d.fingerprints!.checked_rows = 0.5; }],
    ['a negative relation_level_fact_writes', (d: ShadowStatus) => { d.fingerprints!.relation_level_fact_writes = -1; }],
    ['a fractional relation_level_fact_writes', (d: ShadowStatus) => { d.fingerprints!.relation_level_fact_writes = 1.5; }],
  ] as Array<[string, (d: ShadowStatus) => void]>)('criterion 7 with %s is missing evidence, never a pass', (_name, patch) => {
    const v = evaluateReadiness(edit(patch), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(row(v, 7).state).toBe('missing');
  });

  test('the edges stay valid: zero counts, recall of exactly 0 and 1, and a fractional lag pass', () => {
    expect(evaluateReadiness(edit(d => { d.search!.vector_recall_at_10 = 1; d.search!.primary_recall_at_10 = 1; d.follower!.lag_ms_p99_epoch = 1200.5; }), NOW).verdict).toBe('READY');
    expect(row(evaluateReadiness(edit(d => { d.search!.primary_recall_at_10 = 0; }), NOW), 4).state).toBe('pass');
  });

  test('a topology reason outranks every other failure', () => {
    const v = evaluateReadiness(edit(d => { d.eligibility!.writer_hosts_7d = 3; d.fingerprints!.probe!.state = 'fail'; d.follower!.lag_ms = 50; }), NOW);
    expect(v.reason).toBe('multiple_writer_hosts');
  });
  describe('criterion 1 needs a clean full pass that finished in the last 24 h (an evaluator rule, not a policy value)', () => {
    const at = (iso: unknown) => (d: ShadowStatus) => { (d.reconcile as Record<string, unknown>).last_clean_full_pass_at = iso; };
    test('a clean full pass that finished 23 h ago passes, and the detail says how long ago', () => {
      const v = evaluateReadiness(edit(at('2026-11-30T01:00:00Z')), NOW);
      expect(v.verdict).toBe('READY');
      expect(row(v, 1).detail).toContain('last clean full pass 23.0 h ago');
    });
    test.each([
      ['finished exactly 24 h ago', '2026-11-30T00:00:00Z', /last clean full pass finished 24\.0 h ago \(needs under 24 h\)/],
      ['finished 3 days ago', '2026-11-28T00:00:00Z', /last clean full pass finished 72\.0 h ago/],
      ['no clean full pass (null)', null, /no clean full pass has finished/],
      ['a finish time in the future', '2026-12-01T00:00:01Z', /finish time is not before now/],
      ['a finish time that is not a time', 'last night', /not a time: last night/],
    ] as Array<[string, unknown, RegExp]>)('the last clean full pass %s fails criterion 1 and the verdict', (_name, value, detail) => {
      const v = evaluateReadiness(edit(at(value)), NOW);
      expect(v.verdict).toBe('NOT READY');
      expect(v.reason).toBe('not_ready');
      expect(row(v, 1).state).toBe('fail');
      expect(row(v, 1).detail).toMatch(detail);
      expect(v.criteria.filter(c => c.n !== 1 && c.gating).every(c => c.state === 'pass')).toBe(true);
    });
    test('three clean passes are not enough when the newest is stale, even with every other part of criterion 1 passing', () => {
      const v = evaluateReadiness(edit(d => { d.reconcile!.consecutive_clean_full_passes = 30; at('2026-11-29T23:00:00Z')(d); }), NOW);
      expect(row(v, 1).state).toBe('fail');
    });
    test('a status without the field (an older build) is missing evidence, never a pass', () => {
      const v = evaluateReadiness(edit(d => { delete (d.reconcile as Record<string, unknown>).last_clean_full_pass_at; }), NOW);
      expect(v.verdict).toBe('NOT READY');
      expect(row(v, 1).state).toBe('missing');
      expect(v.missing_fields).toContain('reconcile.last_clean_full_pass_at');
    });
    test('the rule changes no policy: READINESS_POLICY has no freshness field and policyHash is the frozen value', () => {
      expect(Object.keys(READINESS_POLICY).sort()).toEqual(['approved_by', 'overrides', 'shadow_min', 'version']);
      expect(policyHash(READINESS_POLICY)).toBe('69c02b309b037f6b');
    });
  });
});

/** Zero fingerprint mismatches over zero checked rows proves nothing when the epoch's fact writes were rechecked only table-level. */
describe('criterion 7 with relation-level fact writes', () => {
  test('fact writes rechecked only table-level and no fingerprinted row: missing, not pass', () => {
    const v = evaluateReadiness(edit(d => { d.fingerprints!.checked_rows = 0; d.fingerprints!.relation_level_fact_writes = 3; }), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(row(v, 7).state).toBe('missing');
    expect(row(v, 7).detail).toContain('3 fact writes this epoch were rechecked table-level');
  });

  test('an unreadable count is missing; fingerprinted rows still pass', () => {
    expect(row(evaluateReadiness(edit(d => { (d.fingerprints as Record<string, unknown>).relation_level_fact_writes = '3'; }), NOW), 7).state).toBe('missing');
    expect(row(evaluateReadiness(edit(d => { d.fingerprints!.relation_level_fact_writes = 3; }), NOW), 7).state).toBe('pass');
    expect(row(evaluateReadiness(edit(d => { d.fingerprints!.relation_level_fact_writes = 0; }), NOW), 7).state).toBe('pass');
  });
});

/**
 * Zero mismatches over zero checked rows proves nothing, whatever else the epoch did: a follower killed before it wrote
 * its counts, or an epoch with no fingerprinted fact write, shows zero checked rows. Criterion 7 never passes on that.
 */
describe('criterion 7 at zero checked rows', () => {
  test('zero checked rows and no relation-level fact write: missing, not pass, and the verdict is NOT READY', () => {
    const v = evaluateReadiness(edit(d => { d.fingerprints!.checked_rows = 0; d.fingerprints!.relation_level_fact_writes = 0; }), NOW);
    expect(v.verdict).toBe('NOT READY');
    expect(row(v, 7).state).toBe('missing');
    expect(row(v, 7).detail).toBe('no evidence: zero fact rows were fingerprinted this epoch');
  });

  test('an absent or unreadable checked-row count is missing too', () => {
    expect(row(evaluateReadiness(edit(d => { delete d.fingerprints!.checked_rows; }), NOW), 7).state).toBe('missing');
    expect(row(evaluateReadiness(edit(d => { (d.fingerprints as Record<string, unknown>).checked_rows = '900'; }), NOW), 7).state).toBe('missing');
    expect(row(evaluateReadiness(edit(d => { d.fingerprints!.checked_rows = -1; }), NOW), 7).state).toBe('missing');
  });

  test('one fingerprinted row is enough to pass when nothing else fails', () => {
    expect(row(evaluateReadiness(edit(d => { d.fingerprints!.checked_rows = 1; }), NOW), 7).state).toBe('pass');
  });

  test('a mismatch or a failed probe still fails at zero checked rows: fail outranks no evidence', () => {
    expect(row(evaluateReadiness(edit(d => { d.fingerprints!.checked_rows = 0; d.fingerprints!.mismatches = 1; }), NOW), 7).state).toBe('fail');
    expect(row(evaluateReadiness(edit(d => { d.fingerprints!.checked_rows = 0; d.fingerprints!.probe!.state = 'fail'; }), NOW), 7).state).toBe('fail');
  });
});

/**
 * The 2-day override is the minimum in force for every brain without managed storage until the end of Dec 13 PST
 * (2026-12-14T08:00Z); after that, and for a managed brain at any time, criterion 1 needs 14 days. The plan passes the
 * minimum in force; the evaluator never uses a fixed 14 when it is given one.
 */
describe('criterion 1 uses the minimum in force (override c1-dec1-swap)', () => {
  // An epoch that started on Dec 11: 2.5 days old at the first time, 3.3 days at the second, never 14.
  const LAST_DAY = new Date('2026-12-13T12:00:00Z');
  const JUST_BEFORE = new Date('2026-12-14T07:59:59.999Z');
  const AFTER = new Date('2026-12-14T08:00:00Z');
  const twoDays = (now: Date): ShadowStatus => edit(d => {
    d.epoch_started_at = '2026-12-11T00:00:00Z';
    d.reconcile!.last_clean_full_pass_at = new Date(now.getTime() - 3_600_000).toISOString();
  });
  const crit1 = (now: Date, managed: boolean) =>
    row(evaluateReadiness(twoDays(now), now, policyInForce(READINESS_POLICY, null, now, { managed })), 1);

  test('a brain without managed storage and 2 shadow days passes on Dec 13 PST and fails once the override expires', () => {
    expect(crit1(LAST_DAY, false).state).toBe('pass');
    expect(crit1(JUST_BEFORE, false).state).toBe('pass');
    expect(crit1(AFTER, false).state).toBe('fail');
    expect(crit1(AFTER, false).detail).toContain('3.3 of 14 days in the epoch');
  });

  test('a managed brain fails at every time: the override never applies to it', () => {
    expect(crit1(LAST_DAY, true).state).toBe('fail');
    expect(crit1(LAST_DAY, true).detail).toContain('2.5 of 14 days in the epoch');
    expect(crit1(JUST_BEFORE, true).state).toBe('fail');
    expect(crit1(AFTER, true).state).toBe('fail');
  });

  test('the criterion 1 row prints the minimum in force and where it comes from', () => {
    expect(crit1(LAST_DAY, false).lines).toEqual(['minimum in force: 2 days, from override c1-dec1-swap until 2026-12-14T08:00:00.000Z']);
    expect(crit1(JUST_BEFORE, false).lines).toEqual(['minimum in force: 2 days, from override c1-dec1-swap until 2026-12-14T08:00:00.000Z']);
    expect(crit1(AFTER, false).lines).toEqual(['minimum in force: 14 days, the default (override c1-dec1-swap does not apply: it has expired)']);
    for (const now of [new Date('2026-11-30T00:00:00Z'), LAST_DAY, JUST_BEFORE, AFTER]) {
      const expected = now < AFTER
        ? 'minimum in force: 14 days, the default (override c1-dec1-swap does not apply: this brain uses managed storage)'
        : 'minimum in force: 14 days, the default (override c1-dec1-swap does not apply: it has expired)';
      expect(crit1(now, true).lines).toEqual([expected]);
      expect(policyInForce(READINESS_POLICY, null, now, { managed: true }).policy.shadow_min).toEqual({ kind: 'days', days: 14 });
    }
  });

  test.each([[2 * 86_400_000 - 1, 'fail'], [2 * 86_400_000, 'pass']] as const)('while the override applies, an epoch %i ms old gives %s: the two days are still checked', (age, expected) => {
    const doc = twoDays(LAST_DAY);
    doc.epoch_started_at = new Date(LAST_DAY.getTime() - age).toISOString();
    expect(row(evaluateReadiness(doc, LAST_DAY, policyInForce(READINESS_POLICY, null, LAST_DAY, { managed: false })), 1).state).toBe(expected);
  });

  test('the fix opens no evidence epoch: policyHash of the shipped policy is unchanged', () => {
    expect(policyHash(READINESS_POLICY)).toBe('69c02b309b037f6b');
  });
});

/** Only compared writes fill criterion 5's write bar: a sample the shadow could not compare is evidence of nothing. */
describe('criterion 5 counts compared writes only', () => {
  const bar5 = (patch: (d: ShadowStatus) => void) => row(evaluateReadiness(edit(patch), NOW), 5);

  test('5000 uncomparable samples and 0 compared fail criterion 5, at the 1,000 cap and at the 100 floor', () => {
    for (const [perDay, bar] of [[100, 1000], [1, 100]] as const) {
      const v = evaluateReadiness(edit(d => { Object.assign(d.write_comparisons!, { comparable: 0, uncomparable: 5000, uncomparable_by_reason: { in_transaction: 5000 }, qualifying_writes: everyDay(perDay) }); }), NOW);
      expect(v.verdict).toBe('NOT READY');
      expect(row(v, 5).state).toBe('fail');
      expect(row(v, 5).detail).toContain(`0 of ${bar} compared writes`);
      expect(v.criteria.filter(c => c.n !== 5 && c.gating).every(c => c.state === 'pass')).toBe(true);
      // One compared write short of the bar still fails; exactly the bar passes, with the same 5000 uncomparable beside it.
      expect(bar5(d => { Object.assign(d.write_comparisons!, { comparable: bar - 1, uncomparable: 5000, qualifying_writes: everyDay(perDay) }); }).state).toBe('fail');
      expect(bar5(d => { Object.assign(d.write_comparisons!, { comparable: bar, uncomparable: 5000, qualifying_writes: everyDay(perDay) }); }).state).toBe('pass');
    }
  });

  test('capability_missing samples never fill the bar, alone or added to compared writes one short of it', () => {
    const missingBy = { 'links:replaceDerivedLinks': 3000, 'pages:softDeletePage': 2000 };
    const none = bar5(d => { Object.assign(d.write_comparisons!, { comparable: 0, uncomparable: 0, capability_missing: 5000, capability_missing_by_family: missingBy }); });
    expect(none.state).toBe('fail');
    expect(none.detail).toContain('0 of 1000 compared writes');
    expect(bar5(d => { Object.assign(d.write_comparisons!, { comparable: 999, capability_missing: 5000, capability_missing_by_family: missingBy }); }).state).toBe('fail');
    expect(bar5(d => { Object.assign(d.write_comparisons!, { comparable: 1000, capability_missing: 5000, capability_missing_by_family: missingBy }); }).state).toBe('pass');
  });
});
