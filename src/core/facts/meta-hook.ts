/**
 * v0.31 — `_meta.brain_hot_memory` MCP injection helper.
 *
 * Per /plan-eng-review eD3 + eE4 + eD10:
 *
 *   - Best-effort: own try/catch in the dispatcher; any error here degrades
 *     to no-_meta rather than failing the tool call.
 *   - Cache key is (source_id, session_id, hash(takesHoldersAllowList sorted),
 *     caller identity hash). Visibility-aware: cache entries don't bleed across
 *     token tiers or across the people one credential reads for.
 *   - 30s TTL per session. A successful mutating tool call on the engine
 *     drops that engine's entries (`invalidateHotMemoryForEngine`, called by
 *     dispatch on every MCP transport), and every hit revalidates the
 *     source's withdrawal-ledger watermark, so a forget committed by any
 *     process is never served from the cache.
 *   - #5575 ENG-11: the key also folds the effective read eligibility (floor
 *     and activation control), and every hit revalidates the brain's trust
 *     policy generation (eligibility/generation.ts), read before the rows.
 *     A tier change, quarantine transition, floor or `trust.%` config change
 *     or purge in any process makes the next call rebuild. When the
 *     generation cannot be read, or the rebuild fails, nothing is delivered;
 *     a cached payload is never served in its place.
 *   - Facts are read through the 'hot_memory' proactive eligibility (floor,
 *     quarantined pages, needs_rederive in SQL; activation control by
 *     eligibility/activation.ts after ranking), and each carries its
 *     `trust_tier` and `origin`. The payload's `suppressed` field counts what
 *     activation control withheld, never its content (DX-10).
 *   - Cap at top-K facts per response so the injection stays lean.
 *   - A session with no facts of its own falls back to the source's newest
 *     24h facts unless the caller passes `sessionOnly` (the IPC handlers do
 *     when `context.hot_memory.session_only` is on); the flag is part of the
 *     cache key, so the two answers never share an entry.
 *
 * Both stdio and HTTP MCP transports pass this hook into dispatchToolCall
 * so the felt-memory feature works on every transport.
 */

import type { OperationContext } from './../operations.ts';
import { MAX_SEARCH_LIMIT, type BrainEngine, type FactRow } from './../engine.ts';
import { effectiveConfidence } from './decay.ts';
import { readHolders } from '../ops/context.ts';
import { collapseHotFacts, type CollapsedHotFact } from './capture-dedup.ts';
import { proactiveEligibility } from '../eligibility/registry.ts';
import { partitionForActivation, suppressionSummary, type ActivationPartition, type SuppressionSummary } from '../eligibility/activation.ts';
import { trustFields } from '../eligibility/labels.ts';
import { factsFromQuotedPages, fenceTranscriptText, isQuotedFactSource, quoteFacts } from '../search/transcript-quote.ts';
import { eligibilityCacheField, readTrustGeneration } from '../eligibility/generation.ts';
import { appliesRemoteReadPolicy, callerIsOwner, callerRelaxesPrivacy, currentCallerAccess, currentOwnerOnlyForm, privateFactSources, privateReadableSources, resolveExcludePrivatePages, worldOnlyFacts } from '../search/private-visibility.ts';
import { withStrictWorldAccess } from '../context/context-pack-bounded.ts';
import { isConfigTruthy } from '../config.ts';
import { callerIdentityKey, ownedPageWithdrawalSubject } from '../access/member-facts.ts';
import { applySlotEnds } from '../search/slot-ends.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { admitsTrust, OWNER_TIER_FLOOR } from '../trust/tier.ts';
import {
  canCorroborateCluster,
  canEnterRecencyHead,
  DEFAULT_HOT_MEMORY_RANKING,
  DEFAULT_LOOKBACK_DAYS,
  effectiveRecencyAnchor,
  HOT_MEMORY_RANKING_KEY,
  parseHotMemoryRanking,
  selectHotMemoryFacts,
  utcDayOf,
  type HotMemoryCandidate,
  type HotMemoryLane,
  type HotMemoryRankingMode,
  type HotMemoryTailScoring,
} from './reinforcement.ts';
import { OWN_PREFERENCE_PLACES, wordedLikeAnOrder, type OwnPreferenceRead } from './own-preferences.ts';

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_TOP_K = 10;

/**
 * Hard bound on cache entries. The key folds caller-controlled
 * `_meta.session_id`, so without a bound a remote caller could grow the map
 * without limit by minting fresh session ids per call. On overflow the entry
 * with the OLDEST expiry is evicted (it dies soonest anyway; expiries are
 * near-uniform, clamped shorter only when a row's valid_until lands inside
 * the window).
 */
export const HOT_MEMORY_CACHE_MAX_ENTRIES = 1000;

/** DB-plane, default false: hot memory never falls back to other sessions' facts. */
export const HOT_MEMORY_SESSION_ONLY_KEY = 'context.hot_memory.session_only';
export { HOT_MEMORY_RANKING_KEY, type HotMemoryLane, type HotMemoryRankingMode };

/** The serve-side reading of `context.hot_memory.session_only`; an unreadable value keeps the default (false). */
export async function readHotMemorySessionOnly(engine: Pick<BrainEngine, 'getConfig'>): Promise<boolean> {
  return isConfigTruthy(await engine.getConfig(HOT_MEMORY_SESSION_ONLY_KEY).catch(() => null));
}

/**
 * DB-plane reading of `context.hot_memory.ranking`.
 * - A successfully read missing/empty key resolves to `defaultMode` ('recency_head' by default;
 *   passive MCP `_meta` passes 'recent' so unset brains keep legacy 24h wire payloads while explicit
 *   'recency_head' / 'reinforced' configs are still honored).
 * - Non-empty unrecognized values, missing `getConfig`, or read errors fail safe to 'recent' so a
 *   mistyped opt-out or transient error never widens recall to 90d cross-session backfill.
 */
