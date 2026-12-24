/**
 * GST-5461 (sb2-03 Step 1): ACT-R power-law reinforcement ranking + protected
 * 25% recency head for query-less hot memory (SessionStart / context_pack /
 * turn_context).
 *
 * Pure TypeScript, zero I/O, zero LLM calls.
 *
 * Design attribution (Apache-2.0):
 *   - Anderson & Schooler (1991), ACT-R declarative base-level activation
 *     (B = ln(sum t_k^-d)).
 *   - thedotmack/claude-mem (Apache-2.0, PR #3414) for the SessionStart
 *     protected recency-head + distinct-day power-law reinforcement shape,
 *     adapted natively to GBrain's kind-decay & trust-tier model
 *     (effectiveConfidence / recallConfidence / confidenceFactor), domain
 *     isolation, and markdown fence-sync recency anchoring.
 */

import type { FactRow } from '../engine.ts';
import { admitsTrust, type TrustTier } from '../trust/tier.ts';
import { confidenceFactor, effectiveConfidence, recallConfidence } from './decay.ts';
import { FENCE_SOURCE_DEFAULT } from './extract-from-fence.ts';
import { isDatedFact } from '../search/fact-relevance.ts';

const MS_PER_DAY = 86_400_000;
const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Power-law decay exponent (ACT-R standard d = 0.5). */
export const ACT_R_DECAY = 0.5;
/** Maximum distinct corroboration UTC days retained per fact. */
export const MAX_REINFORCEMENT_HISTORY = 10;
/** Hard upper cap on alpha * sum(t_k^-d) as defense-in-depth against spam. */
export const REINFORCE_SUM_CAP = 1.0;
/** Default weighting of corroboration boost relative to initial observation. */
export const DEFAULT_ALPHA = 0.5;
/** Widened SessionStart / turn-context fallback window in days (replaces 24h cliff). */
export const DEFAULT_LOOKBACK_DAYS = 90;
/** Fraction of topK reserved for the protected newest-first recency head. */
export const RECENCY_HEAD_RATIO = 0.25;

/** DB-plane runtime switch (default 'recency_head' — GST-5786; 'recent' opts out to legacy 24h-only). */
export const HOT_MEMORY_RANKING_KEY = 'context.hot_memory.ranking';
export const HOT_MEMORY_RANKING_MODES = ['recent', 'recency_head', 'reinforced'] as const;
export type HotMemoryRankingMode = typeof HOT_MEMORY_RANKING_MODES[number];
export const DEFAULT_HOT_MEMORY_RANKING: HotMemoryRankingMode = 'recency_head';
export type HotMemoryLane = 'session' | 'recent_head' | 'kept_preference' | 'reinforced';
export type HotMemoryTailScoring = 'actr' | 'effective_confidence';

export type HotMemoryRankableFact = Pick<
  FactRow,
  'id' | 'kind' | 'confidence' | 'valid_from' | 'valid_until' | 'expired_at' | 'created_at' | 'source' | 'trust_tier'
>;

export interface HotMemoryCandidate<R extends HotMemoryRankableFact = HotMemoryRankableFact> {
  fact: R;
  /** Authoritative trust tier (from activation check or row). */
  trustTier: TrustTier;
  /** True when the fact sits in a markdown ## Facts fence (row_num != null). */
  fenced?: boolean;
  /** True when at least one eligible cluster member belongs to the caller's session. */
  inSession?: boolean;
  /** True when the row carries an unconfirmed write-gate instruction flag. */
  unconfirmed?: boolean;
  /** True when any cluster member originates from quoted third-party text. */
  quotedProvenance?: boolean;
  /** Earliest eligible observation anchor for ACT-R age calculation. */
  firstObservedAt?: Date;
  /** Most recent eligible observation anchor for recency-head ordering. */
  recencyAnchor?: Date;
  /** Distinct UTC 'YYYY-MM-DD' corroboration days from eligible same-domain members. */
  reinforcementDays?: readonly string[];
  /** The user's own preference (own-preferences.ts): 0 when the owner confirmed it; a higher number comes later. */
  ownPreference?: number;
  /** Nothing marks it as the user's, so it takes a kept place at most, never an empty one. */
  unmarkedPreference?: boolean;
  /** Read only as an own preference (outside the ranked window), so it takes a kept or an empty place and never ranks. */
  ownPreferenceOnly?: boolean;
}

