/**
 * GST-5461 (sb2-03 Step 1): Pure unit tests for ACT-R power-law reinforcement
 * scoring, protected 25% recency head, fence-sync recency anchoring, and
 * security/trust invariants in src/core/facts/reinforcement.ts.
 */
import { describe, expect, test } from 'bun:test';
import {
  ACT_R_DECAY,
  DEFAULT_ALPHA,
  DEFAULT_HOT_MEMORY_RANKING,
  MAX_REINFORCEMENT_HISTORY,
  REINFORCE_SUM_CAP,
  canCorroborateCluster,
  canEnterRecencyHead,
  computeActrRankScore,
  effectiveRecencyAnchor,
  normalizeReinforcementDays,
  parseHotMemoryRanking,
  recencyHeadSize,
  selectHotMemoryFacts,
  type HotMemoryCandidate,
  type HotMemoryRankableFact,
} from '../../src/core/facts/reinforcement.ts';

const AS_OF = new Date('2026-12-06T18:00:00.000Z');
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

function hoursAgo(h: number): Date {
  return new Date(AS_OF.getTime() - h * MS_PER_HOUR);
}

function daysAgo(d: number): Date {
  return new Date(AS_OF.getTime() - d * MS_PER_DAY);
}

function utcDayAgo(d: number): string {
  return daysAgo(d).toISOString().slice(0, 10);
}

function mkFact(overrides: Partial<HotMemoryRankableFact> = {}): HotMemoryRankableFact {
  return {
    id: 1,
    kind: 'fact',
    confidence: 0.9,
    valid_from: null,
    valid_until: null,
    expired_at: null,
    created_at: hoursAgo(1),
    source: 'session_capture',
    trust_tier: 'agent_written',
    ...overrides,
  };
}

describe('parseHotMemoryRanking & recencyHeadSize', () => {
  test('unset config defaults to recency_head; explicit recent or unknown non-empty values fail safe to recent', () => {
    expect(DEFAULT_HOT_MEMORY_RANKING).toBe('recency_head');
    expect(parseHotMemoryRanking(undefined)).toBe('recency_head');
    expect(parseHotMemoryRanking(null)).toBe('recency_head');
    expect(parseHotMemoryRanking('')).toBe('recency_head');
    expect(parseHotMemoryRanking('   ')).toBe('recency_head');
    expect(parseHotMemoryRanking('bogus_mode')).toBe('recent');
    expect(parseHotMemoryRanking('off')).toBe('recent');
    expect(parseHotMemoryRanking('RECENT')).toBe('recent');
    expect(parseHotMemoryRanking('  recent  ')).toBe('recent');
    expect(parseHotMemoryRanking('  recency_head  ')).toBe('recency_head');
    expect(parseHotMemoryRanking('reinforced')).toBe('reinforced');
    // Surface-specific fallback when unset/empty, while honoring explicit configured modes.
    expect(parseHotMemoryRanking(undefined, 'recent')).toBe('recent');
    expect(parseHotMemoryRanking(null, 'recent')).toBe('recent');
    expect(parseHotMemoryRanking('', 'recent')).toBe('recent');
    expect(parseHotMemoryRanking('bogus_mode', 'recent')).toBe('recent');
    expect(parseHotMemoryRanking('recency_head', 'recent')).toBe('recency_head');
    expect(parseHotMemoryRanking('reinforced', 'recent')).toBe('reinforced');
  });

  test('recencyHeadSize reserves ceil(topK / 4), clamped to [1, topK] for topK >= 1', () => {
    expect(recencyHeadSize(0)).toBe(0);
    expect(recencyHeadSize(-5)).toBe(0);
    expect(recencyHeadSize(Number.NaN)).toBe(0);
    expect(recencyHeadSize(1)).toBe(1);
    expect(recencyHeadSize(2)).toBe(1);
    expect(recencyHeadSize(4)).toBe(1);
    expect(recencyHeadSize(5)).toBe(2);
    expect(recencyHeadSize(8)).toBe(2);
    expect(recencyHeadSize(10)).toBe(3);
    expect(recencyHeadSize(25)).toBe(7);
  });
});

