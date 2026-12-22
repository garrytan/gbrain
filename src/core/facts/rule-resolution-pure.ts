/**
 * Pure deterministic types, scope/authority/exception codecs, temporal effectiveness,
 * and candidate resolution for RIGHT-MEMORY-285825 PR #3 (zero DB I/O).
 */

import { createHash } from 'node:crypto';
import type { FactAttribution, FactRow, FactVisibility } from '../engine.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { opError } from '../ops/contract.ts';
import { storedTrustTier, type ContentOrigin, type TrustTier, type WriteOrigin } from '../trust/tier.ts';

const RULE_META_PREFIX = 'rule_meta:';
const MAX_SUPERSESSION_HOPS = 16;

export type RuleScopeLevel = 'global' | 'source' | 'project' | 'entity' | 'task' | 'session';
export type RuleAudienceScope = 'owner_direct' | 'project_shared' | 'world';
export const INVALID_AUDIENCE_SCOPE = '__invalid_audience_scope__' as const;

export interface RuleScopeDescriptor {
  level: RuleScopeLevel;
  project_id?: string | null;
  entity_slug?: string | null;
  action_class?: string | null;
  signal_category?: string | null;
  applies_to_signals?: string[];
  /** Fail-closed room/audience boundary for scoped owner corrections. */
  audience_scope?: RuleAudienceScope | typeof INVALID_AUDIENCE_SCOPE | null;
  /** Optional normalized room identifier paired with audience_scope. */
  room_key?: string | null;
}

export interface RuleException {
  id: string;
  action_classes?: string[];
  signal_categories?: string[];
  disposition: string;
  claim?: string;
}

export interface RuleMetaEnvelope {
  v: 1;
  scope: RuleScopeDescriptor;
  disposition: string;
  exceptions?: RuleException[];
  quoted?: boolean;
  rule_ref?: string | null;
  /** Optional predecessor claim text carried forward across CAS supersession. */
  replaces_claim?: string | null;
}

export type RuleAuthorityClass =
  | 'owner_confirmed_correction'
  | 'owner_curated_note'
  | 'owner_relayed_user_said'
  | 'tool_observed_import'
  | 'agent_guess_inferred'
  | 'unknown_origin'
  | 'quoted_or_external_untrusted';

export interface RuleAuthority {
  rank: number;
  authority_class: RuleAuthorityClass;
  origin_type: 'explicit' | 'inferred';
  is_owner_authority: boolean;
  trust_tier: TrustTier;
  attributed_to: FactAttribution | null;
  content_origin: ContentOrigin | null;
  quoted: boolean;
}

export interface ResolvedRuleCandidate {
  id: string;
  fact_id: number | null;
  record_kind: 'fact' | 'rule';
  source_id: string;
  slug: string | null;
  version: string;
  claim: string;
  disposition: string;
  scope: RuleScopeDescriptor;
  exceptions: RuleException[];
  matched_exception: RuleException | null;
  effective_disposition: string;
  authority: RuleAuthority;
  visibility: FactVisibility;
  confidence: number;
  valid_from: string | null;
  valid_until: string | null;
  expired_at: string | null;
  created_at: string;
  superseded_by: number | null;
  provenance: string;
  rule_ref: string | null;
  specificity_score: number;
}

export interface RuleUncertainty {
  reason: 'comparable_authority_unresolved_conflict';
  conflicting_ids: string[];
  summary: string;
}

export interface RuleCoverageFailure {
  code: 'conflict_unresolved' | 'supersede_chain_truncated' | 'store_unavailable' | 'budget_trimmed';
  observable: true;
  affects_completeness: boolean;
  reason?: string;
}

export interface RuleResolutionResult {
  enabled: boolean;
  status: 'disabled' | 'resolved' | 'none' | 'uncertain_conflict' | 'opaque_unknown';
  as_of: string;
  revision_digest: string;
  active: ResolvedRuleCandidate | null;
  active_rules: ResolvedRuleCandidate[];
  fallback_parent: ResolvedRuleCandidate | null;
  superseded: ResolvedRuleCandidate[];
  rejected_lower_authority: ResolvedRuleCandidate[];
  conflicting: ResolvedRuleCandidate[];
  uncertainty: RuleUncertainty | null;
  /** Internal diagnostic flag indicating one or more withdrawn/superseded rows existed (never exposed on normalized silent wire). */
  removed_or_revoked?: boolean;
  coverage: {
    status: 'complete' | 'partial' | 'degraded' | 'opaque_unknown';
    empty_means_never_told: false;
    failures: RuleCoverageFailure[];
  };
}