export interface SelectedHotMemoryFact<R extends HotMemoryRankableFact = HotMemoryRankableFact> {
  fact: R;
  lane: HotMemoryLane;
  /** Protected in the top recency head; evicted only after all non-pinned tail items. */
  pinnedRecencyHead: boolean;
  /** Deterministic 0-based position in the final emitted list. */
  rankIndex: number;
  /** Count of distinct corroboration UTC days beyond first observation. */
  reinforcedDays: number;
  /** Wire effective confidence (always effectiveConfidence(fact, asOf)). */
  effectiveConfidence: number;
  /** Internal ranking score used for tail ordering. */
  rankScore: number;
}

export interface SelectHotMemoryOpts {
  topK: number;
  asOf?: Date;
  alpha?: number;
  tailScoring?: HotMemoryTailScoring;
  /** Places kept for the user's own preferences (startup list only; default 0). */
  ownPreferencePlaces?: number;
}

/**
 * Parse `context.hot_memory.ranking`:
 * - Unset or empty resolves to `defaultMode` ('recency_head' by default).
 * - Explicit 'recent', 'recency_head', and 'reinforced' select that mode.
 * - Any other non-empty unrecognized value fails safe to legacy 'recent' so a mistyped opt-out never widens recall.
 */
export function parseHotMemoryRanking(
  raw: string | null | undefined,
  defaultMode: HotMemoryRankingMode = DEFAULT_HOT_MEMORY_RANKING,
): HotMemoryRankingMode {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return defaultMode;
  if (norm === 'recent') return 'recent';
  if (norm === 'recency_head') return 'recency_head';
  if (norm === 'reinforced') return 'reinforced';
  return 'recent';
}

/** Protected recency-head slot count: ceil(topK / 4), at least 1 when topK >= 1. */
export function recencyHeadSize(topK: number): number {
  if (!Number.isFinite(topK) || topK <= 0) return 0;
  const k = Math.floor(topK);
  return Math.min(k, Math.max(1, Math.ceil(k * RECENCY_HEAD_RATIO)));
}

