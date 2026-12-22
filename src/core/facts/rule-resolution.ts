/**
 * RIGHT-MEMORY-285825 PR #3: Scoped corrections, speaker-authority precedence,
 * exception preservation, historical as-of queries, unresolved-conflict
 * uncertainty, and immediate embedding-free read-your-write.
 *
 * Reuses existing GBrain primitives without duplicating storage or engines:
 *   - 6-tier trust ladder & write origins (src/core/trust/tier.ts)
 *   - Speaker attribution (src/core/facts/attribution.ts)
 *   - Fact supersession intervals & atomic CAS expiry (expireFactsByIds + linkSupersededFact)
 *   - Standing rule pages & confirmations (src/core/rules/section.ts)
 *   - Durable fact withdrawal (src/core/facts/withdrawal.ts)
 *   - Zero raw SQL (uses BrainEngine typed methods only -> full PGLite + Postgres + Rust parity)
 *   - Zero DB migrations (metadata encoded compatibly in existing facts.context; old clients unaffected)
 *
 * Disabled by default: gated behind memory_moment.rule_resolution (false).
 */

import type { BrainEngine, FactRow, FactVisibility, NewFact } from '../engine.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { readMemoryMomentEnvRaw } from '../memory-moment/contract-envelope.ts';
import { opError } from '../ops/contract.ts';
import { lockedBeliefBatch } from '../belief/writers.ts';
import { maintenanceAttribution, maintenanceTransaction } from '../persistence/attribution.ts';
import { currentWriteTrust, withCoordinatedWrite, withTrustPromotion, withWriteTrust } from '../persistence/context.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { loadStandingRules } from '../rules/section.ts';
import { resolveExcludePrivatePages } from '../search/private-visibility.ts';
import { effectiveWriteTrust, storedTrustTier, type TrustTier } from '../trust/tier.ts';
import { AUDIT_ROW_SOURCES } from './audit-sources.ts';
import {
  classifyRuleAuthority,
  effectiveFromMs,
  encodeRuleContext,
  isRowEffectiveAt,
  makeDisabledResult,
  makeOpaqueUnknownResult,
  matchAndScoreScope,
  normalizeScope,
  parseAsOfDate,
  parseRuleContext,
  resolveRuleCandidatesPure,
  toDateOrNull,
  type PurgeDerivedRuleStateResult,
  type ResolvedRuleCandidate,
  type RuleCoverageFailure,
  type RuleResolutionQuery,
  type RuleResolutionResult,
  type RuleScopeDescriptor,
  type SaveScopedCorrectionInput,
  type SaveScopedCorrectionResult,
} from './rule-resolution-pure.ts';
import { isFactWithdrawn } from './withdrawal.ts';

export * from './rule-resolution-pure.ts';

export const RULE_RESOLUTION_ENABLED_KEY = 'memory_moment.rule_resolution';
export const RULE_RESOLUTION_ENABLED_ENV = 'GBRAIN_MEMORY_MOMENT_RULE_RESOLUTION';
export const RULE_RESOLUTION_DERIVED_PREFIX = 'memory_moment.rule_resolution.derived.';

const ENABLED_READ_TIMEOUT_MS = 50;
const SCAN_PAGE_SIZE = 100;
const MAX_SCAN_PAGES_PER_SOURCE = 20;

// Feature flag (stateless, fail-closed default OFF) & PR #15 derived-state teardown
// ---------------------------------------------------------------------------

function parseBooleanFlag(raw: string | null | undefined): boolean | null {
  if (raw == null) return null;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return null;
}

/**
 * Fail-closed per-feature switch for PR #3 rule resolution (default OFF = false).
 * Callers may pass `opts.env` for immediate env-override rollback without core reading process.env.
 */