export interface RuleResolutionQuery {
  source_id?: string;
  source_ids?: readonly string[];
  scope?: Partial<RuleScopeDescriptor>;
  /** ISO 8601 instant or YYYY-MM-DD calendar date. Defaults to current time. */
  as_of?: string | Date | null;
  /** Fail-closed: remote callers see world visibility only unless explicitly false (trusted local). */
  remote?: boolean;
  visibility_ceiling?: 'world' | 'private';
  eligibility?: ReadEligibility;
  /** Set true when caller failed access check -> returns opaque_unknown with zero leak. */
  unauthorized?: boolean;
  /** Include confirmed active standing rule pages alongside facts (default true). */
  include_standing_rules?: boolean;
  /** Reserved optional free-text summary (kept for API compatibility; resolution uses strict normalized scope matching). */
  query_text?: string | null;
  /** Optional environment map supplied by caller for immediate env-override rollback; falls back to process.env via contract-envelope helper. */
  env?: Record<string, string | undefined>;
  /** Optional wall-clock deadline (ms since epoch) so callers can bound scan + withdrawal checks. */
  deadline_at_ms?: number;
  /** Bypass flag read only when caller already verified flag (never bypasses default-off when omitted). */
  flag_override?: boolean;
}

export interface SaveScopedCorrectionInput {
  source_id?: string;
  claim: string;
  provenance: string;
  scope: RuleScopeDescriptor;
  disposition: string;
  exceptions?: RuleException[];
  replaces?: number | null;
  entity_slug?: string | null;
  visibility?: FactVisibility;
  confidence?: number;
  valid_from?: Date | string | null;
  valid_until?: Date | string | null;
  session_id?: string | null;
  attributed_to?: FactAttribution | null;
  trust_tier?: TrustTier;
  /** CEO-9: must be explicitly true (trusted owner confirmation) to write user_confirmed tier. */
  owner_confirmed?: boolean;
  content_origin?: ContentOrigin;
  write_channel?: string;
  quoted?: boolean;
  rule_ref?: string | null;
  replaces_claim?: string | null;
  extra_context?: string | null;
}

export interface SaveScopedCorrectionResult {
  id: number;
  source_id: string;
  status: 'inserted' | 'superseded';
  replaced_id: number | null;
  authority: RuleAuthority;
  valid_from: string;
  valid_until: string | null;
  embedding_present: false;
}

export interface PurgeDerivedRuleStateResult {
  purged_cache_entries: number;
  purged_config_keys: number;
  residual_derived_rows: 0;
  residual_cache_entries: 0;
}

// ---------------------------------------------------------------------------

function normalizeToken(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Normalizes structured action/signal identifiers across equivalent casing and
 * separator variants (hyphen, whitespace, repeated underscore -> single underscore).
 * Preserves explicit '*' wildcards and rejects punctuation-only malformed tokens.
 */
export function normalizeScopeIdentifier(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === '*') return '*';
  const collapsed = trimmed
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return /[a-z0-9]/.test(collapsed) ? collapsed : null;
}