export async function readHotMemoryRanking(
  engine: Partial<Pick<BrainEngine, 'getConfig'>>,
  defaultMode: HotMemoryRankingMode = DEFAULT_HOT_MEMORY_RANKING,
): Promise<HotMemoryRankingMode> {
  if (typeof engine.getConfig !== 'function') return 'recent';
  try {
    return parseHotMemoryRanking(await engine.getConfig(HOT_MEMORY_RANKING_KEY), defaultMode);
  } catch (err) { // silent-read-ok: unreadable runtime ranking switch fails safe to legacy 'recent' so an explicit opt-out is never widened on error
    rethrowCapabilityRefusal(err);
    return 'recent';
  }
}

interface CacheEntry {
  expiresAt: number;
  payload: Record<string, unknown> | undefined;
  withdrawals?: string;
  /** The trust policy generation the payload was built under (ENG-11). */
  trustGeneration?: string;
  engineKey: string;
  sourceId: string;
  sessionId: string | null;
}

const _cache = new Map<string, CacheEntry>();
const _generations = new WeakMap<object, number>();

/**
 * Drop every cached payload built from `engine` and bump its generation, so
 * a build that read the database before the write cannot store its stale
 * result afterwards.
 */
export function invalidateHotMemoryForEngine(engine: object): void {
  _generations.set(engine, (_generations.get(engine) ?? 0) + 1);
  const key = ENGINE_KEYS.get(engine);
  if (!key) return;
  for (const [k, v] of _cache) if (v.engineKey === key) _cache.delete(k);
}

/**
 * Changes whenever a withdrawal is recorded for the source or (GBRA-218) a folder rulebook is installed, by any process.
 * Read-only embedder engines without raw SQL fall back to the TTL alone.
 */
async function withdrawalWatermark(engine: OperationContext['engine'], sourceId: string): Promise<string> {
  if (typeof engine.executeRaw !== 'function') return '';
  const [row] = await engine.executeRaw<{ n: number; at: string | null; rules: string | null }>(
    `SELECT count(*)::int AS n, max(withdrawn_at)::text AS at,
       (SELECT md5(coalesce(string_agg(source_id || '/' || rule_id || '/' || prefix || '/' || array_to_string(readable_by, ',') || '/' || revision::text, '|' ORDER BY source_id, rule_id), '')) FROM access_rules)
         || ':' || (SELECT md5(coalesce(string_agg(source_id || '/' || prefix || '/' || reason || '/' || coalesce(revision::text, ''), '|' ORDER BY source_id, prefix, reason), '')) FROM access_pending_coverage) AS rules
     FROM fact_withdrawals WHERE source_id = $1`, [sourceId]);
  return `${row?.n ?? 0}:${row?.at ?? ''}:${row?.rules ?? ''}`;
}