/** Format a finite Date as UTC 'YYYY-MM-DD', or null when invalid. */
export function utcDayOf(date: Date): string | null {
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function isValidUtcDay(day: string): boolean {
  if (!UTC_DAY_RE.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === day;
}

/**
 * Recency anchor defending against git-backed fence-sync `created_at = now()`
 * hijacks: when a fenced row (`row_num != null` or `source === 'fence:reconcile'`)
 * carries a past `valid_from < created_at`, anchor recency on `valid_from`.
 *
 * Note: undated fenced rows (`valid_from === null`) have no historical date
 * column in Step 1 and rely on Step 2's persistent `first_observed_at` for full
 * rebuild invariance.
 */
export function effectiveRecencyAnchor(
  fact: Pick<FactRow, 'created_at' | 'valid_from' | 'source'> & { fenced?: boolean },
): Date {
  const isFenced = fact.fenced === true || fact.source === FENCE_SOURCE_DEFAULT;
  if (
    isFenced &&
    fact.valid_from != null &&
    Number.isFinite(fact.valid_from.getTime()) &&
    Number.isFinite(fact.created_at.getTime()) &&
    fact.valid_from.getTime() < fact.created_at.getTime()
  ) {
    return fact.valid_from;
  }
  return fact.created_at;
}

/**
 * Normalize corroboration UTC day strings: keep only valid calendar dates
 * strictly distinct from `firstObservedDay` and not in the future relative to
 * `asOfUtcDay`, deduplicated, sorted ascending, capped to the latest
 * `MAX_REINFORCEMENT_HISTORY` (10) days.
 */
export function normalizeReinforcementDays(
  days: readonly string[],
  firstObservedDay: string | null,
  asOfUtcDay: string,
): string[] {
  const unique = new Set<string>();
  for (const day of days) {
    if (typeof day !== 'string') continue;
    if (!isValidUtcDay(day)) continue;
    if (firstObservedDay !== null && day === firstObservedDay) continue;
    if (day > asOfUtcDay) continue;
    unique.add(day);
  }
  const sorted = [...unique].sort();
  return sorted.length > MAX_REINFORCEMENT_HISTORY
    ? sorted.slice(-MAX_REINFORCEMENT_HISTORY)
    : sorted;
}

/**
 * Trust & safety gate for capture-cluster corroboration: only unflagged,
 * non-quoted observations at trust tier >= agent_written and >= the
 * representative's own tier may contribute a reinforcement day.
 */
export function canCorroborateCluster(
  member: { trustTier: TrustTier; unconfirmed?: boolean; quotedProvenance?: boolean },
  representativeTier: TrustTier,
): boolean {
  if (member.unconfirmed === true || member.quotedProvenance === true) return false;
  if (!admitsTrust(member.trustTier, 'agent_written')) return false;
  return admitsTrust(member.trustTier, representativeTier);
}

/**
 * Trust & safety gate for protected recency-head admission: untrusted external
 * text, unconfirmed write-gate-flagged rows, and third-party quoted chat facts
 * never take protected recency-head slots ahead of trusted facts.
 */
export function canEnterRecencyHead(
  candidate: Pick<HotMemoryCandidate, 'trustTier' | 'unconfirmed' | 'quotedProvenance'>,
): boolean {
  if (candidate.unconfirmed === true || candidate.quotedProvenance === true) return false;
  return candidate.trustTier !== 'external_untrusted';
}

function ageDays(then: Date, asOf: Date): number {
  const thenMs = then.getTime();
  if (!Number.isFinite(thenMs)) return 1;
  return Math.max(1, Math.floor((asOf.getTime() - thenMs) / MS_PER_DAY));
}

function ageDaysUtc(utcDay: string, asOf: Date): number {
  const ms = Date.parse(`${utcDay}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return 1;
  return Math.max(1, Math.floor((asOf.getTime() - ms) / MS_PER_DAY));
}

/**
 * Blended ACT-R activation × GBrain confidence/trust factor.
 * Formula: ln(1 + age(firstObserved)^-0.5 + min(1.0, alpha * sum(age(day_k)^-0.5)))
 *          * confidenceFactor(recallConfidence(fact, isDatedFact(fact), asOf)).
 */
export function computeActrRankScore(
  fact: HotMemoryRankableFact,
  opts: {
    asOf: Date;
    trustTier: TrustTier;
    firstObservedAt: Date;
    normalizedReinforcementDays: readonly string[];
    alpha?: number;
  },
): { actrActivation: number; effectiveConfidence: number; rankScore: number } {
  const { asOf, trustTier, firstObservedAt, normalizedReinforcementDays } = opts;
  const alpha = opts.alpha ?? DEFAULT_ALPHA;
  const effConf = effectiveConfidence(fact as unknown as FactRow, asOf);
  const expired =
    (fact.expired_at != null && fact.expired_at.getTime() <= asOf.getTime()) ||
    (fact.valid_until != null && fact.valid_until.getTime() <= asOf.getTime());
  if (expired) {
    return { actrActivation: 0, effectiveConfidence: 0, rankScore: 0 };
  }

  let reinforcementSum = 0;
  for (const day of normalizedReinforcementDays) {
    reinforcementSum += Math.pow(ageDaysUtc(day, asOf), -ACT_R_DECAY);
  }
  const cappedBoost = Math.min(REINFORCE_SUM_CAP, alpha * reinforcementSum);
  const actrActivation = Math.log(
    1 + Math.pow(ageDays(firstObservedAt, asOf), -ACT_R_DECAY) + cappedBoost,
  );
  const beliefWeight = recallConfidence(
    { ...fact, trust_tier: trustTier },
    isDatedFact(fact),
    asOf,
  );
  const rankScore = actrActivation * confidenceFactor(beliefWeight);
  return { actrActivation, effectiveConfidence: effConf, rankScore };
}

interface ScoredCandidate<R extends HotMemoryRankableFact> {
  candidate: HotMemoryCandidate<R>;
  anchorMs: number;
  createdMs: number;
  eligibleHead: boolean;
  reinforcedDays: number;
  effectiveConfidence: number;
  rankScore: number;
}

function cmpRecency<R extends HotMemoryRankableFact>(a: ScoredCandidate<R>, b: ScoredCandidate<R>): number {
  return (
    b.anchorMs - a.anchorMs ||
    b.effectiveConfidence - a.effectiveConfidence ||
    b.createdMs - a.createdMs ||
    b.candidate.fact.id - a.candidate.fact.id
  );
}

function cmpRank<R extends HotMemoryRankableFact>(a: ScoredCandidate<R>, b: ScoredCandidate<R>): number {
  return (
    b.rankScore - a.rankScore ||
    b.effectiveConfidence - a.effectiveConfidence ||
    b.anchorMs - a.anchorMs ||
    b.createdMs - a.createdMs ||
    b.candidate.fact.id - a.candidate.fact.id
  );
}

/**
 * Deterministic hot-memory selector combining:
 *   1. Session-first retention (Choice D1): current session's trusted facts stay
 *      first, with remaining open spots filled from wider ranked history.
 *   2. Protected 25% recency head: top `ceil(topK / 4)` slots stay pinned in
 *      newest-first anchor order as a contiguous prefix so downstream budget
 *      trimmers (turn-context, context_pack, session-start-output) shed tail
 *      facts before touching what just happened.
 *   3. Own preferences (`ownPreferencePlaces`, startup list only): the confirmed ones first, each group newest first,
 *      until that many are on the list, whatever their age. Ones already picked above count.
 *   4. Blended ACT-R × GBrain trust/confidence tail ranking with strict total
 *      tie-breaking (never pairwise epsilon).
 *   5. Own preferences again, in the same order and without the unmarked ones, in places still empty.
 */
export function selectHotMemoryFacts<R extends HotMemoryRankableFact>(
  candidates: readonly HotMemoryCandidate<R>[],
  opts: SelectHotMemoryOpts,
): SelectedHotMemoryFact<R>[] {
  const topK = Math.max(0, Math.floor(opts.topK));
  if (topK === 0 || candidates.length === 0) return [];

  const asOf = opts.asOf ?? new Date();
  const asOfUtcDay = utcDayOf(asOf) ?? new Date().toISOString().slice(0, 10);
  const headBudget = recencyHeadSize(topK);
  const alpha = opts.alpha ?? DEFAULT_ALPHA;
  const tailScoring = opts.tailScoring ?? 'actr';

  const scored: ScoredCandidate<R>[] = candidates.map((candidate) => {
    const anchor = candidate.recencyAnchor ?? effectiveRecencyAnchor({ ...candidate.fact, fenced: candidate.fenced });
    const firstObservedAt = candidate.firstObservedAt ?? anchor;
    const eligibleHead = canEnterRecencyHead(candidate);
    const eligibleBoost =
      candidate.unconfirmed !== true &&
      candidate.quotedProvenance !== true &&
      admitsTrust(candidate.trustTier, 'agent_written');
    const normDays =
      eligibleBoost && candidate.reinforcementDays?.length
        ? normalizeReinforcementDays(candidate.reinforcementDays, utcDayOf(firstObservedAt), asOfUtcDay)
        : [];
    const effConf = effectiveConfidence(candidate.fact as unknown as FactRow, asOf);
    const rankScore =
      tailScoring === 'effective_confidence'
        ? effConf
        : computeActrRankScore(candidate.fact, {
            asOf,
            trustTier: candidate.trustTier,
            firstObservedAt,
            normalizedReinforcementDays: normDays,
            alpha,
          }).rankScore;

    return {
      candidate,
      anchorMs: Number.isFinite(anchor.getTime()) ? anchor.getTime() : 0,
      createdMs: Number.isFinite(candidate.fact.created_at.getTime()) ? candidate.fact.created_at.getTime() : 0,
      eligibleHead,
      reinforcedDays: normDays.length,
      effectiveConfidence: effConf,
      rankScore,
    };
  });

  const picked = new Set<ScoredCandidate<R>>();
  const ordered: Array<{ item: ScoredCandidate<R>; lane: HotMemoryLane; pinned: boolean }> = [];

  // 1. Pinned protected recency head — trusted current-session facts first (Choice D1),
  //    then remaining head slots filled newest-first from trusted non-session pool.
  const trustedSession = scored.filter((s) => s.candidate.inSession === true && s.eligibleHead);
  trustedSession.sort(cmpRecency);
  for (const s of trustedSession) {
    if (ordered.length >= headBudget) break;
    picked.add(s);
    ordered.push({ item: s, lane: 'session', pinned: true });
  }

  if (ordered.length < headBudget) {
    const trustedOther = scored.filter((s) => !picked.has(s) && s.candidate.inSession !== true && s.candidate.ownPreferenceOnly !== true && s.eligibleHead);
    trustedOther.sort(cmpRecency);
    for (const s of trustedOther) {
      if (ordered.length >= headBudget) break;
      picked.add(s);
      ordered.push({ item: s, lane: 'recent_head', pinned: true });
    }
  }

  // 2. Remaining trusted current-session facts (when session has > headBudget facts, D1 keeps them before older history).
  if (ordered.length < topK) {
    const extraSession = trustedSession.filter((s) => !picked.has(s));
    extraSession.sort(cmpRank);
    for (const s of extraSession) {
      if (ordered.length >= topK) break;
      picked.add(s);
      ordered.push({ item: s, lane: 'session', pinned: false });
    }
  }

  // 3. Kept places. An own preference counts only the ones at least as well marked, so a less certain one never crowds it out.
  const ownPlaces = opts.ownPreferencePlaces ?? 0;
  const ownRank = (s: ScoredCandidate<R>) => s.candidate.ownPreference ?? Infinity;
  const own = ownPlaces > 0 ? scored.filter((s) => s.candidate.ownPreference !== undefined && s.eligibleHead) : [];
  own.sort((a, b) => ownRank(a) - ownRank(b) || cmpRecency(a, b));
  const placeOwn = (s: ScoredCandidate<R>) => {
    if (picked.has(s) || ordered.length >= topK) return;
    picked.add(s);
    ordered.push({ item: s, lane: 'kept_preference', pinned: false });
  };
  for (const s of own) if (ordered.filter((o) => ownRank(o.item) <= ownRank(s)).length < ownPlaces) placeOwn(s);

  // 4. Ranked tail — all remaining unselected candidates (including untrusted/unconfirmed/quoted) sorted by cmpRank.
  if (ordered.length < topK) {
    const tail = scored.filter((s) => !picked.has(s) && s.candidate.ownPreferenceOnly !== true);
    tail.sort(cmpRank);
    for (const s of tail) {
      if (ordered.length >= topK) break;
      picked.add(s);
      ordered.push({ item: s, lane: 'reinforced', pinned: false });
    }
  }

  // 5. Empty places.
  own.filter((s) => s.candidate.unmarkedPreference !== true).forEach(placeOwn);

  return ordered.map(({ item, lane, pinned }, idx) => ({
    fact: item.candidate.fact,
    lane,
    pinnedRecencyHead: pinned,
    rankIndex: idx,
    reinforcedDays: item.reinforcedDays,
    effectiveConfidence: item.effectiveConfidence,
    rankScore: item.rankScore,
  }));
}