export function normalizeScope(scope: Partial<RuleScopeDescriptor> | null | undefined): RuleScopeDescriptor {
  const rawLevel = scope?.level;
  const validLevels: readonly RuleScopeLevel[] = ['global', 'source', 'project', 'entity', 'task', 'session'];
  const level: RuleScopeLevel = rawLevel && validLevels.includes(rawLevel)
    ? rawLevel
    : scope?.project_id
      ? 'project'
      : scope?.entity_slug
        ? 'entity'
        : 'global';
  const applies = Array.isArray(scope?.applies_to_signals)
    ? [...new Set(scope.applies_to_signals.map((s) => normalizeScopeIdentifier(s)).filter((s): s is string => s !== null))]
    : undefined;
  const normAction = normalizeScopeIdentifier(scope?.action_class);
  const normSignal = normalizeScopeIdentifier(scope?.signal_category);
  const normProject = normalizeToken(scope?.project_id);
  const normEntity = normalizeToken(scope?.entity_slug);
  const hasRawAudience = scope?.audience_scope !== undefined && scope?.audience_scope !== null;
  const rawAudience = typeof scope?.audience_scope === 'string' ? scope.audience_scope.trim().toLowerCase() : '';
  const normAudience: RuleAudienceScope | typeof INVALID_AUDIENCE_SCOPE | null =
    rawAudience === 'owner_direct' || rawAudience === 'project_shared' || rawAudience === 'world'
      ? rawAudience
      : hasRawAudience
        ? INVALID_AUDIENCE_SCOPE
        : null;
  const normRoom = normalizeToken(scope?.room_key);
  return {
    level,
    ...(normProject ? { project_id: normProject } : {}),
    ...(normEntity ? { entity_slug: normEntity } : {}),
    ...(normAction ? { action_class: normAction } : {}),
    ...(normSignal ? { signal_category: normSignal } : {}),
    ...(applies && applies.length > 0 ? { applies_to_signals: applies } : {}),
    ...(normAudience ? { audience_scope: normAudience } : {}),
    ...(normRoom ? { room_key: normRoom } : {}),
  };
}

function normalizeExceptions(exceptions: readonly RuleException[] | undefined): RuleException[] {
  if (!Array.isArray(exceptions)) return [];
  return exceptions
    .filter((e): e is RuleException => Boolean(e && typeof e.id === 'string' && typeof e.disposition === 'string'))
    .map((e) => {
      const normActions = Array.isArray(e.action_classes)
        ? [...new Set(e.action_classes.map((x) => normalizeScopeIdentifier(x)).filter((x): x is string => x !== null))]
        : [];
      const normSignals = Array.isArray(e.signal_categories)
        ? [...new Set(e.signal_categories.map((x) => normalizeScopeIdentifier(x)).filter((x): x is string => x !== null))]
        : [];
      return {
        id: e.id.trim(),
        ...(normActions.length > 0 ? { action_classes: normActions } : {}),
        ...(normSignals.length > 0 ? { signal_categories: normSignals } : {}),
        disposition: e.disposition.trim().toLowerCase(),
        ...(typeof e.claim === 'string' && e.claim.trim() ? { claim: e.claim.trim() } : {}),
      };
    });
}

export function encodeRuleContext(meta: RuleMetaEnvelope, extraContext?: string | null): string {
  const clean: RuleMetaEnvelope = {
    v: 1,
    scope: normalizeScope(meta.scope),
    disposition: meta.disposition.trim().toLowerCase(),
    ...(meta.exceptions && meta.exceptions.length > 0 ? { exceptions: normalizeExceptions(meta.exceptions) } : {}),
    ...(meta.quoted ? { quoted: true } : {}),
    ...(typeof meta.rule_ref === 'string' && meta.rule_ref.trim().length > 0 ? { rule_ref: meta.rule_ref.trim() } : {}),
    ...(typeof meta.replaces_claim === 'string' && meta.replaces_claim.trim()
      ? { replaces_claim: meta.replaces_claim.trim().slice(0, 240) }
      : {}),
  };
  const encoded = `${RULE_META_PREFIX}${JSON.stringify(clean)}`;
  const extra = extraContext?.trim();
  return extra ? `${encoded}\n${extra}` : encoded;
}