/** Bounded set: evict the oldest-expiry entry when inserting at capacity. */
function cacheSet(key: string, entry: CacheEntry): void {
  if (!_cache.has(key) && _cache.size >= HOT_MEMORY_CACHE_MAX_ENTRIES) {
    let oldestKey: string | null = null;
    let oldestExpiry = Infinity;
    for (const [k, v] of _cache) {
      if (v.expiresAt < oldestExpiry) {
        oldestExpiry = v.expiresAt;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) _cache.delete(oldestKey);
  }
  _cache.set(key, entry);
}

/**
 * Build the `_meta.brain_hot_memory` payload for an MCP tool-call response.
 *
 * Returns undefined when there's nothing to inject (no facts, no source
 * context, helper disabled, etc.). Errors are absorbed by the caller's
 * try/catch in dispatch.ts, so this function is allowed to throw — but it
 * should fail cleanly rather than throw on the happy path.
 */
export interface HotMemoryFactPreview {
  id: number;
  fact: string;
  kind: FactRow['kind'];
  notability: FactRow['notability'];
  entity_slug: string | null;
  entity_slugs?: string[];
  valid_from: string | null;
  created_at: string;
  context: string | null;
  confidence: number;
  attributed_to?: string | null;
  trust_tier?: FactRow['trust_tier'];
  origin?: string;
  unconfirmed?: true;
  quoted?: 'fact' | 'transcript';
}

export interface GetBrainHotMemoryOpts {
  topK?: number;
  ttlMs?: number;
  sessionOnly?: boolean;
  untrusted?: boolean;
  /** Override `context.hot_memory.ranking`; when omitted, reads DB config (defaulting to 'recency_head' on active surfaces and 'recent' on passive MCP `_meta` when unset). */
  ranking?: HotMemoryRankingMode;
  /** Surface opt-in (`turn_context`, `context_pack`): defaults unset ranking to 'recency_head', reads `session_only`, and allows widened 90d fallback & D1 session-fill. False on passive MCP `_meta`. */
  allowWidenedFallback?: boolean;
  /**
   * Ranked-mode pre-selection filter (e.g. turn-context cross-turn priorContextText dedupe).
   * Applied BEFORE selectHotMemoryFacts so the protected 25% recency head stays sized for the
   * delivered topK and already-surfaced facts never starve later turns. Bypasses the TTL cache.
   */
  excludeFact?: (fact: HotMemoryFactPreview) => boolean;
  /** Internal eval/test override for tail scoring ('actr' default, 'effective_confidence' for Arm 1 control). */
  tailScoring?: HotMemoryTailScoring;
  /** Internal deterministic clock for tests/evals; bypasses wall-clock TTL cache when supplied. */
  now?: Date;
  /** Strictly enforce world-only facts and private-page exclusion even when remote privacy is relaxed (push surfaces). */
  forceExcludePrivate?: boolean;
  /** The startup list: keep places for the user's own preferences, whatever their age. Off for the per-message block and passive `_meta`. */
  keepOwnPreferences?: boolean;
}

const OWN_PREFERENCE_READS: readonly OwnPreferenceRead[] = ['confirmed', 'said', 'unmarked_before_marks'];

type AdmittedFact = ActivationPartition<FactRow>['kept'][number];
type RankedHotRow = CollapsedHotFact<FactRow> & {
  collapsed_ids: number[];
  _lane: HotMemoryLane;
  _reinforcedDays: number;
  _ownPreference: boolean;
  _unmarkedPreference: boolean;
  _unconfirmed: boolean;
  _quotedProvenance: boolean;
  quoted?: 'fact' | 'transcript';
};

/** Quote ranked hot rows, preserving source-only transcript provenance from any collapsed cluster member. */
async function quoteRankedRows<T extends { id: number; fact: string; source?: string | null; collapsed_ids?: number[]; _quotedProvenance?: boolean }>(
  engine: Pick<BrainEngine, 'executeRaw' | 'listFactQuotedPageMatches'>,
  rows: T[],
  untrusted: boolean,
): Promise<Array<T & { quoted?: 'transcript' }>> {
  const quoted = await quoteFacts(engine, rows, untrusted);
  return quoted.map((r) =>
    r._quotedProvenance && !r.quoted
      ? { ...r, fact: fenceTranscriptText(r.fact, `fact ${r.id}`), quoted: 'transcript' as const }
      : r,
  );
}

function pickNewestAdmitted(list: readonly AdmittedFact[]): AdmittedFact {
  return list.reduce((a, b) =>
    b.item.created_at.getTime() > a.item.created_at.getTime() ||
    (b.item.created_at.getTime() === a.item.created_at.getTime() && b.item.id > a.item.id)
      ? b
      : a,
  );
}

/** Adds the rows of the own-preference reads, best marked first, to `fetched`. True when a read failed, which costs only its places. */
function addOwnPreferences(reads: readonly PromiseSettledResult<FactRow[]>[], fetched: FactRow[], ownRank: Map<number, number>, ownOnly: Set<number>): boolean {
  const ranked = new Set(fetched.map((r) => r.id));
  let failed = false;
  reads.forEach((read, order) => {
    if (read.status === 'rejected') {
      rethrowCapabilityRefusal(read.reason);
      failed = true;
      return;
    }
    for (const row of read.value) {
      if (ownRank.has(row.id) || wordedLikeAnOrder(row)) continue;
      ownRank.set(row.id, order);
      if (ranked.has(row.id)) continue;
      ownOnly.add(row.id);
      fetched.push(row);
    }
  });
  return failed;
}

/** The newest of the best-marked own preferences in a cluster, or undefined when it holds none. */
function pickOwnPreference(members: readonly AdmittedFact[], ownRank: ReadonlyMap<number, number>): AdmittedFact | undefined {
  const own = members.filter((m) => ownRank.has(m.item.id));
  if (own.length === 0) return undefined;
  const best = Math.min(...own.map((m) => ownRank.get(m.item.id)!));
  return pickNewestAdmitted(own.filter((m) => ownRank.get(m.item.id) === best));
}

/**
 * GST-5461 Step 1 non-legacy selection pipeline:
 *   1. Fetch session facts + (Choice D1, when allowWidenedFallback && !sessionOnly) widened 90d pool concurrently.
 *      The startup list also reads the user's own preferences of any age (`keepOwnPreferences`).
 *   2. Apply read-time slot ends.
 *   3. Partition each raw candidate via activation control BEFORE collapsing (so a withheld newer
 *      copy never hides an eligible older duplicate).
 *   4. Domain-partitioned collapseHotFacts (visibility + member-page isolation) preserving constituent IDs.
 *   5. Third-party quoted provenance check + trust-gated capture-cluster corroboration days.
 *   6. Optional pre-selection excludeFact filter (quoted once, before topK head sizing).
 *   7. selectHotMemoryFacts: protected 25% recency head + ACT-R × GBrain trust/confidence tail.
 */
async function selectRankedHotFacts(
  ctx: OperationContext,
  params: {
    sourceId: string;
    sessionId: string | null;
    sessionOnly: boolean;
    allowWidenedFallback: boolean;
    untrusted: boolean;
    topK: number;
    visibility: ('world' | 'private')[] | undefined;
    excludePrivate: boolean;
    worldOnly: boolean;
    policy: Awaited<ReturnType<typeof proactiveEligibility>>;
    eligibility: Awaited<ReturnType<typeof proactiveEligibility>>;
    keepOwnPreferences: boolean;
    excludeFact?: (fact: HotMemoryFactPreview) => boolean;
    tailScoring: HotMemoryTailScoring;
    now: Date;
  },
): Promise<{ rows: RankedHotRow[]; suppressed: SuppressionSummary | undefined; alreadyQuoted: boolean; degradedBackfill: boolean }> {
  const {
    sourceId, sessionId, sessionOnly, allowWidenedFallback, untrusted, topK,
    visibility, excludePrivate, worldOnly, policy, eligibility, keepOwnPreferences, excludeFact, tailScoring, now,
  } = params;

  const sessionLimit = Math.min(topK * 3, MAX_SEARCH_LIMIT);
  let fetched: FactRow[] = [];
  let degradedBackfill = false;
  const ownRank = new Map<number, number>();
  const ownOnly = new Set<number>();
  if (!sessionOnly && allowWidenedFallback) {
    // Fetch current session rows and bounded 90d pool concurrently so raw duplicate/expired/withheld
    // session rows can never suppress 90d backfill or drop cross-day corroborations.
    // Preserve a populated current-session read if the 90d backfill fails with an ordinary error.
    const since = new Date(now.getTime() - DEFAULT_LOOKBACK_DAYS * 86_400_000);
    const [sessionRes, wideRes, ...ownRes] = await Promise.allSettled([
      sessionId
        ? ctx.engine.listFactsBySession(sourceId, sessionId, {
            activeOnly: true, limit: sessionLimit, visibility, excludePrivate, fingerprint: true, eligibility, excludeAuditRows: true,
          })
        : Promise.resolve([] as FactRow[]),
      ctx.engine.listFactsSince(sourceId, since, {
        activeOnly: true, limit: MAX_SEARCH_LIMIT, visibility, excludePrivate, fingerprint: true, eligibility, excludeAuditRows: true,
      }),
      ...(keepOwnPreferences ? OWN_PREFERENCE_READS : []).map((ownPreferences) => ctx.engine.listFactsSince(sourceId, new Date(0), {
        activeOnly: true, limit: sessionLimit, visibility, excludePrivate, fingerprint: true, eligibility: { ...eligibility, suppressFlagged: true }, ownPreferences,
      })),
    ]);
    if (sessionRes.status === 'rejected') throw sessionRes.reason;
    const sessionRows = sessionRes.value;
    let wideRows: FactRow[];
    if (wideRes.status === 'rejected') {
      rethrowCapabilityRefusal(wideRes.reason);
      if (sessionRows.length === 0) throw wideRes.reason;
      wideRows = [];
      degradedBackfill = true;
    } else {
      wideRows = wideRes.value;
    }
    if (sessionRows.length === 0) {
      fetched = wideRows;
    } else {
      fetched = [...sessionRows];
      const seen = new Set(fetched.map((r) => r.id));
      for (const row of wideRows) {
        if (!seen.has(row.id)) {
          seen.add(row.id);
          fetched.push(row);
        }
      }
    }
    if (addOwnPreferences(ownRes, fetched, ownRank, ownOnly)) degradedBackfill = true;
  } else {
    if (sessionId) {
      fetched = await ctx.engine.listFactsBySession(sourceId, sessionId, {
        activeOnly: true, limit: sessionLimit, visibility, excludePrivate, fingerprint: true, eligibility, excludeAuditRows: true,
      });
    }
    if (!sessionOnly && !allowWidenedFallback && fetched.length === 0) {
      fetched = await ctx.engine.listFactsSince(sourceId, new Date(now.getTime() - 24 * 60 * 60 * 1000), {
        activeOnly: true, limit: sessionLimit, visibility, excludePrivate, fingerprint: true, eligibility, excludeAuditRows: true,
      });
    }
  }

  fetched = await applySlotEnds(
    ctx.engine,
    { sourceId, worldOnly, excludePrivate, minTrust: policy.floor, suppressFlagged: policy.suppressFlagged },
    fetched,
    { activeOnly: true },
  );
  if (fetched.length === 0) return { rows: [], suppressed: undefined, alreadyQuoted: false, degradedBackfill };

  // Astra High #8: per-raw-candidate activation BEFORE collapse so a withheld newer duplicate never hides an eligible older copy.
  const { kept: admitted, withheld } = await partitionForActivation(
    ctx.engine,
    fetched,
    (r) => ({ table: 'facts', id: r.id }),
    policy,
  );
  const suppressed = suppressionSummary(withheld);
  if (admitted.length === 0) return { rows: [], suppressed, alreadyQuoted: false, degradedBackfill };

  // Domain-partitioned collapse: private never pools with world; member-owned pages never pool with shared or other members.
  const admittedById = new Map<number, AdmittedFact>(admitted.map((m) => [m.item.id, m]));
  const domains = new Map<string, FactRow[]>();
  for (const m of admitted) {
    const domainKey = `${m.item.visibility}\u0000${ownedPageWithdrawalSubject(m.sourceMarkdownSlug) ?? ''}`;
    const list = domains.get(domainKey);
    if (list) list.push(m.item);
    else domains.set(domainKey, [m.item]);
  }

  const collapsedClusters: Array<{ rep: CollapsedHotFact<FactRow>; members: AdmittedFact[] }> = [];
  for (const partRows of domains.values()) {
    const memberToRep = new Map<number, number>();
    const collapsed = await collapseHotFacts(ctx.engine, sourceId, partRows, memberToRep);
    const byRep = new Map<number, AdmittedFact[]>();
    for (const [memberId, repId] of memberToRep) {
      const m = admittedById.get(memberId);
      if (!m) continue;
      const list = byRep.get(repId);
      if (list) list.push(m);
      else byRep.set(repId, [m]);
    }
    for (const rep of collapsed) {
      const members = byRep.get(rep.id) ?? [admittedById.get(rep.id)!];
      collapsedClusters.push({ rep, members });
    }
  }
  if (collapsedClusters.length === 0) return { rows: [], suppressed, alreadyQuoted: false, degradedBackfill };

  // Check third-party chat/transcript page provenance across all surviving cluster members.
  const idsForQuoteCheck: number[] = [];
  for (const c of collapsedClusters) {
    for (const m of c.members) {
      if (!isQuotedFactSource(m.item.source)) idsForQuoteCheck.push(m.item.id);
    }
  }
  const quotedPageIds =
    idsForQuoteCheck.length > 0 && typeof ctx.engine.executeRaw === 'function'
      ? await factsFromQuotedPages(ctx.engine, idsForQuoteCheck)
      : new Set<number>();

  type CandidateFact = CollapsedHotFact<FactRow> & {
    collapsed_ids: number[];
    _unconfirmed: boolean;
    _quotedProvenance: boolean;
    quoted?: 'fact' | 'transcript';
  };

  let candidates: HotMemoryCandidate<CandidateFact>[] = collapsedClusters.map(({ rep, members }) => {
    // Never let a newer untrusted, flagged, or lower-tier duplicate displace an owner-backed representative
    // or escape provenance checks: when owner-tier members exist, pick the representative from that owner scope,
    // rebuild entity_slugs representative-first from scopeMembers, and always include repMember.item.id in
    // collapsedIds and quoted-origin checks.
    const cleanMembers = members.filter((m) => !m.unconfirmed && m.tier !== 'external_untrusted');
    const ownerMembers = cleanMembers.filter((m) => admitsTrust(m.tier, OWNER_TIER_FLOOR));
    const ownerBacked = ownerMembers.length > 0;
    const scopeMembers = ownerBacked ? ownerMembers : members;
    const rawRep = admittedById.get(rep.id)!;
    // A user's own preference is shown in its own words: the fingerprint folds symbols, so a copy can read otherwise.
    const ownMember = pickOwnPreference(scopeMembers, ownRank);
    const ownSource = ownMember ?? pickOwnPreference(members, ownRank);
    const own = ownSource && ownRank.get(ownSource.item.id);
    const repMember = ownMember ?? (ownerBacked
      ? (ownerMembers.some((m) => m.item.id === rawRep.item.id) ? rawRep : pickNewestAdmitted(ownerMembers))
      : (cleanMembers.length > 0 && (rawRep.unconfirmed || rawRep.tier === 'external_untrusted')
          ? pickNewestAdmitted(cleanMembers)
          : rawRep));

    const collapsedIds = [...new Set([repMember.item.id, ...scopeMembers.map((m) => m.item.id)])].sort((a, b) => a - b);
    const scopeSlugs: string[] = [];
    const seenSlugs = new Set<string>();
    for (const slug of [repMember.item.entity_slug, ...scopeMembers.map((m) => m.item.entity_slug)]) {
      if (slug && !seenSlugs.has(slug)) {
        seenSlugs.add(slug);
        scopeSlugs.push(slug);
      }
    }
    const slugs = scopeSlugs.length > 1 ? scopeSlugs : undefined;

    const isQuotedMember = (m: AdmittedFact) =>
      isQuotedFactSource(m.item.source) || quotedPageIds.has(m.item.id);
    const quotedProvenance = isQuotedMember(repMember) || scopeMembers.some(isQuotedMember);

    const repRow: CandidateFact = {
      ...repMember.item,
      ...(slugs ? { entity_slugs: slugs } : {}),
      collapsed_ids: collapsedIds,
      _unconfirmed: repMember.unconfirmed,
      _quotedProvenance: quotedProvenance,
    };

    // Derive session priority only from head-eligible observations when the representative
    // is head-eligible, so an untrusted/unconfirmed/quoted duplicate in the current session
    // cannot promote an older clean fact into the protected session head.
    const repHeadEligible = canEnterRecencyHead({
      trustTier: repMember.tier,
      unconfirmed: repMember.unconfirmed,
      quotedProvenance,
    });
    const sessionPool = repHeadEligible
      ? scopeMembers.filter((m) =>
          canEnterRecencyHead({
            trustTier: m.tier,
            unconfirmed: m.unconfirmed,
            quotedProvenance: isQuotedMember(m),
          }),
        )
      : scopeMembers;
    const inSession =
      sessionId !== null &&
      (repMember.item.source_session === sessionId || sessionPool.some((m) => m.item.source_session === sessionId));
    const repAnchor = effectiveRecencyAnchor({ ...repMember.item, fenced: repMember.fenced });

    const corroborators = members.filter((m) =>
      canCorroborateCluster(
        { trustTier: m.tier, unconfirmed: m.unconfirmed, quotedProvenance: isQuotedMember(m) },
        repMember.tier,
      ),
    );
    let firstObservedAt = repAnchor;
    let recencyAnchor = repAnchor;
    const reinforcementDays: string[] = [];
    if (corroborators.length > 0) {
      const anchors = corroborators.map((m) => effectiveRecencyAnchor({ ...m.item, fenced: m.fenced }));
      firstObservedAt = anchors.reduce((min, d) => (d.getTime() < min.getTime() ? d : min), anchors[0]!);
      recencyAnchor = anchors.reduce((max, d) => (d.getTime() > max.getTime() ? d : max), anchors[0]!);
      for (const a of anchors) {
        const day = utcDayOf(a);
        if (day) reinforcementDays.push(day);
      }
    }

    return {
      fact: repRow,
      ...(own !== undefined ? { ownPreference: own, ...(OWN_PREFERENCE_READS[own] === 'unmarked_before_marks' ? { unmarkedPreference: true } : {}) } : {}),
      ...(members.every((m) => ownOnly.has(m.item.id)) ? { ownPreferenceOnly: true } : {}),
      trustTier: repMember.tier,
      fenced: repMember.fenced,
      inSession,
      unconfirmed: repMember.unconfirmed,
      quotedProvenance,
      firstObservedAt,
      recencyAnchor,
      reinforcementDays,
    };
  });

  let alreadyQuoted = false;
  if (excludeFact) {
    const quotedFacts = await quoteRankedRows(ctx.engine, candidates.map((c) => c.fact), untrusted);
    alreadyQuoted = true;
    candidates = candidates
      .map((c, idx) => ({ ...c, fact: quotedFacts[idx]! }))
      .filter((c) => {
        const r = c.fact;
        const preview: HotMemoryFactPreview = {
          id: r.id,
          fact: r.fact,
          kind: r.kind,
          notability: r.notability,
          entity_slug: r.entity_slug,
          ...(r.entity_slugs ? { entity_slugs: r.entity_slugs } : {}),
          valid_from: r.valid_from?.toISOString() ?? null,
          created_at: r.created_at.toISOString(),
          context: r.context ?? null,
          confidence: Number(effectiveConfidence(r, now).toFixed(3)),
          ...(r.attributed_to ? { attributed_to: r.attributed_to } : {}),
          ...trustFields(r.trust_tier, r.write_origin),
          ...(r._unconfirmed ? { unconfirmed: true as const } : {}),
          ...(r.quoted ? { quoted: r.quoted } : {}),
        };
        return !excludeFact(preview);
      });
    if (candidates.length === 0) return { rows: [], suppressed, alreadyQuoted: true, degradedBackfill };
  }

  const ownById = new Map(candidates.map((c) => [c.fact.id, c]));
  const selected = selectHotMemoryFacts(candidates, { topK, asOf: now, tailScoring, ownPreferencePlaces: keepOwnPreferences ? OWN_PREFERENCE_PLACES : 0 });
  const rows: RankedHotRow[] = selected.map((s) => ({
    ...s.fact,
    _lane: s.lane,
    _reinforcedDays: s.reinforcedDays,
    _ownPreference: ownById.get(s.fact.id)?.ownPreference !== undefined,
    _unmarkedPreference: ownById.get(s.fact.id)?.unmarkedPreference === true,
  }));
  return { rows, suppressed, alreadyQuoted, degradedBackfill };
}

export async function getBrainHotMemoryMeta(
  name: string,
  ctx: OperationContext,
  opts: GetBrainHotMemoryOpts = {},
): Promise<Record<string, unknown> | undefined> {
  // Don't inject on tool calls that themselves manipulate hot memory —
  // the agent doesn't need the brain's hot memory wrapped around its own
  // recall response.
  // GST-359 C2: nor on QM's memory pair, whose own answer is the member's memory.
  if (name === 'recall' || name === 'extract_facts' || name === 'forget_fact' || name === 'memory_recall' || name === 'memory_write') return undefined;

  const sourceId = ctx.sourceId ?? 'default';
  // CX2-11: session identity is the TYPED OperationContext.sessionId field,
  // set from MCP `_meta.session_id` at the dispatch boundary. The old ad-hoc
  // `source_session` read is kept as a fallback for legacy embedders, but no
  // shipped transport ever set it — without the typed field every caller
  // collapsed onto the null-session cache key.
  const sessionId = ctx.sessionId
    ?? (ctx as { source_session?: string }).source_session
    ?? null;
  const allowListHash = hashAllowList(readHolders(ctx));
  // v0.45.7 (ambient-recall adversarial review, P1): the visibility TIER is part
  // of the key. Without it, a trusted-local call (remote:false → all rows,
  // private included) warms the cache and a later remote/world-only call with
  // the same source+session+allowList is SERVED the private payload — a
  // cross-tier leak through the cache, not through the query.
  // The operator opt-out (search.remote_private_pages) changes what a world
  // read returns, so it is part of the tier too.
  const forceExcludePrivate = opts.forceExcludePrivate === true;
  const excludePrivate = forceExcludePrivate ? true : await resolveExcludePrivatePages(ctx.engine, ctx.remote);
  // GBRA-218: on a brain with member restrictions a relaxed read still applies the readers part, so it has its own tier.
  // GST-2089: the brain owner reads private facts too, so its remote tier is marked apart from every world-only tier.
  const worldOnly = forceExcludePrivate ? true : worldOnlyFacts(ctx.remote);
  const pageTier = forceExcludePrivate ? 'world-strict' : !excludePrivate ? 'world+private-pages' : callerRelaxesPrivacy() ? 'world+private-pages-readers' : 'world';
  // GBRA-575: a world-only read under a private-facts grant admits private facts in the granted sources, so it has its own tier.
  const granted = forceExcludePrivate ? '' : worldOnly ? [...privateFactSources()].sort().join(',') : '';
  const remotePolicy = appliesRemoteReadPolicy(ctx.remote);
  const applyPolicy = forceExcludePrivate || remotePolicy || excludePrivate;
  const tier = !applyPolicy ? 'all' : !worldOnly ? `private-facts+${pageTier}` : granted ? `${pageTier}+xpf=${granted}` : pageTier;
  // encodeCacheField (F5): source_id / session_id are caller-controlled and
  // may contain the '::' delimiter; percent-encode ':' so bumpHotMemoryCache's
  // split('::') can never mis-slice a component.
  // The ENGINE is part of the key: one process can serve multiple brains
  // (hosted multi-tenant, test shards, mounted brains), and two engines with
  // the same source id / tier / session must never share hot-memory payloads
  // — a cached entry from brain A served to brain B's caller is a cross-brain
  // fact leak through the cache, not through any query.
  const ttl = Math.max(1000, opts.ttlMs ?? DEFAULT_TTL_MS);
  // GST-687: an untrusted (remote MCP) reader gets facts below the owner's tier quoted; it is part of the key.
  const untrusted = opts.untrusted ?? remotePolicy;
  const topK = Math.max(1, Math.min(opts.topK ?? DEFAULT_TOP_K, 25));
  const allowWidenedFallback = opts.allowWidenedFallback === true;
  const tailScoring: HotMemoryTailScoring = opts.tailScoring ?? 'actr';
  const keepOwnPreferences = opts.keepOwnPreferences === true;

  // The watermark, trust generation, runtime ranking switch, and (on active surfaces
  // where the caller omitted sessionOnly) context.hot_memory.session_only are read
  // before the rows in one concurrent wave, keeping serial depth flat while ensuring
  // public context_pack and turn_context callers always honor session_only.
  const generation = _generations.get(ctx.engine) ?? 0;
  const withdrawalsRead = withdrawalWatermark(ctx.engine, sourceId);
  const trustGenerationRead = readTrustGeneration(ctx.engine);
  // Active surfaces (`turn_context`, `context_pack`; `allowWidenedFallback === true`) default
  // unset `context.hot_memory.ranking` to 'recency_head', whereas passive MCP `_meta`
  // (`allowWidenedFallback === false`) defaults unset keys to 'recent' (preserving legacy 24h
  // wire payloads and capture-dedup collapse) while still honoring explicit 'recency_head' /
  // 'reinforced' configs (with widening still restricted to `allowWidenedFallback === true`).
  const rankingRead =
    opts.ranking !== undefined
      ? Promise.resolve(opts.ranking)
      : readHotMemoryRanking(ctx.engine, allowWidenedFallback ? DEFAULT_HOT_MEMORY_RANKING : 'recent');
  // On active surfaces where the caller omitted sessionOnly, read the DB key
  // strictly (without swallowing errors to false): a successfully read missing
  // key keeps the default false, whereas a failed config read fails closed and
  // suppresses the hot-facts arm before caching or querying cross-session history.
  const sessionOnlyRead =
    opts.sessionOnly !== undefined
      ? Promise.resolve(opts.sessionOnly === true)
      : allowWidenedFallback && typeof ctx.engine.getConfig === 'function'
        ? ctx.engine.getConfig(HOT_MEMORY_SESSION_ONLY_KEY).then((v) => isConfigTruthy(v))
        : Promise.resolve(false);
  const strictReads = Promise.all([trustGenerationRead, sessionOnlyRead]);
  trustGenerationRead.catch(() => {});
  strictReads.catch(() => {});
  const [withdrawals, ranking] = await Promise.all([withdrawalsRead, rankingRead]);
  let trustGeneration: string;
  let sessionOnly: boolean;
  let policy: Awaited<ReturnType<typeof proactiveEligibility>>;
  try {
    [trustGeneration, sessionOnly] = await strictReads;
    policy = await proactiveEligibility(ctx, 'hot_memory');
  } catch {
    return undefined;
  }
  const useCache = opts.now === undefined && !(ranking !== 'recent' && opts.excludeFact !== undefined);
  // Collision-free structured cache key (Astra High #10): covers engine, source,
  // visibility tier, session (distinguishing null from '_'), allow-list, eligibility,
  // session-only, quoting, topK, ranking mode, widened-fallback opt-in, tail scoring,
  // and attested caller identity.
  const engineKey = engineCacheField(ctx.engine);
  const identityKey = !applyPolicy ? '' : callerIdentityKey();
  const ownerOnlyFormKey = !applyPolicy ? 'all' : currentOwnerOnlyForm();
  const cacheKey = JSON.stringify([
    engineKey,
    sourceId,
    tier,
    sessionId,
    allowListHash,
    eligibilityCacheField(policy),
    sessionOnly,
    untrusted,
    topK,
    ranking,
    allowWidenedFallback,
    keepOwnPreferences,
    tailScoring,
    identityKey,
    ownerOnlyFormKey,
  ]);

  // Cache hit?
  if (useCache) {
    const cached = _cache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > Date.now() && cached.withdrawals === withdrawals && cached.trustGeneration === trustGeneration) return cached.payload;
      // Expired or withdrawn since: evict BEFORE the rebuild. If the rebuild
      // below throws (the caller's try/catch absorbs it), the dead entry must
      // not linger — with remote-influencable keys, lingering corpses defeat
      // the size bound.
      _cache.delete(cacheKey);
    }
  }
  const store = (entry: { expiresAt: number; payload: Record<string, unknown> | undefined }) => {
    if (useCache && (_generations.get(ctx.engine) ?? 0) === generation) {
      cacheSet(cacheKey, { ...entry, withdrawals, trustGeneration, engineKey, sourceId, sessionId });
    }
  };

  // Build a fresh payload. Visibility tier: remote → world-only;
  // local and the brain owner → all rows.
  const visibility = worldOnly ? ['world'] as ('world' | 'private')[] : undefined;

  // Floor, quarantined pages and needs_rederive apply in SQL; activation
  // control runs per-candidate (ranked mode) or after collapse (legacy mode).
  const eligibility = { ...policy, suppressFlagged: false };
  const now = opts.now ?? new Date();

  const strictWorldTag =
    forceExcludePrivate ||
    (excludePrivate &&
      !callerIsOwner() &&
      !callerRelaxesPrivacy() &&
      privateReadableSources().length === 0 &&
      currentCallerAccess().hidePrivate);

  if (ranking !== 'recent') {
    const runRanked = () => selectRankedHotFacts(ctx, {
      sourceId, sessionId, sessionOnly, allowWidenedFallback, untrusted, topK,
      visibility, excludePrivate, worldOnly, policy, eligibility, keepOwnPreferences, excludeFact: opts.excludeFact, tailScoring, now,
    });
    const { rows: rankedRows, suppressed, alreadyQuoted, degradedBackfill } = forceExcludePrivate
      ? await withStrictWorldAccess(runRanked)
      : await runRanked();
    if (rankedRows.length === 0 && !suppressed) {
      if (!degradedBackfill) store({ expiresAt: Date.now() + ttl, payload: undefined });
      return undefined;
    }
    const quotedRows = alreadyQuoted ? rankedRows : await quoteRankedRows(ctx.engine, rankedRows, untrusted);
    const payload = {
      brain_hot_memory: {
        source_id: sourceId,
        session_id: sessionId,
        ...(suppressed ? { suppressed } : {}),
        facts: await (async () => {
          const { tagRecordVisibility } = await import('../memory-moment/contract.ts');
          return quotedRows.map((r) => {
            const obj = {
              id: r.id,
              fact: r.fact,
              kind: r.kind,
              notability: r.notability,
              entity_slug: r.entity_slug,
              ...(r.entity_slugs ? { entity_slugs: r.entity_slugs } : {}),
              valid_from: r.valid_from?.toISOString() ?? null,
              created_at: r.created_at.toISOString(),
              context: r.context ?? null,
              confidence: Number(effectiveConfidence(r, now).toFixed(3)),
              ...(r.attributed_to ? { attributed_to: r.attributed_to } : {}),
              ...trustFields(r.trust_tier, r.write_origin),
              ...(r._unconfirmed ? { unconfirmed: true as const } : {}),
              ...(r.quoted ? { quoted: r.quoted } : {}),
              lane: r._lane,
              ...(r._unmarkedPreference ? { unmarked_preference: true as const } : r._ownPreference ? { own_preference: true as const } : {}),
              ...(r._reinforcedDays > 0 ? { reinforced_days: r._reinforcedDays } : {}),
            };
            if (r.visibility === 'private') return tagRecordVisibility(obj, 'private');
            return strictWorldTag ? tagRecordVisibility(obj, 'world') : obj;
          });
        })(),
      },
    };
    let expiresAt = Date.now() + ttl;
    for (const r of rankedRows) {
      const vu = r.valid_until?.getTime();
      if (vu !== undefined && Number.isFinite(vu) && vu < expiresAt) expiresAt = vu;
    }
    if (!degradedBackfill) store({ expiresAt, payload });
    return payload;
  }

  // Legacy 'recent' mode (explicit opt-out via context.hot_memory.ranking = 'recent'): 24h-only fallback, no lane/reinforced_days.
  // #5888 V2: over-fetch so collapsing duplicates still fills topK.
  const runLegacyFetch = async (): Promise<FactRow[]> => {
    let out: FactRow[] = [];
    if (sessionId) {
      out = await ctx.engine.listFactsBySession(sourceId, sessionId, {
        activeOnly: true, limit: topK * 3, visibility, excludePrivate, fingerprint: true, eligibility,
      });
    }
    if (out.length === 0 && !sessionOnly) {
      out = await ctx.engine.listFactsSince(sourceId, new Date(now.getTime() - 24 * 60 * 60 * 1000), {
        activeOnly: true, limit: topK * 3, visibility, excludePrivate, fingerprint: true, eligibility,
      });
    }
    return applySlotEnds(ctx.engine, { sourceId, worldOnly, excludePrivate, minTrust: policy.floor, suppressFlagged: policy.suppressFlagged }, out, { activeOnly: true });
  };
  const fetched = forceExcludePrivate ? await withStrictWorldAccess(runLegacyFetch) : await runLegacyFetch();
  if (fetched.length === 0) {
    store({ expiresAt: Date.now() + ttl, payload: undefined });
    return undefined;
  }

  // One representative per (fingerprint, entity) group, then sort by
  // effective confidence (decayed) before truncating.
  const collapsed = await collapseHotFacts(ctx.engine, sourceId, fetched);
  collapsed.sort((a, b) => effectiveConfidence(b, now) - effectiveConfidence(a, now));
  const { kept, withheld } = await partitionForActivation(ctx.engine, collapsed, r => ({ table: 'facts', id: r.id }), policy);
  const rows = kept.slice(0, topK).map(k => k.item);
  // Under trust.agent_activation=allow (the default) a flagged fact stays in the block, labeled unconfirmed.
  const unconfirmed = new Set(kept.filter(k => k.unconfirmed).map(k => k.item.id));
  const suppressed = suppressionSummary(withheld);
  if (rows.length === 0 && !suppressed) {
    store({ expiresAt: Date.now() + ttl, payload: undefined });
    return undefined;
  }

  const payload = {
    brain_hot_memory: {
      source_id: sourceId,
      session_id: sessionId,
      ...(suppressed ? { suppressed } : {}),
      // #8042: a fact saved from a chat page rides the ambient channel quoted; GST-687: for an untrusted reader, so does a fact below the owner's tier.
      facts: await (async () => {
        const { tagRecordVisibility } = await import('../memory-moment/contract.ts');
        return (await quoteFacts(ctx.engine, rows, untrusted)).map(r => {
          const obj = {
            id: r.id,
            fact: r.fact,
            kind: r.kind,
            notability: r.notability,
            entity_slug: r.entity_slug,
            ...(r.entity_slugs ? { entity_slugs: r.entity_slugs } : {}),
            valid_from: r.valid_from?.toISOString() ?? null,
            created_at: r.created_at.toISOString(),
            context: r.context ?? null,
            confidence: Number(effectiveConfidence(r, now).toFixed(3)),
            ...(r.attributed_to ? { attributed_to: r.attributed_to } : {}),
            ...trustFields(r.trust_tier, r.write_origin),
            ...(unconfirmed.has(r.id) ? { unconfirmed: true as const } : {}),
            ...(r.quoted ? { quoted: r.quoted } : {}),
          };
          if (r.visibility === 'private') return tagRecordVisibility(obj, 'private');
          return strictWorldTag ? tagRecordVisibility(obj, 'world') : obj;
        });
      })(),
    },
  };
  // Read-time TTL honesty (adversarial review, this wave): a row whose
  // valid_until lands INSIDE the cache window would otherwise keep riding
  // the ambient channel for up to `ttl` past its expiry even though the
  // underlying reads now filter it — clamp this entry's cache deadline to
  // the earliest retained valid_until so the next call re-reads on time.
  let expiresAt = Date.now() + ttl;
  for (const r of rows) {
    const vu = r.valid_until?.getTime();
    if (vu !== undefined && Number.isFinite(vu) && vu < expiresAt) expiresAt = vu;
  }
  store({ expiresAt, payload });
  return payload;
}