describe('effectiveRecencyAnchor (git fence-sync defense)', () => {
  test('anchors fenced rows with past valid_from on valid_from instead of re-parsed created_at', () => {
    const oldValidFrom = daysAgo(60);
    const reParsedNow = hoursAgo(0.1);
    const fenced = mkFact({ created_at: reParsedNow, valid_from: oldValidFrom, source: 'fence:reconcile' });
    expect(effectiveRecencyAnchor(fenced).getTime()).toBe(oldValidFrom.getTime());

    const rowNumFenced = mkFact({ created_at: reParsedNow, valid_from: oldValidFrom, source: 'page_extract' });
    expect(effectiveRecencyAnchor({ ...rowNumFenced, fenced: true }).getTime()).toBe(oldValidFrom.getTime());
  });

  test('keeps created_at for non-fenced rows or fenced rows without past valid_from', () => {
    const created = hoursAgo(2);
    const pastValid = daysAgo(30);
    const nonFenced = mkFact({ created_at: created, valid_from: pastValid, source: 'session_capture' });
    expect(effectiveRecencyAnchor(nonFenced).getTime()).toBe(created.getTime());

    const futureValid = new Date(AS_OF.getTime() + MS_PER_DAY);
    const fencedFuture = mkFact({ created_at: created, valid_from: futureValid, source: 'fence:reconcile' });
    expect(effectiveRecencyAnchor(fencedFuture).getTime()).toBe(created.getTime());

    const fencedNull = mkFact({ created_at: created, valid_from: null, source: 'fence:reconcile' });
    expect(effectiveRecencyAnchor(fencedNull).getTime()).toBe(created.getTime());
  });
});

describe('normalizeReinforcementDays', () => {
  test('filters invalid calendar dates, creation day, future dates, deduplicates, sorts, and caps to latest 10', () => {
    const asOfDay = '2026-12-06';
    const createdDay = '2026-11-01';
    const raw = [
      'not-a-date',
      '2026-02-31', // invalid calendar date
      '2026-12-07', // future relative to asOfDay
      createdDay,   // creation day excluded
      '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05',
      '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09',
      '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-12', // duplicate + 11th distinct
    ];
    const norm = normalizeReinforcementDays(raw, createdDay, asOfDay);
    expect(norm.length).toBe(MAX_REINFORCEMENT_HISTORY);
    expect(norm[0]).toBe('2026-11-03');
    expect(norm[norm.length - 1]).toBe('2026-11-12');
    expect(norm.includes(createdDay)).toBe(false);
    expect(norm.includes('2026-12-07')).toBe(false);
    expect(norm.includes('2026-02-31')).toBe(false);
  });
});