export function parseRuleContext(context: string | null | undefined): RuleMetaEnvelope | null {
  if (typeof context !== 'string') return null;
  const trimmedStart = context.trimStart();
  if (!trimmedStart.startsWith(RULE_META_PREFIX)) return null;
  const after = trimmedStart.slice(RULE_META_PREFIX.length);
  const firstLine = after.split('\n')[0]?.trim() ?? '';
  if (!firstLine.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(firstLine) as Partial<RuleMetaEnvelope>;
    if (parsed.v !== 1 || !parsed.scope || typeof parsed.disposition !== 'string') return null;
    return {
      v: 1,
      scope: normalizeScope(parsed.scope),
      disposition: parsed.disposition.trim().toLowerCase(),
      ...(parsed.exceptions ? { exceptions: normalizeExceptions(parsed.exceptions) } : {}),
      ...(parsed.quoted === true ? { quoted: true } : {}),
      ...(typeof parsed.rule_ref === 'string' && parsed.rule_ref.trim().length > 0 ? { rule_ref: parsed.rule_ref.trim() } : {}),
      ...(typeof parsed.replaces_claim === 'string' && parsed.replaces_claim.trim()
        ? { replaces_claim: parsed.replaces_claim.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Speaker authority precedence (reusing TRUST_TIER_RANK, NEVER last-write-wins)
// ---------------------------------------------------------------------------

export function classifyRuleAuthority(input: {
  trust_tier?: TrustTier | string | null;
  write_origin?: WriteOrigin | Record<string, unknown> | null;
  attributed_to?: FactAttribution | string | null;
  source?: string | null;
  quoted?: boolean;
}): RuleAuthority {
  const tier = storedTrustTier(input.trust_tier);
  const origin = input.write_origin && typeof input.write_origin === 'object'
    ? (input.write_origin as Partial<WriteOrigin>)
    : null;
  const contentOrigin: ContentOrigin | null =
    origin?.content_origin === 'user_said' || origin?.content_origin === 'tool_output' || origin?.content_origin === 'inferred'
      ? origin.content_origin
      : null;
  const channel = typeof origin?.channel === 'string' ? origin.channel.trim().toLowerCase() : '';
  const source = typeof input.source === 'string' ? input.source.trim().toLowerCase() : '';
  const attributedTo: FactAttribution | null =
    input.attributed_to === 'user' || input.attributed_to === 'assistant' || input.attributed_to === 'other'
      ? input.attributed_to
      : null;

  const isQuoted =
    input.quoted === true ||
    source.startsWith('quote:') ||
    source.startsWith('transcript:') ||
    channel.includes('transcript') ||
    channel.includes('quote');

  // Strict monotonic lowering (lowest rank -> highest rank) so lower-authority signals
  // can never be elevated by higher-authority channel/source prefixes.
  if (isQuoted || tier === 'external_untrusted' || contentOrigin === 'tool_output' || attributedTo === 'other') {
    return {
      rank: 5,
      authority_class: 'quoted_or_external_untrusted',
      origin_type: 'inferred',
      is_owner_authority: false,
      trust_tier: tier,
      attributed_to: attributedTo,
      content_origin: contentOrigin,
      quoted: isQuoted,
    };
  }

  if (tier === 'unknown') {
    return {
      rank: 10,
      authority_class: 'unknown_origin',
      origin_type: 'inferred',
      is_owner_authority: false,
      trust_tier: tier,
      attributed_to: attributedTo,
      content_origin: contentOrigin,
      quoted: false,
    };
  }

  if (attributedTo === 'assistant' || contentOrigin === 'inferred') {
    return {
      rank: 20,
      authority_class: 'agent_guess_inferred',
      origin_type: 'inferred',
      is_owner_authority: false,
      trust_tier: tier,
      attributed_to: attributedTo,
      content_origin: contentOrigin,
      quoted: false,
    };
  }

  if (tier === 'agent_written') {
    if (contentOrigin === 'user_said') {
      // Honor src/core/trust/tier.ts invariant: OWNER_TIER_FLOOR = operator_curated and tool_observed > agent_written.
      return {
        rank: 25,
        authority_class: 'owner_relayed_user_said',
        origin_type: 'explicit',
        is_owner_authority: false,
        trust_tier: tier,
        attributed_to: attributedTo,
        content_origin: contentOrigin,
        quoted: false,
      };
    }
    return {
      rank: 20,
      authority_class: 'agent_guess_inferred',
      origin_type: 'inferred',
      is_owner_authority: false,
      trust_tier: tier,
      attributed_to: attributedTo,
      content_origin: contentOrigin,
      quoted: false,
    };
  }

  if (tier === 'tool_observed' || channel.startsWith('connector:') || channel.startsWith('import:') || source.startsWith('import:')) {
    return {
      rank: 30,
      authority_class: 'tool_observed_import',
      origin_type: 'inferred',
      is_owner_authority: false,
      trust_tier: tier,
      attributed_to: attributedTo,
      content_origin: contentOrigin,
      quoted: false,
    };
  }

  if (tier === 'operator_curated') {
    return {
      rank: 50,
      authority_class: 'owner_curated_note',
      origin_type: 'explicit',
      is_owner_authority: true,
      trust_tier: tier,
      attributed_to: attributedTo,
      content_origin: contentOrigin,
      quoted: false,
    };
  }

  return {
    rank: 60,
    authority_class: 'owner_confirmed_correction',
    origin_type: 'explicit',
    is_owner_authority: true,
    trust_tier: tier,
    attributed_to: attributedTo,
    content_origin: contentOrigin,
    quoted: false,
  };
}


export function toDateOrNull(v: Date | string | null | undefined, fieldName: string): Date | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) {
    throw opError('invalid_params', `Invalid ${fieldName} timestamp: ${String(v)}`, `Pass a valid ISO 8601 timestamp or Date for ${fieldName}.`);
  }
  return d;
}


export function parseAsOfDate(raw: string | Date | null | undefined): { date: Date; iso: string; isHistorical: boolean } {
  if (raw == null) {
    const now = new Date();
    return { date: now, iso: now.toISOString(), isHistorical: false };
  }
  if (raw instanceof Date) {
    return { date: raw, iso: raw.toISOString(), isHistorical: true };
  }
  const trimmed = raw.trim();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? new Date(`${trimmed}T23:59:59.999Z`)
    : new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw opError('invalid_params', `Invalid as_of timestamp: ${trimmed}`, 'Pass an ISO 8601 instant or YYYY-MM-DD date.');
  }
  return { date, iso: date.toISOString(), isHistorical: true };
}

export function effectiveFromMs(row: { valid_from: Date | null; created_at: Date }): number {
  return (row.valid_from ?? row.created_at).getTime();
}

export function isRowEffectiveAt(
  row: FactRow,
  asOfMs: number,
  isHistorical: boolean,
  allById: ReadonlyMap<number, FactRow>,
): boolean {
  const fromMs = effectiveFromMs(row);
  if (fromMs > asOfMs) return false;

  // Non-superseded expiry (explicit forget / revocation / retirement): FAIL-CLOSED across ALL clocks,
  // including historical as_of queries (revoked material must NEVER resurface via an earlier as_of date).
  if (row.expired_at !== null && row.superseded_by === null) {
    return false;
  }

  // Superseded row: keep in candidate set while its successor is in allById so Step 1
  // records lineage in `superseded[]` when the successor is active at asOfMs, OR resolves
  // this row as active when asOfMs precedes the successor's effective date.
  if (row.superseded_by !== null) {
    const succ = allById.get(row.superseded_by);
    if (succ) {
      const succFromMs = effectiveFromMs(succ);
      if (succFromMs > asOfMs) {
        // Before the replacement took effect: only fail if row expired strictly earlier.
        if (row.valid_until !== null && row.valid_until.getTime() < succFromMs && row.valid_until.getTime() <= asOfMs) {
          return false;
        }
        return true;
      }
      // Replacement is effective at asOfMs: retain for Step 1 supersession lineage tracking.
      return true;
    }
    return false;
  }

  // Explicit validity end window (TTL / launch window expiry).
  if (row.valid_until !== null && row.valid_until.getTime() <= asOfMs) {
    return false;
  }

  return true;
}

function findMatchedException(
  ruleScope: RuleScopeDescriptor,
  exceptions: readonly RuleException[],
  queryScope: Partial<RuleScopeDescriptor> | undefined,
): RuleException | null {
  if (!exceptions.length || !queryScope) return null;
  const qAction = normalizeScopeIdentifier(queryScope.action_class);
  const qSignal = normalizeScopeIdentifier(queryScope.signal_category);
  const parentAction = normalizeScopeIdentifier(ruleScope.action_class);

  for (const exc of exceptions) {
    const hasActionConstraint = Boolean(exc.action_classes && exc.action_classes.length > 0);
    const hasSignalConstraint = Boolean(exc.signal_categories && exc.signal_categories.length > 0);
    if (!hasActionConstraint && !hasSignalConstraint) continue;

    // Strict conjunctive AND: every specified constraint on the exception MUST match.
    // A missing required query signal or action NEVER qualifies as a match.
    if (hasActionConstraint) {
      if (!qAction || !exc.action_classes!.includes(qAction)) continue;
    } else if (parentAction && parentAction !== '*') {
      // Exceptions omitting action_classes remain bound to their parent rule's action_class.
      if (qAction !== parentAction) continue;
    }

    if (hasSignalConstraint) {
      if (!qSignal || !exc.signal_categories!.includes(qSignal)) continue;
    }

    return exc;
  }
  return null;
}

export function matchAndScoreScope(
  ruleScope: RuleScopeDescriptor,
  exceptions: readonly RuleException[],
  queryScope: Partial<RuleScopeDescriptor> | undefined,
): { matches: boolean; specificity: number; matchedException: RuleException | null } {
  // Fail-closed audience_scope boundary: a rule carrying an explicit non-world audience_scope
  // NEVER matches an unscoped (undefined) or mismatched-audience/mismatched-room query.
  if (ruleScope.audience_scope && ruleScope.audience_scope !== 'world') {
    if (
      ruleScope.audience_scope !== 'owner_direct' &&
      ruleScope.audience_scope !== 'project_shared'
    ) {
      return { matches: false, specificity: 0, matchedException: null };
    }
    const qAudience = typeof queryScope?.audience_scope === 'string' ? queryScope.audience_scope.trim().toLowerCase() : null;
    if (!qAudience) {
      return { matches: false, specificity: 0, matchedException: null };
    }
    if (ruleScope.audience_scope === 'owner_direct' && qAudience !== 'owner_direct') {
      return { matches: false, specificity: 0, matchedException: null };
    }
    if (ruleScope.audience_scope === 'project_shared' && qAudience !== 'project_shared' && qAudience !== 'owner_direct') {
      return { matches: false, specificity: 0, matchedException: null };
    }
  }
  if (ruleScope.room_key && ruleScope.room_key !== normalizeToken(queryScope?.room_key)) {
    return { matches: false, specificity: 0, matchedException: null };
  }

  if (!queryScope) {
    return { matches: true, specificity: 1, matchedException: null };
  }

  const qProject = normalizeToken(queryScope.project_id);
  const qEntity = normalizeToken(queryScope.entity_slug);
  const qAction = normalizeScopeIdentifier(queryScope.action_class);
  const qSignal = normalizeScopeIdentifier(queryScope.signal_category);

  // Project/entity boundaries are strict: a project-scoped rule never leaks into another project.
  if (ruleScope.project_id && ruleScope.project_id !== qProject) {
    return { matches: false, specificity: 0, matchedException: null };
  }
  if (ruleScope.entity_slug && ruleScope.entity_slug !== qEntity) {
    return { matches: false, specificity: 0, matchedException: null };
  }

  const matchedException = findMatchedException(ruleScope, exceptions, queryScope);

  // Only explicit wildcard '*' or exact normalized action_class matches when caller narrows to a specific qAction.
  const actionMatches = qAction === null
    ? true
    : (ruleScope.action_class === '*' || ruleScope.action_class === qAction);
  const ruleHasSignalConstraint = Boolean(
    ruleScope.signal_category || (ruleScope.applies_to_signals && ruleScope.applies_to_signals.length > 0),
  );
  // Signal-narrowed rules require an explicit matching signal whenever qAction is specified;
  // only unscoped project/global listing queries (qAction === null && qSignal === null) or broad rules match without a signal.
  const signalMatches = !ruleHasSignalConstraint
    ? true
    : qSignal !== null
      ? (ruleScope.signal_category === qSignal || Boolean(ruleScope.applies_to_signals?.includes(qSignal)))
      : qAction === null;

  if (!matchedException && (!actionMatches || !signalMatches)) {
    return { matches: false, specificity: 0, matchedException: null };
  }

  let specificity = 1;
  if (ruleScope.project_id && ruleScope.project_id === qProject) specificity += 100;
  if (ruleScope.entity_slug && ruleScope.entity_slug === qEntity) specificity += 60;
  if (matchedException) specificity += 50;
  if (ruleScope.action_class && ruleScope.action_class === qAction) specificity += 20;
  if (qSignal && (ruleScope.signal_category === qSignal || ruleScope.applies_to_signals?.includes(qSignal))) {
    specificity += 15;
  }

  return { matches: true, specificity, matchedException };
}

export function makeOpaqueUnknownResult(asOfIso: string): RuleResolutionResult {
  return {
    enabled: true,
    status: 'opaque_unknown',
    as_of: asOfIso,
    revision_digest: 'opaque',
    active: null,
    active_rules: [],
    fallback_parent: null,
    superseded: [],
    rejected_lower_authority: [],
    conflicting: [],
    uncertainty: null,
    coverage: {
      status: 'opaque_unknown',
      empty_means_never_told: false,
      failures: [],
    },
  };
}

export function makeDisabledResult(asOfIso: string): RuleResolutionResult {
  return {
    enabled: false,
    status: 'disabled',
    as_of: asOfIso,
    revision_digest: 'disabled',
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

/**
 * Pure deterministic rule resolution over normalized candidates (zero DB I/O;
 * shared between live SQL reads and pure unit verification).
 */
export function resolveRuleCandidatesPure(
  candidates: readonly ResolvedRuleCandidate[],
  queryScope: Partial<RuleScopeDescriptor> | undefined,
  asOfIso: string,
  chainTruncated = false,
  _queryText?: string | null,
): RuleResolutionResult {
  const failures: RuleCoverageFailure[] = [];
  if (chainTruncated) {
    failures.push({
      code: 'supersede_chain_truncated',
      observable: true,
      affects_completeness: true,
      reason: `Supersession chain exceeded ${MAX_SUPERSESSION_HOPS} hops.`,
    });
  }

  const byFactId = new Map<number, ResolvedRuleCandidate>();
  for (const c of candidates) {
    if (c.fact_id !== null) byFactId.set(c.fact_id, c);
  }

  // 1. Identify explicitly superseded rules (bounded cycle-safe walk; lower authority NEVER supersedes higher authority).
  const supersededIds = new Set<string>();
  for (const c of candidates) {
    if (c.superseded_by === null) continue;
    let hops = 0;
    let nextId: number | null = c.superseded_by;
    const visited = new Set<number>(c.fact_id !== null ? [c.fact_id] : []);
    while (nextId !== null && hops < MAX_SUPERSESSION_HOPS) {
      if (visited.has(nextId)) break;
      visited.add(nextId);
      const target = byFactId.get(nextId);
      if (!target) break;
      if (target.authority.rank >= c.authority.rank) {
        supersededIds.add(c.id);
        break;
      }
      nextId = target.superseded_by;
      hops += 1;
    }
    if (hops >= MAX_SUPERSESSION_HOPS && !chainTruncated) {
      if (matchAndScoreScope(c.scope, c.exceptions, queryScope).matches) {
        failures.push({
          code: 'supersede_chain_truncated',
          observable: true,
          affects_completeness: true,
          reason: `Supersession chain for ${c.id} exceeded ${MAX_SUPERSESSION_HOPS} hops.`,
        });
      }
    }
  }

  const superseded: ResolvedRuleCandidate[] = [];
  const remaining: ResolvedRuleCandidate[] = [];
  for (const c of candidates) {
    if (supersededIds.has(c.id)) {
      if (matchAndScoreScope(c.scope, c.exceptions, queryScope).matches) {
        superseded.push(c);
      }
    } else {
      remaining.push(c);
    }
  }

  const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const compareRuleStable = (a: ResolvedRuleCandidate, b: ResolvedRuleCandidate): number =>
    cmpStr(a.rule_ref ?? '', b.rule_ref ?? '') ||
    cmpStr(a.provenance, b.provenance) ||
    cmpStr(a.effective_disposition, b.effective_disposition) ||
    cmpStr(a.claim, b.claim) ||
    cmpStr(a.id, b.id);
  superseded.sort(compareRuleStable);

  // 2. Strict normalized scope match & specificity scoring (no permissive stem-overlap fallback).
  const matched: ResolvedRuleCandidate[] = [];
  for (const c of remaining) {
    const scored = matchAndScoreScope(c.scope, c.exceptions, queryScope);
    if (!scored.matches) continue;
    matched.push({
      ...c,
      specificity_score: scored.specificity,
      matched_exception: scored.matchedException,
      effective_disposition: scored.matchedException ? scored.matchedException.disposition : c.disposition,
    });
  }

  // Hash ONLY in-scope matched candidates (never out-of-scope rules from other
  // projects, entities, or rooms) so silent/none results never leak existence of
  // out-of-scope rules via revision_digest or evaluation_fingerprint.
  const digestHash = matched.length === 0
    ? 'none'
    : createHash('sha256')
        .update(JSON.stringify(matched.map((c) => [c.id, c.version, c.superseded_by, c.expired_at]).sort()))
        .digest('hex')
        .slice(0, 16);

  if (matched.length === 0) {
    return {
      enabled: true,
      status: 'none',
      as_of: asOfIso,
      revision_digest: digestHash,
      active: null,
      active_rules: [],
      fallback_parent: null,
      superseded,
      rejected_lower_authority: [],
      conflicting: [],
      uncertainty: null,
      coverage: {
        status: failures.length > 0 ? 'partial' : 'complete',
        empty_means_never_told: false,
        failures,
      },
    };
  }

  // 3. Enforce speaker-authority precedence FIRST across matched rules (NEVER last-write-wins):
  //    A quote, agent guess/inferred, or import NEVER overrules an owner correction.
  const maxAuthority = Math.max(...matched.map((c) => c.authority.rank));
  const topAuthority: ResolvedRuleCandidate[] = [];
  const rejectedLowerAuthority: ResolvedRuleCandidate[] = [];
  for (const c of matched) {
    if (c.authority.rank < maxAuthority) rejectedLowerAuthority.push(c);
    else topAuthority.push(c);
  }

  rejectedLowerAuthority.sort(compareRuleStable);

  // 4. Select highest specificity tier among top-authority candidates; keep broader rule as fallback_parent.
  const maxSpecificity = Math.max(...topAuthority.map((c) => c.specificity_score));
  const winners = topAuthority
    .filter((c) => c.specificity_score === maxSpecificity)
    .sort(compareRuleStable);
  const broader = topAuthority
    .filter((c) => c.specificity_score < maxSpecificity)
    .sort((a, b) => (b.specificity_score - a.specificity_score) || compareRuleStable(a, b));
  const fallbackParent = broader[0] ?? null;

  // 5. Deduplicate identical claims/dispositions; detect unresolved comparable-authority conflicts.
  const distinctSignatures = new Map<string, ResolvedRuleCandidate>();
  for (const w of winners) {
    const sig = `${w.effective_disposition}::${w.claim.trim().toLowerCase()}`;
    if (!distinctSignatures.has(sig)) distinctSignatures.set(sig, w);
  }
  const uniqueWinners = [...distinctSignatures.values()].sort(compareRuleStable);

  if (uniqueWinners.length > 1) {
    const conflictingIds = uniqueWinners.map((w) => w.id);
    const reasonText = `${uniqueWinners.length} unresolved rules of comparable authority (${uniqueWinners[0]!.authority.authority_class}) disagree without an explicit replacement.`;
    failures.push({
      code: 'conflict_unresolved',
      observable: true,
      affects_completeness: true,
      reason: reasonText,
    });
    return {
      enabled: true,
      status: 'uncertain_conflict',
      as_of: asOfIso,
      revision_digest: digestHash,
      active: null,
      active_rules: [],
      fallback_parent: fallbackParent,
      superseded,
      rejected_lower_authority: rejectedLowerAuthority,
      conflicting: uniqueWinners,
      uncertainty: {
        reason: 'comparable_authority_unresolved_conflict',
        conflicting_ids: conflictingIds,
        summary: reasonText,
      },
      coverage: {
        status: 'partial',
        empty_means_never_told: false,
        failures,
      },
    };
  }

  const active = uniqueWinners[0]!;
  return {
    enabled: true,
    status: 'resolved',
    as_of: asOfIso,
    revision_digest: digestHash,
    active,
    active_rules: [active, ...broader],
    fallback_parent: fallbackParent,
    superseded,
    rejected_lower_authority: rejectedLowerAuthority,
    conflicting: [],
    uncertainty: null,
    coverage: {
      status: failures.length > 0 ? 'partial' : 'complete',
      empty_means_never_told: false,
      failures,
    },
  };
}