/** Invalidate the cache for a (source_id, session_id) pair after extraction. */
export function bumpHotMemoryCache(sourceId: string, sessionId: string | null): void {
  // Walk the cache and prune any entry matching this exact (sourceId, sessionId)
  // across engines, tiers, allow-lists, and ranking modes. Matching stored entry
  // metadata avoids delimiter collisions and keeps null distinct from '_'.
  for (const [k, v] of _cache) {
    if (v.sourceId === sourceId && v.sessionId === sessionId) _cache.delete(k);
  }
}

// Engine identity for the cache key: a WeakMap-issued serial, so the key
// stays a flat string (the bounded Map + prefix pruning keep working) and a
// disconnected engine can be garbage-collected.
const ENGINE_KEYS = new WeakMap<object, string>();
let engineKeySeq = 0;
function engineCacheField(engine: object): string {
  let k = ENGINE_KEYS.get(engine);
  if (!k) {
    k = `e${++engineKeySeq}`;
    ENGINE_KEYS.set(engine, k);
  }
  return k;
}

/** Test helper: clear the cache. */
export function __resetHotMemoryCacheForTests(): void {
  _cache.clear();
}

/** Test helper: direct cache access (expiry mutation + size/eviction pins). */
export function __hotMemoryCacheForTests(): Map<string, { expiresAt: number; payload: Record<string, unknown> | undefined }> {
  return _cache;
}

/**
 * Stable hash of the (sorted) allow-list. Mirrors the auth contract.
 *
 * The allow-list affects cache IDENTITY only — the payload itself is filtered
 * by fact visibility (see the `visibility` tier above), never by the takes
 * allow-list. Keeping `[]` (explicit deny-all grant) distinct from undefined
 * (no grant) is insurance so a future allowlist-dependent payload is born
 * safe, not a claim that `[]` suppresses hot memory today.
 *
 * Encoding is collision-free: undefined maps to a token no JSON array can
 * produce, and every concrete list serializes via JSON.stringify. A bare
 * `sorted.join('|')` would have collided `['a|b']` with `['a','b']`, and bare
 * sentinels would have collided `['(empty)']` with `[]` — so a holder value
 * that happened to equal a sentinel could not share a cache bucket it
 * shouldn't.
 */
function hashAllowList(list: string[] | undefined): string {
  if (!list) return 'none';
  return JSON.stringify([...list].sort());
}