describe('worked-table formula verification (autoplan §1.3)', () => {
  test('reproduces exact worked-table scores across trust tiers, ages, and corroborations', () => {
    expect(ACT_R_DECAY).toBe(0.5);
    expect(DEFAULT_ALPHA).toBe(0.5);
    expect(REINFORCE_SUM_CAP).toBe(1.0);

    // 1) 1-hour event, agent_written (conf=0.9) -> blended ~0.595
    const oneHourEvent = computeActrRankScore(
      mkFact({ kind: 'event', confidence: 0.9, created_at: hoursAgo(1), valid_from: hoursAgo(1), trust_tier: 'agent_written' }),
      { asOf: AS_OF, trustTier: 'agent_written', firstObservedAt: hoursAgo(1), normalizedReinforcementDays: [] },
    );
    expect(oneHourEvent.effectiveConfidence).toBeCloseTo(0.895, 2);
    expect(oneHourEvent.actrActivation).toBeCloseTo(0.693, 3);
    expect(oneHourEvent.rankScore).toBeCloseTo(0.595, 2);

    // 2) 45-day preference, 3x confirmed (30/10/2d ago), user_confirmed -> blended ~0.561
    const prefDays = [utcDayAgo(30), utcDayAgo(10), utcDayAgo(2)];
    const prefUserConfirmed = computeActrRankScore(
      mkFact({ kind: 'preference', confidence: 0.9, created_at: daysAgo(45), trust_tier: 'user_confirmed' }),
      { asOf: AS_OF, trustTier: 'user_confirmed', firstObservedAt: daysAgo(45), normalizedReinforcementDays: prefDays },
    );
    expect(prefUserConfirmed.actrActivation).toBeCloseTo(0.561, 2);
    expect(prefUserConfirmed.rankScore).toBeCloseTo(0.561, 2);

    // 3) 45-day preference, 3x confirmed (30/10/2d ago), agent_written -> blended ~0.403
    const prefAgentWritten = computeActrRankScore(
      mkFact({ kind: 'preference', confidence: 0.9, created_at: daysAgo(45), trust_tier: 'agent_written' }),
      { asOf: AS_OF, trustTier: 'agent_written', firstObservedAt: daysAgo(45), normalizedReinforcementDays: prefDays },
    );
    expect(prefAgentWritten.rankScore).toBeCloseTo(0.403, 2);

    // 4) 1-hour fact, external_untrusted (conf=0.9) -> blended ~0.534 (below user_confirmed 3x pref!)
    const untrustedFresh = computeActrRankScore(
      mkFact({ kind: 'fact', confidence: 0.9, created_at: hoursAgo(1), trust_tier: 'external_untrusted' }),
      { asOf: AS_OF, trustTier: 'external_untrusted', firstObservedAt: hoursAgo(1), normalizedReinforcementDays: [] },
    );
    expect(untrustedFresh.rankScore).toBeCloseTo(0.534, 2);
    expect(prefUserConfirmed.rankScore).toBeGreaterThan(untrustedFresh.rankScore);

    // 5) 180-day fact, 1x seen, agent_written -> blended ~0.052 (~8x below 45d 3x preference)
    const staleFact = computeActrRankScore(
      mkFact({ kind: 'fact', confidence: 0.9, created_at: daysAgo(180), trust_tier: 'agent_written' }),
      { asOf: AS_OF, trustTier: 'agent_written', firstObservedAt: daysAgo(180), normalizedReinforcementDays: [] },
    );
    expect(staleFact.actrActivation).toBeCloseTo(0.072, 2);
    expect(staleFact.rankScore).toBeCloseTo(0.052, 2);
    expect(prefAgentWritten.rankScore / staleFact.rankScore).toBeGreaterThan(7);

    // 6) Expired rows always score 0
    const expired = computeActrRankScore(
      mkFact({ kind: 'preference', confidence: 1.0, created_at: hoursAgo(1), expired_at: hoursAgo(0.5) }),
      { asOf: AS_OF, trustTier: 'user_confirmed', firstObservedAt: hoursAgo(1), normalizedReinforcementDays: prefDays },
    );
    expect(expired.rankScore).toBe(0);
    expect(expired.effectiveConfidence).toBe(0);
  });

  test('reinforcement boost is hard-capped at REINFORCE_SUM_CAP = 1.0', () => {
    const tenRecentDays = Array.from({ length: 10 }, (_, i) => utcDayAgo(i + 1));
    const res = computeActrRankScore(
      mkFact({ kind: 'preference', confidence: 1.0, created_at: daysAgo(30), trust_tier: 'user_confirmed' }),
      { asOf: AS_OF, trustTier: 'user_confirmed', firstObservedAt: daysAgo(30), normalizedReinforcementDays: tenRecentDays },
    );
    const maxTheoretical = Math.log(1 + Math.pow(30, -0.5) + REINFORCE_SUM_CAP);
    expect(res.actrActivation).toBeCloseTo(maxTheoretical, 6);
  });
});