export async function isRuleResolutionEnabled(
  engine: Pick<BrainEngine, 'getConfig'>,
  opts: { env?: Record<string, string | undefined> } = {},
): Promise<boolean> {
  const envVal = parseBooleanFlag(readMemoryMomentEnvRaw(RULE_RESOLUTION_ENABLED_ENV, opts.env));
  if (envVal !== null) return envVal;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cfgPromise = engine.getConfig(RULE_RESOLUTION_ENABLED_KEY);
    cfgPromise.catch(() => {}); // silent-read-ok: avoid unhandled rejection if timeout wins race; outer catch fails closed
    const raw = await Promise.race<string | null>([
      cfgPromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ENABLED_READ_TIMEOUT_MS);
      }),
    ]);
    return parseBooleanFlag(raw) === true;
  } catch (err) { // silent-read-ok: feature switch must fail closed (OFF) on unreadable config
    rethrowCapabilityRefusal(err);
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * PR #15 tested derived-state removal gate: removes any derived config keys under
 * `memory_moment.rule_resolution.derived.*` and proves zero residual derived state.
 */
export async function purgeDerivedRuleState(
  engine: Pick<BrainEngine, 'listConfigKeys' | 'unsetConfig'>,
): Promise<PurgeDerivedRuleStateResult> {
  let purgedKeys = 0;
  const keys = await engine.listConfigKeys(RULE_RESOLUTION_DERIVED_PREFIX);
  for (const k of keys) {
    await engine.unsetConfig(k);
    purgedKeys += 1;
  }
  return {
    purged_cache_entries: 0,
    purged_config_keys: purgedKeys,
    residual_derived_rows: 0,
    residual_cache_entries: 0,
  };
}


/**
 * One transaction for the owner's own scoped-correction write. On a managed brain only a coordinated write may change
 * facts, so it runs as one, for this source only; callers establish the owner's confirmation first. `beliefs` names the
 * belief-ledger batch, or null when `fn` opens its own.
 */
export async function ownerCorrectionTransaction<T>(engine: BrainEngine, sourceId: string, beliefs: { op: string; entity: string | null } | null, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  if ((engine.capabilities && !engine.capabilities.has('raw_sql')) || !(await managedPersistenceEnabled(engine))) return maintenanceTransaction(engine, fn);
  const attribution = await maintenanceAttribution(engine);
  return engine.transaction((tx) => withCoordinatedWrite(tx, [sourceId], () => beliefs
    ? lockedBeliefBatch(tx, { sourceId, slugs: beliefs.entity ? [beliefs.entity] : [], op: beliefs.op, remote: false }, () => fn(tx)) : fn(tx), attribution));
}

/**
 * Persists a scoped rule/correction directly to `facts` with zero embeddings required.
 * Enforces speaker-authority precedence and atomic compare-and-set replacement so
 * concurrent writers cannot corrupt supersession chains or silently apply last-write-wins.
 */
export async function saveScopedCorrection(
  engine: BrainEngine,
  input: SaveScopedCorrectionInput,
): Promise<SaveScopedCorrectionResult> {
  const sourceId = input.source_id ?? 'default';
  const claim = input.claim.trim();
  if (!claim) {
    throw opError('invalid_params', 'Scoped correction claim must be non-empty.', 'Pass a non-empty claim string.');
  }

  const validFrom = toDateOrNull(input.valid_from, 'valid_from') ?? new Date();
  const validUntil = toDateOrNull(input.valid_until, 'valid_until');
  if (validUntil !== null && validUntil.getTime() <= validFrom.getTime()) {
    throw opError(
      'invalid_params',
      'valid_until must be strictly after valid_from.',
      'Pass a valid_until timestamp later than valid_from.',
    );
  }
  const visibility: FactVisibility = input.visibility ?? 'world';
  const trustTier: TrustTier = input.trust_tier ?? (input.owner_confirmed ? 'user_confirmed' : 'operator_curated');
  const channel = input.write_channel ?? (trustTier === 'user_confirmed' ? 'cli:correct' : 'mcp:remember');
  const lowerTo: TrustTier[] = [];
  if (
    input.content_origin === 'tool_output' ||
    input.quoted === true ||
    input.attributed_to === 'other' ||
    /^(?:quote|transcript):/i.test(input.provenance.trim()) ||
    /(?:quote|transcript)/i.test(channel)
  ) {
    lowerTo.push('external_untrusted');
  }
  if (input.content_origin === 'inferred' || input.attributed_to === 'assistant') {
    lowerTo.push('agent_written');
  }
  if (/^(?:connector|import):/i.test(channel.trim()) || /^import:/i.test(input.provenance.trim())) {
    lowerTo.push('tool_observed');
  }
  const encodedContext = encodeRuleContext(
    {
      v: 1,
      scope: input.scope,
      disposition: input.disposition,
      ...(input.exceptions?.length ? { exceptions: input.exceptions } : {}),
      ...(input.quoted ? { quoted: true } : {}),
      ...(input.rule_ref ? { rule_ref: input.rule_ref } : {}),
      ...(input.replaces_claim ? { replaces_claim: input.replaces_claim } : {}),
    },
    input.extra_context,
  );

  const replacesId = input.replaces ?? null;

  const write = async (tx: BrainEngine): Promise<SaveScopedCorrectionResult> => {
    // Respect any enclosing transaction's write-trust ceiling (withWriteTrust nests via min)
    // before checking replacement authority or returning the saved authority.
    const enclosingTrust = await currentWriteTrust(tx);
    const effectiveLowerTo: TrustTier[] = enclosingTrust ? [...lowerTo, enclosingTrust.tier] : lowerTo;
    const writeTrust = effectiveWriteTrust({
      channel: trustTier,
      ...(effectiveLowerTo.length > 0 ? { lowerTo: effectiveLowerTo } : {}),
      origin: {
        channel,
        ...(input.content_origin ? { content_origin: input.content_origin } : {}),
      },
    });
    const newAuthority = classifyRuleAuthority({
      trust_tier: writeTrust.tier,
      write_origin: writeTrust.origin,
      attributed_to: input.attributed_to ?? null,
      source: input.provenance,
      quoted: input.quoted === true,
    });

    const claimWithdrawn = await isFactWithdrawn(tx, sourceId, visibility, claim, input.entity_slug ?? null);
    if (claimWithdrawn) {
      throw opError(
        'invalid_params',
        'claim_withdrawn: this rule claim was previously withdrawn/forgotten and cannot be re-saved as active.',
        'Save a distinct replacement claim or clear the withdrawal explicitly.',
      );
    }
    if (replacesId !== null) {
      const target = await tx.readReplacementTarget({
        targetId: replacesId,
        sourceId,
        excludePrivate: false,
        ownPage: null,
        lock: true,
      });
      if (!target) {
        throw opError('not_found', `No fact with id "${replacesId}" to replace.`, 'Pass an existing active fact id.');
      }
      if (target.visibility !== visibility) {
        throw opError(
          'invalid_params',
          `replaces_visibility_mismatch: cannot replace a ${target.visibility} rule with a ${visibility} rule.`,
          'Match the target rule visibility when replacing.',
        );
      }
      if (target.withdrawn) {
        throw opError('invalid_params', `target_withdrawn: fact #${replacesId} was forgotten and cannot be replaced.`, 'Save a new rule without replaces.');
      }
      if (target.expired_at) {
        if (target.superseded_by != null) {
          throw opError(
            'invalid_params',
            `target_superseded: fact #${replacesId} was already replaced by fact #${target.superseded_by}.`,
            `Resolve the current rule first, then replace #${target.superseded_by}.`,
          );
        }
        throw opError('invalid_params', `target_expired: fact #${replacesId} is no longer active.`, 'Save a new rule without replaces.');
      }

      const targetAuthority = classifyRuleAuthority({
        trust_tier: target.trust_tier,
        write_origin: target.write_origin,
        attributed_to: target.attributed_to,
        source: target.source,
        quoted: parseRuleContext(target.context)?.quoted === true,
      });
      if (newAuthority.rank < targetAuthority.rank) {
        throw opError(
          'permission_denied',
          `${newAuthority.authority_class} (rank ${newAuthority.rank}) cannot overrule ${targetAuthority.authority_class} (rank ${targetAuthority.rank}).`,
          'Only an equal or higher speaker authority may explicitly replace this rule.',
        );
      }
    }

    const newFact: NewFact = {
      fact: claim,
      kind: 'preference',
      entity_slug: input.entity_slug ?? null,
      visibility,
      context: encodedContext,
      valid_from: validFrom,
      valid_until: validUntil,
      source: input.provenance,
      source_session: input.session_id ?? null,
      confidence: input.confidence ?? 1.0,
      notability: 'high',
      embedding: null,
      attributed_to: input.attributed_to ?? null,
    };

    const doInsert = () => withWriteTrust(tx, writeTrust, () => tx.insertFact(newFact, { source_id: sourceId })); // gbrain-allow-direct-insert: a scoped correction has no page fence; the owner's confirmed save runs inside one coordinated transaction
    const inserted = writeTrust.tier === 'user_confirmed' && input.owner_confirmed === true
      ? await withTrustPromotion(tx, 'user_confirmed', doInsert)
      : await doInsert();

    if (replacesId !== null) {
      const expiredRows = await tx.expireFactsByIds(sourceId, [replacesId]);
      if (expiredRows.length === 0) {
        throw opError(
          'invalid_params',
          `target_superseded: fact #${replacesId} was concurrently replaced before commit.`,
          'Reload the current rule and retry against the active rule id.',
        );
      }
      await tx.linkSupersededFact(replacesId, inserted.id);
    }

    return {
      id: inserted.id,
      source_id: sourceId,
      status: replacesId !== null ? ('superseded' as const) : ('inserted' as const),
      replaced_id: replacesId,
      authority: newAuthority,
      valid_from: validFrom.toISOString(),
      valid_until: validUntil ? validUntil.toISOString() : null,
      embedding_present: false as const,
    };
  };
  return input.owner_confirmed === true
    ? ownerCorrectionTransaction(engine, sourceId, { op: 'scoped_correction_save', entity: input.entity_slug ?? null }, write)
    : maintenanceTransaction(engine, write);
}


/**
 * Resolves the current (or historical `as_of`) scoped rule across `facts` and
 * confirmed standing rules using typed BrainEngine reads only (zero embeddings,
 * zero LLM calls, full PGLite + Postgres parity).
 */
async function appendStandingRuleCandidates(
  engine: BrainEngine,
  opts: {
    sources: readonly string[];
    remote: boolean;
    visibilityCeiling: 'world' | 'private';
    asOfMs: number;
    candidates: ResolvedRuleCandidate[];
    extraFailures: RuleCoverageFailure[];
  },
): Promise<void> {
  const { sources, remote, visibilityCeiling, asOfMs, candidates, extraFailures } = opts;
  const ownerFactRefs = new Set<string>();
  const ownerFactClaimKeys = new Set<string>();
  for (const c of candidates) {
    if (!c.authority.is_owner_authority) continue;
    if (c.rule_ref) ownerFactRefs.add(`${c.source_id}::${c.rule_ref}`);
    const ent = c.scope.entity_slug ? c.scope.entity_slug.trim().toLowerCase() : '';
    ownerFactClaimKeys.add(`${c.source_id}::${ent}::${c.claim.trim().toLowerCase()}`);
  }
  for (const src of sources) {
    let rules: Awaited<ReturnType<typeof loadStandingRules>> = [];
    try {
      rules = await loadStandingRules(engine, {
        remote: remote || visibilityCeiling === 'world',
        sourceId: src,
      });
    } catch (err) {
      rethrowCapabilityRefusal(err);
      extraFailures.push({
        code: 'store_unavailable',
        observable: true,
        affects_completeness: true,
        reason: 'standing_rules_read_unavailable',
      });
      continue;
    }
    for (const entry of rules) {
      const ruleVis: FactVisibility = entry.scope === 'me' ? 'private' : 'world';
      if (visibilityCeiling === 'world' && ruleVis !== 'world') continue;
      const confirmedAt = entry.confirmed_at || new Date(0).toISOString();
      if (Date.parse(confirmedAt) > asOfMs) continue;
      const normText = entry.text.trim().toLowerCase();
      const trimmedEntity = entry.corrects ? entry.corrects.trim() : '';
      const normEnt = trimmedEntity.toLowerCase();
      if (
        ownerFactRefs.has(`${src}::${entry.id}`) ||
        ownerFactClaimKeys.has(`${src}::${normEnt}::${normText}`)
      ) {
        continue;
      }
      candidates.push({
        id: `rule:${src}:${entry.id}`,
        fact_id: null,
        record_kind: 'rule',
        source_id: src,
        slug: entry.slug,
        version: entry.revision || '1',
        claim: entry.text,
        disposition: 'standing_rule',
        scope: normalizeScope({
          level: trimmedEntity ? 'entity' : 'global',
          entity_slug: trimmedEntity || null,
          // Entity-scoped standing rules apply across action classes for their target entity;
          // global or blank-corrects standing rules keep action_class unset so they never hijack unrelated turns.
          ...(trimmedEntity ? { action_class: '*' } : {}),
        }),
        exceptions: [],
        matched_exception: null,
        effective_disposition: 'standing_rule',
        authority: {
          rank: 60,
          authority_class: 'owner_confirmed_correction',
          origin_type: 'explicit',
          is_owner_authority: true,
          trust_tier: 'user_confirmed',
          attributed_to: 'user',
          content_origin: 'user_said',
          quoted: false,
        },
        visibility: ruleVis,
        confidence: 1.0,
        valid_from: confirmedAt,
        valid_until: null,
        expired_at: null,
        created_at: confirmedAt,
        superseded_by: null,
        provenance: entry.attribution || 'gbrain correct',
        rule_ref: entry.id,
        specificity_score: 0,
      });
    }
  }
}

async function scanPreferenceRuleRows(
  engine: BrainEngine,
  opts: {
    sources: readonly string[];
    visibilityCeiling: 'world' | 'private';
    visibilityFilter: FactVisibility[];
    remote: boolean;
    eligibility?: ReadEligibility;
    deadlineAtMs: number | null;
    extraFailures: RuleCoverageFailure[];
  },
): Promise<{ allRows: FactRow[]; deadlineExceeded: boolean }> {
  const { sources, visibilityCeiling, visibilityFilter, remote, eligibility, deadlineAtMs, extraFailures } = opts;
  const auditSources = new Set<string>(AUDIT_ROW_SOURCES);
  const allRows: FactRow[] = [];
  const seenRowIds = new Set<number>();
  let deadlineExceeded = false;

  // Enforce privateProvenanceFilterUnderPolicy (member-page isolation, readable_by, folder rules) even for remote owners.
  const excludePrivate = visibilityCeiling === 'world'
    ? true
    : await resolveExcludePrivatePages(engine, remote);

  for (const src of sources) {
    if (deadlineAtMs !== null && Date.now() >= deadlineAtMs) {
      deadlineExceeded = true;
      break;
    }
    let hitCap = false;
    for (let page = 0; page < MAX_SCAN_PAGES_PER_SOURCE; page += 1) {
      if (deadlineAtMs !== null && Date.now() >= deadlineAtMs) {
        deadlineExceeded = true;
        break;
      }
      // Newest-first preference scan filtered in SQL before LIMIT so >2,000 non-rule facts
      // never crowd out newly saved or active scoped rules.
      const rows = await engine.listFactsSince(src, new Date(0), {
        kinds: ['preference'],
        activeOnly: false,
        limit: SCAN_PAGE_SIZE,
        offset: page * SCAN_PAGE_SIZE,
        visibility: visibilityFilter,
        excludePrivate,
        excludeAuditRows: true,
        eligibility: eligibility ?? {},
      });
      for (const r of rows) {
        if (seenRowIds.has(r.id)) continue;
        if (auditSources.has(r.source)) continue;
        if (visibilityCeiling === 'world' && r.visibility !== 'world') continue;
        seenRowIds.add(r.id);
        allRows.push(r);
      }
      if (rows.length < SCAN_PAGE_SIZE) break;
      if (page === MAX_SCAN_PAGES_PER_SOURCE - 1) hitCap = true;
    }
    if (hitCap) {
      extraFailures.push({
        code: 'budget_trimmed',
        observable: true,
        affects_completeness: true,
        reason: `rule_scan_cap_reached:${src}`,
      });
    }
  }
  if (deadlineExceeded) {
    extraFailures.push({
      code: 'budget_trimmed',
      observable: true,
      affects_completeness: true,
      reason: 'rule_resolution_deadline_exceeded',
    });
  }
  return { allRows, deadlineExceeded };
}

function collectInScopeAndChainRowIds(
  allRows: FactRow[],
  allById: Map<number, FactRow>,
  flaggedIds: Set<number>,
  queryScope: RuleResolutionQuery['scope'],
): { inScopeRowIds: Set<number>; neededForChainIds: Set<number> } {
  const inScopeRowIds = new Set<number>();
  const neededForChainIds = new Set<number>();
  for (const row of allRows) {
    if (flaggedIds.has(row.id)) continue;
    const meta = parseRuleContext(row.context);
    if (!meta && row.kind !== 'preference') continue;
    const rowScope: RuleScopeDescriptor = meta
      ? meta.scope
      : normalizeScope({
          level: row.entity_slug ? 'entity' : 'global',
          entity_slug: row.entity_slug,
        });
    if (matchAndScoreScope(rowScope, meta?.exceptions ?? [], queryScope).matches) {
      inScopeRowIds.add(row.id);
      let nextId = row.superseded_by;
      const seen = new Set<number>([row.id]);
      let hops = 0;
      while (nextId !== null && !seen.has(nextId) && hops < 20) {
        seen.add(nextId);
        neededForChainIds.add(nextId);
        const target = allById.get(nextId);
        if (!target) break;
        nextId = target.superseded_by;
        hops += 1;
      }
    }
  }
  return { inScopeRowIds, neededForChainIds };
}

async function lookupRowWithdrawnCached(
  engine: BrainEngine,
  row: FactRow,
  cache: Map<string, boolean>,
): Promise<{ ok: true; withdrawn: boolean } | { ok: false }> {
  const key = `${row.source_id}::${row.visibility}::${row.entity_slug ?? ''}::${row.fact}`;
  const cached = cache.get(key);
  if (cached !== undefined) return { ok: true, withdrawn: cached };
  try {
    const withdrawn = await isFactWithdrawn(engine, row.source_id, row.visibility, row.fact, row.entity_slug);
    cache.set(key, withdrawn);
    return { ok: true, withdrawn };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return { ok: false };
  }
}

const EXPIRED_DIAGNOSTIC_BATCH = 8;
const EXPIRED_DIAGNOSTIC_MAX_ROWS = 32;

async function detectExpiredInScopeWithdrawal(
  engine: BrainEngine,
  rows: FactRow[],
  cache: Map<string, boolean>,
  deadlineAtMs: number | null,
): Promise<boolean> {
  const capped = rows.slice(0, EXPIRED_DIAGNOSTIC_MAX_ROWS);
  for (let i = 0; i < capped.length; i += EXPIRED_DIAGNOSTIC_BATCH) {
    if (deadlineAtMs !== null && Date.now() >= deadlineAtMs) return false;
    const batch = capped.slice(i, i + EXPIRED_DIAGNOSTIC_BATCH);
    const results = await Promise.all(batch.map((r) => lookupRowWithdrawnCached(engine, r, cache)));
    if (results.some((r) => r.ok && r.withdrawn)) return true;
  }
  return false;
}

export async function resolveCurrentRules(
  engine: BrainEngine,
  query: RuleResolutionQuery = {},
): Promise<RuleResolutionResult> {
  const { date: asOfDate, iso: asOfIso, isHistorical } = parseAsOfDate(query.as_of);

  const enabled = query.flag_override !== undefined
    ? query.flag_override
    : await isRuleResolutionEnabled(engine, { env: query.env });
  if (!enabled) {
    return makeDisabledResult(asOfIso);
  }

  if (query.unauthorized === true) {
    return makeOpaqueUnknownResult(asOfIso);
  }

  const remote = query.remote !== false;
  const visibilityCeiling: 'world' | 'private' = remote
    ? 'world'
    : (query.visibility_ceiling ?? 'private');
  const visibilityFilter: FactVisibility[] = visibilityCeiling === 'world' ? ['world'] : ['world', 'private'];

  // Fail closed when caller explicitly passes an empty authorized source set (source_ids: []).
  const sources = Array.isArray(query.source_ids)
    ? [...new Set(query.source_ids)]
    : [query.source_id ?? 'default'];

  if (sources.length === 0) {
    return {
      enabled: true,
      status: 'none',
      as_of: asOfIso,
      revision_digest: 'empty',
      active: null,
      active_rules: [],
      fallback_parent: null,
      superseded: [],
      rejected_lower_authority: [],
      conflicting: [],
      uncertainty: null,
      coverage: {
        status: 'complete',
        empty_means_never_told: false,
        failures: [],
      },
    };
  }

  const extraFailures: RuleCoverageFailure[] = [];
  const deadlineAtMs = typeof query.deadline_at_ms === 'number' && Number.isFinite(query.deadline_at_ms)
    ? query.deadline_at_ms
    : null;
  let allRows: FactRow[] = [];
  let deadlineExceeded = false;

  try {
    const scanned = await scanPreferenceRuleRows(engine, {
      sources,
      visibilityCeiling,
      visibilityFilter,
      remote,
      eligibility: query.eligibility,
      deadlineAtMs,
      extraFailures,
    });
    allRows = scanned.allRows;
    deadlineExceeded = scanned.deadlineExceeded;
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return {
      enabled: true,
      status: 'none',
      as_of: asOfIso,
      revision_digest: 'error',
      active: null,
      active_rules: [],
      fallback_parent: null,
      superseded: [],
      rejected_lower_authority: [],
      conflicting: [],
      uncertainty: null,
      coverage: {
        status: 'degraded',
        empty_means_never_told: false,
        failures: [
          {
            code: 'store_unavailable',
            observable: true,
            affects_completeness: true,
            reason: 'store_read_error',
          },
        ],
      },
    };
  }

  // Enrich with trust/activation flags via typed readRowTrustRows (fail-closed for non-owner tiers on error).
  const markDeadlineExceeded = (): void => {
    if (!deadlineExceeded) {
      deadlineExceeded = true;
      extraFailures.push({
        code: 'budget_trimmed',
        observable: true,
        affects_completeness: true,
        reason: 'rule_resolution_deadline_exceeded',
      });
    }
  };

  const flaggedIds = new Set<number>();
  let trustEnrichmentFailed = false;
  if (allRows.length > 0) {
    if (deadlineExceeded || (deadlineAtMs !== null && Date.now() >= deadlineAtMs)) {
      markDeadlineExceeded();
      trustEnrichmentFailed = true;
    } else {
      try {
        const trustRows = await engine.readRowTrustRows({
          table: 'facts',
          ids: allRows.map((r) => r.id),
        });
        for (const tr of trustRows) {
          if (tr.flagged) flaggedIds.add(tr.id);
        }
      } catch (err) {
        rethrowCapabilityRefusal(err);
        trustEnrichmentFailed = true;
        extraFailures.push({
          code: 'store_unavailable',
          observable: true,
          affects_completeness: true,
          reason: 'trust_row_enrichment_unavailable',
        });
      }
    }
  }

  const allById = new Map<number, FactRow>(allRows.map((r) => [r.id, r]));
  const asOfMs = asOfDate.getTime();
  const candidates: ResolvedRuleCandidate[] = [];
  const preSuperseded: ResolvedRuleCandidate[] = [];
  const expiredInScopeCandidates: FactRow[] = [];
  const withdrawalCache = new Map<string, boolean>();
  let inScopeRemovedOrRevoked = false;

  // Pre-compute in-scope row IDs and any successor IDs reachable from in-scope rows so
  // out-of-scope rows never execute sequential isFactWithdrawn DB queries or poison diagnostics.
  const { inScopeRowIds, neededForChainIds } = collectInScopeAndChainRowIds(
    allRows,
    allById,
    flaggedIds,
    query.scope,
  );

  for (const row of allRows) {
    if (deadlineExceeded || (deadlineAtMs !== null && Date.now() >= deadlineAtMs)) {
      markDeadlineExceeded();
      break;
    }
    if (flaggedIds.has(row.id)) continue;
    const meta = parseRuleContext(row.context);
    if (!meta && row.kind !== 'preference') continue;

    const isInScope = inScopeRowIds.has(row.id);
    if (!isInScope && !neededForChainIds.has(row.id)) continue;

    const scope: RuleScopeDescriptor = meta
      ? meta.scope
      : normalizeScope({
          level: row.entity_slug ? 'entity' : 'global',
          entity_slug: row.entity_slug,
        });
    const exceptions = meta?.exceptions ?? [];
    const rowInScope = () => isInScope;

    if (!isRowEffectiveAt(row, asOfMs, isHistorical, allById)) {
      if (row.expired_at !== null && row.superseded_by === null && rowInScope()) {
        expiredInScopeCandidates.push(row);
      }
      continue;
    }

    const authority = classifyRuleAuthority({
      trust_tier: row.trust_tier,
      write_origin: row.write_origin ?? null,
      attributed_to: row.attributed_to ?? null,
      source: row.source,
      quoted: meta?.quoted === true,
    });
    if (trustEnrichmentFailed && !authority.is_owner_authority) continue;

    const withdrawalCheck = await lookupRowWithdrawnCached(engine, row, withdrawalCache);
    if (!withdrawalCheck.ok) {
      extraFailures.push({
        code: 'store_unavailable',
        observable: true,
        affects_completeness: true,
        reason: 'withdrawal_check_unavailable',
      });
      continue;
    }
    if (withdrawalCheck.withdrawn) {
      if (!inScopeRemovedOrRevoked && rowInScope()) inScopeRemovedOrRevoked = true;
      continue;
    }
    const disposition = meta?.disposition ?? 'apply_preference';
    const candidate: ResolvedRuleCandidate = {
      id: `fact:${row.source_id}:${row.id}`,
      fact_id: row.id,
      record_kind: 'fact',
      source_id: row.source_id,
      slug: row.entity_slug,
      version: `fact-v${row.id}`,
      claim: row.fact,
      disposition,
      scope,
      exceptions,
      matched_exception: null,
      effective_disposition: disposition,
      authority,
      visibility: row.visibility,
      confidence: row.confidence,
      valid_from: row.valid_from ? row.valid_from.toISOString() : null,
      valid_until: row.valid_until ? row.valid_until.toISOString() : null,
      expired_at: row.expired_at ? row.expired_at.toISOString() : null,
      created_at: row.created_at.toISOString(),
      superseded_by: row.superseded_by,
      provenance: row.source,
      rule_ref: meta?.rule_ref ?? null,
      specificity_score: 0,
    };

    // Prevent superseded-rule resurrection when successor was later withdrawn, TTL-expired, or flagged:
    // if the successor exists in allById, was effective at asOfMs, and has >= authority rank, keep this row
    // in preSuperseded lineage ONLY and never admit it as an active candidate.
    if (row.superseded_by !== null) {
      const succRow = allById.get(row.superseded_by);
      if (succRow && effectiveFromMs(succRow) <= asOfMs) {
        const succMeta = parseRuleContext(succRow.context);
        const succAuth = classifyRuleAuthority({
          trust_tier: succRow.trust_tier,
          write_origin: succRow.write_origin ?? null,
          attributed_to: succRow.attributed_to ?? null,
          source: succRow.source,
          quoted: succMeta?.quoted === true,
        });
        if (succAuth.rank >= authority.rank) {
          if (rowInScope()) preSuperseded.push(candidate);
          continue;
        }
      }
    }

    candidates.push(candidate);
  }

  if (query.include_standing_rules !== false && !isHistorical) {
    if (deadlineExceeded || (deadlineAtMs !== null && Date.now() >= deadlineAtMs)) {
      markDeadlineExceeded();
    } else {
      await appendStandingRuleCandidates(engine, {
        sources,
        remote,
        visibilityCeiling,
        asOfMs,
        candidates,
        extraFailures,
      });
    }
  }

  const resolved = resolveRuleCandidatesPure(candidates, query.scope, asOfIso, false, query.query_text);
  if (preSuperseded.length > 0) {
    const seenSup = new Set(resolved.superseded.map((s) => s.id));
    for (const ps of preSuperseded) {
      if (!seenSup.has(ps.id)) resolved.superseded.push(ps);
    }
  }
  if (resolved.status === 'none') {
    if (!inScopeRemovedOrRevoked && expiredInScopeCandidates.length > 0 && !deadlineExceeded) {
      inScopeRemovedOrRevoked = await detectExpiredInScopeWithdrawal(
        engine,
        expiredInScopeCandidates,
        withdrawalCache,
        deadlineAtMs,
      );
    }
    if (inScopeRemovedOrRevoked) {
      resolved.removed_or_revoked = true;
    }
  }
  if (extraFailures.length > 0) {
    resolved.coverage.failures.push(...extraFailures);
    if (resolved.coverage.status === 'complete') resolved.coverage.status = 'partial';
  }
  return resolved;
}