describe('trust gates & selectHotMemoryFacts', () => {
  test('canCorroborateCluster and canEnterRecencyHead block untrusted, unconfirmed, and quoted rows', () => {
    expect(canCorroborateCluster({ trustTier: 'external_untrusted' }, 'agent_written')).toBe(false);
    expect(canCorroborateCluster({ trustTier: 'agent_written' }, 'user_confirmed')).toBe(false);
    expect(canCorroborateCluster({ trustTier: 'user_confirmed' }, 'agent_written')).toBe(true);
    expect(canCorroborateCluster({ trustTier: 'user_confirmed', unconfirmed: true }, 'agent_written')).toBe(false);
    expect(canCorroborateCluster({ trustTier: 'user_confirmed', quotedProvenance: true }, 'agent_written')).toBe(false);

    expect(canEnterRecencyHead({ trustTier: 'external_untrusted' })).toBe(false);
    expect(canEnterRecencyHead({ trustTier: 'user_confirmed', unconfirmed: true })).toBe(false);
    expect(canEnterRecencyHead({ trustTier: 'user_confirmed', quotedProvenance: true })).toBe(false);
    expect(canEnterRecencyHead({ trustTier: 'agent_written' })).toBe(true);
  });

  test('pins 25% head (session first under D1, then newest trusted), ranks tail by ACT-R, and strips untrusted boost', () => {
    const candidates: HotMemoryCandidate[] = [
      // Current session fact (older than 1h other fact, still pinned slot 0 under D1)
      { fact: mkFact({ id: 10, kind: 'fact', confidence: 0.7, created_at: hoursAgo(3) }), trustTier: 'agent_written', inSession: true },
      // Untrusted 5-minute-old spam with 10 days of reinforcement — must NOT enter head AND gets 0 reinforcement
      {
        fact: mkFact({ id: 20, kind: 'fact', confidence: 0.95, created_at: hoursAgo(0.1), trust_tier: 'external_untrusted' }),
        trustTier: 'external_untrusted',
        inSession: true, // even in-session untrusted must stay out of head & stay lane 'reinforced'
        reinforcementDays: Array.from({ length: 10 }, (_, i) => utcDayAgo(i + 1)),
      },
      // Fresh 1h trusted event -> pinned slot 1 (recencyHeadSize(8) = 2)
      { fact: mkFact({ id: 30, kind: 'event', confidence: 0.65, created_at: hoursAgo(1) }), trustTier: 'agent_written' },
      // 45d 3x corroborated preference -> top of tail
      {
        fact: mkFact({ id: 40, kind: 'preference', confidence: 0.9, created_at: daysAgo(45), trust_tier: 'user_confirmed' }),
        trustTier: 'user_confirmed',
        reinforcementDays: [utcDayAgo(30), utcDayAgo(10), utcDayAgo(2)],
      },
      // 45d 1x preference (unreinforced) -> below reinforced preference
      {
        fact: mkFact({ id: 50, kind: 'preference', confidence: 0.9, created_at: daysAgo(45), trust_tier: 'user_confirmed' }),
        trustTier: 'user_confirmed',
      },
    ];

    const selected = selectHotMemoryFacts(candidates, { topK: 8, asOf: AS_OF, tailScoring: 'actr' });
    expect(selected.map((s) => s.fact.id)).toEqual([10, 30, 40, 20, 50]);
    expect(selected[0].lane).toBe('session');
    expect(selected[0].pinnedRecencyHead).toBe(true);
    expect(selected[1].lane).toBe('recent_head');
    expect(selected[1].pinnedRecencyHead).toBe(true);
    expect(selected[2].lane).toBe('reinforced');
    expect(selected[2].reinforcedDays).toBe(3);
    // Untrusted candidate got 0 reinforcedDays and lane 'reinforced' (evictable before protected head)
    const untrustedOut = selected.find((s) => s.fact.id === 20)!;
    expect(untrustedOut.pinnedRecencyHead).toBe(false);
    expect(untrustedOut.lane).toBe('reinforced');
    expect(untrustedOut.reinforcedDays).toBe(0);
  });

  test('Arm 1 tailScoring="effective_confidence" keeps protected head while sorting tail by effectiveConfidence', () => {
    const candidates: HotMemoryCandidate[] = [
      { fact: mkFact({ id: 1, kind: 'event', confidence: 0.5, created_at: hoursAgo(1) }), trustTier: 'agent_written' },
      {
        fact: mkFact({ id: 2, kind: 'fact', confidence: 0.95, created_at: daysAgo(60), trust_tier: 'agent_written' }),
        trustTier: 'agent_written',
      },
      {
        fact: mkFact({ id: 3, kind: 'preference', confidence: 0.85, created_at: daysAgo(45), trust_tier: 'user_confirmed' }),
        trustTier: 'user_confirmed',
        reinforcementDays: [utcDayAgo(30), utcDayAgo(10), utcDayAgo(2)],
      },
    ];
    const arm1 = selectHotMemoryFacts(candidates, { topK: 4, asOf: AS_OF, tailScoring: 'effective_confidence' });
    const arm2 = selectHotMemoryFacts(candidates, { topK: 4, asOf: AS_OF, tailScoring: 'actr' });
    // Both pin id=1 (1h event) at index 0
    expect(arm1[0].fact.id).toBe(1);
    expect(arm2[0].fact.id).toBe(1);
    // Under Arm 1 (pure effectiveConfidence), id=2 (0.95 fact, slower decay) beats id=3 (0.85 preference)
    // Under Arm 2 (ACT-R), id=3 (3x corroborated user_confirmed preference) beats id=2 (60d 1x agent_written fact)
    expect(arm1[1].fact.id).toBe(2);
    expect(arm2[1].fact.id).toBe(3);
  });

  test('deterministic total tie-break orders equal-score candidates by id DESC independent of input order', () => {
    const a: HotMemoryCandidate = { fact: mkFact({ id: 101, created_at: daysAgo(10) }), trustTier: 'agent_written' };
    const b: HotMemoryCandidate = { fact: mkFact({ id: 202, created_at: daysAgo(10) }), trustTier: 'agent_written' };
    const fwd = selectHotMemoryFacts([a, b], { topK: 4, asOf: AS_OF });
    const rev = selectHotMemoryFacts([b, a], { topK: 4, asOf: AS_OF });
    expect(fwd.map((s) => s.fact.id)).toEqual([202, 101]);
    expect(rev.map((s) => s.fact.id)).toEqual([202, 101]);
  });

  const candidate = (id: number, days: number, extra: Partial<HotMemoryCandidate> = {}): HotMemoryCandidate => (
    { fact: mkFact({ id, created_at: daysAgo(days) }), trustTier: 'agent_written', ...extra });
  const placed = (candidates: HotMemoryCandidate[], topK: number, ownPreferencePlaces = 2) =>
    selectHotMemoryFacts(candidates, { topK, asOf: AS_OF, ownPreferencePlaces }).map((s) => `${s.fact.id}:${s.lane}`);
  const newer = Array.from({ length: 9 }, (_, i) => candidate(i + 1, i * 0.1 + 0.1));

  test('own preferences: two places after the head, the surest first and never crowded out, then the empty places', () => {
    const own = [candidate(20, 40, { ownPreference: 1 }), candidate(21, 300, { ownPreference: 0, ownPreferenceOnly: true }), candidate(22, 200, { ownPreference: 0, ownPreferenceOnly: true }), candidate(23, 400, { ownPreference: 0, ownPreferenceOnly: true })];
    expect(placed([...newer, ...own], 8).slice(0, 4)).toEqual(['1:recent_head', '2:recent_head', '22:kept_preference', '21:kept_preference']);
    expect(placed([...newer, ...own], 8)).toHaveLength(8);
    // Without places the ones read only for a place are not on the list at all.
    expect(placed([...newer.slice(0, 2), ...own], 8, 0)).toEqual(['1:recent_head', '2:recent_head', '20:reinforced']);
    // An empty list fills in the same order, after what ranks.
    expect(placed([...newer.slice(0, 2), ...own], 8)).toEqual(['1:recent_head', '2:recent_head', '22:kept_preference', '21:kept_preference', '20:reinforced', '23:kept_preference']);
    // Two less sure ones already among the newest leave the surer ones their places.
    const lessSureNewest = [candidate(30, 0.01, { ownPreference: 1 }), candidate(31, 0.02, { ownPreference: 1 })];
    expect(placed([...newer, ...own, ...lessSureNewest], 8).slice(0, 4)).toEqual(['30:recent_head', '31:recent_head', '22:kept_preference', '21:kept_preference']);
    // As sure ones among the newest use up the places.
    expect(placed([...newer, ...own, candidate(32, 0.01, { ownPreference: 0 }), candidate(33, 0.02, { ownPreference: 0 })], 8).filter((l) => l.endsWith('kept_preference'))).toEqual([]);
  });

  test('own preferences: an unmarked one takes a kept place nobody surer needs, never an empty one', () => {
    const unmarked = [100, 200, 300].map((days, i) => candidate(40 + i, days, { ownPreference: 2, unmarkedPreference: true, ownPreferenceOnly: true }));
    const sure = [candidate(50, 400, { ownPreference: 0, ownPreferenceOnly: true }), candidate(51, 500, { ownPreference: 1, ownPreferenceOnly: true })];
    expect(placed([candidate(1, 0.1), ...unmarked], 8)).toEqual(['1:recent_head', '40:kept_preference', '41:kept_preference']);
    expect(placed([candidate(1, 0.1), ...unmarked, sure[0]], 8)).toEqual(['1:recent_head', '50:kept_preference', '40:kept_preference']);
    expect(placed([candidate(1, 0.1), ...unmarked, ...sure], 8)).toEqual(['1:recent_head', '50:kept_preference', '51:kept_preference']);
  });

  test('own preferences: flagged, quoted and untrusted ones get no place, and session facts come first', () => {
    for (const bad of [{ unconfirmed: true }, { quotedProvenance: true }, { trustTier: 'external_untrusted' as const }]) {
      expect(placed([candidate(1, 0.1), candidate(20, 300, { ownPreference: 0, ownPreferenceOnly: true, ...bad })], 8)).toEqual(['1:recent_head']);
    }
    const session = newer.map((c) => ({ ...c, inSession: true }));
    expect(placed([...session, candidate(20, 300, { ownPreference: 0 })], 8).every((l) => l.endsWith(':session'))).toBe(true);
  });
});
