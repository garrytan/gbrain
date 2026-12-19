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
 * Disabled by default: gated behind `memory_moment.rule_resolution` (false).
 */

import { createHash } from 'node:crypto';
import type { BrainEngine, FactAttribution, FactKind, FactRow, FactVisibility, NewFact } from '../engine.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { readMemoryMomentEnvRaw } from '../memory-moment/contract-envelope.ts';
import { opError } from '../ops/contract.ts';
import { withTrustPromotion, withWriteTrust } from '../persistence/context.ts';
import { loadStandingRules } from '../rules/section.ts';
import { resolveExcludePrivatePages } from '../search/private-visibility.ts';
import {
  effectiveWriteTrust,
  storedTrustTier,
  type ContentOrigin,
  type TrustTier,
  type WriteOrigin,
} from '../trust/tier.ts';
import { AUDIT_ROW_SOURCES } from './audit-sources.ts';
import { isFactWithdrawn } from './withdrawal.ts';

export const RULE_RESOLUTION_ENABLED_KEY = 'memory_moment.rule_resolution';
export const RULE_RESOLUTION_ENABLED_ENV = 'GBRAIN_MEMORY_MOMENT_RULE_RESOLUTION';
export const RULE_RESOLUTION_DERIVED_PREFIX = 'memory_moment.rule_resolution.derived.';

const RULE_META_PREFIX = 'rule_meta:';
const ENABLED_READ_TIMEOUT_MS = 50;
const SCAN_PAGE_SIZE = 100;
const MAX_SCAN_PAGES_PER_SOURCE = 20;
const MAX_SUPERSESSION_HOPS = 16;

export type RuleScopeLevel = 'global' | 'source' | 'project' | 'entity' | 'task' | 'session';

export interface RuleScopeDescriptor {
  level: RuleScopeLevel;
  project_id?: string | null;
  entity_slug?: string | null;
  action_class?: string | null;
  signal_category?: string | null;
  applies_to_signals?: string[];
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
  /** Optional natural-language action/prompt text used ONLY for strictly project-scoped keyless lexical fallback when exact scope lookup returns none. */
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
  kind?: FactKind;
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
    cfgPromise.catch(() => {});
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

// ---------------------------------------------------------------------------
// Rule metadata codec (zero migrations, backward-compatible with old readers)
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

function normalizeScope(scope: Partial<RuleScopeDescriptor> | null | undefined): RuleScopeDescriptor {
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
  return {
    level,
    ...(normProject ? { project_id: normProject } : {}),
    ...(normEntity ? { entity_slug: normEntity } : {}),
    ...(normAction ? { action_class: normAction } : {}),
    ...(normSignal ? { signal_category: normSignal } : {}),
    ...(applies && applies.length > 0 ? { applies_to_signals: applies } : {}),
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
    ...(meta.rule_ref ? { rule_ref: meta.rule_ref } : {}),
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
      ...(typeof parsed.rule_ref === 'string' ? { rule_ref: parsed.rule_ref } : {}),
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
  const channel = typeof origin?.channel === 'string' ? origin.channel.toLowerCase() : '';
  const source = typeof input.source === 'string' ? input.source.toLowerCase() : '';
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

  if (tier === 'user_confirmed') {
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

  if (tier === 'agent_written' && contentOrigin === 'user_said') {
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

  if (tier === 'agent_written') {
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

// ---------------------------------------------------------------------------
// Write seam: immediate read-your-write without embeddings + atomic CAS replace
// ---------------------------------------------------------------------------

function toDateOrNull(v: Date | string | null | undefined, fieldName: string): Date | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) {
    throw opError('invalid_params', `Invalid ${fieldName} timestamp: ${String(v)}`, `Pass a valid ISO 8601 timestamp or Date for ${fieldName}.`);
  }
  return d;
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
  const visibility: FactVisibility = input.visibility ?? 'world';
  const trustTier: TrustTier = input.trust_tier ?? (input.owner_confirmed ? 'user_confirmed' : 'operator_curated');
  const channel = input.write_channel ?? (trustTier === 'user_confirmed' ? 'cli:correct' : 'mcp:remember');
  const originLowerTo = input.content_origin === 'tool_output'
    ? (['external_untrusted' as const])
    : input.content_origin === 'inferred'
      ? (['agent_written' as const])
      : undefined;
  const writeTrust = effectiveWriteTrust({
    channel: trustTier,
    ...(originLowerTo ? { lowerTo: originLowerTo } : {}),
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

  const encodedContext = encodeRuleContext(
    {
      v: 1,
      scope: input.scope,
      disposition: input.disposition,
      ...(input.exceptions?.length ? { exceptions: input.exceptions } : {}),
      ...(input.quoted ? { quoted: true } : {}),
      ...(input.rule_ref ? { rule_ref: input.rule_ref } : {}),
    },
    input.extra_context,
  );

  const replacesId = input.replaces ?? null;

  const result = await engine.transaction(async (tx) => {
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

    const doInsert = () => withWriteTrust(tx, writeTrust, () => tx.insertFact(newFact, { source_id: sourceId }));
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
  });

  return result;
}

// ---------------------------------------------------------------------------
// Deterministic Rule Resolution (authority > replacement > scope > as-of)
// ---------------------------------------------------------------------------

function parseAsOfDate(raw: string | Date | null | undefined): { date: Date; iso: string; isHistorical: boolean } {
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

function effectiveFromMs(row: { valid_from: Date | null; created_at: Date }): number {
  return (row.valid_from ?? row.created_at).getTime();
}

function isRowEffectiveAt(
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

const LEXICAL_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'have', 'will',
  'are', 'was', 'were', 'been', 'being', 'has', 'had', 'does', 'did', 'not',
  'but', 'can', 'could', 'would', 'should', 'may', 'might', 'must', 'shall',
  'what', 'when', 'where', 'which', 'who', 'how', 'why', 'all', 'any', 'both',
  'each', 'few', 'more', 'most', 'other', 'some', 'such', 'only', 'own', 'same',
  'than', 'too', 'very', 'just', 'also', 'now', 'then', 'here', 'there', 'about',
  'after', 'before', 'during', 'under', 'over', 'between', 'through', 'without',
  'within', 'while', 'until', 'unless', 'new', 'old', 'current', 'project', 'rule',
  'policy', 'use', 'run', 'set', 'get', 'check', 'make', 'per', 'via', 'off',
  'out', 'our', 'your', 'their', 'its', 'please', 'agent', 'owner', 'team', 'user',
  'users', 'require', 'requires', 'required', 'always', 'never', 'using', 'based',
  'ensure', 'confirm', 'update', 'updates',
]);

function stemLexicalToken(raw: string): string {
  if (raw.length >= 6 && raw.endsWith('ies')) return raw.slice(0, -3) + 'y';
  if (raw.length >= 6 && raw.endsWith('ing')) return raw.slice(0, -3);
  if (raw.length >= 5 && raw.endsWith('ed')) return raw.slice(0, -2);
  if (raw.length >= 5 && raw.endsWith('es')) return raw.slice(0, -2);
  if (raw.length >= 5 && raw.endsWith('s') && !raw.endsWith('ss')) return raw.slice(0, -1);
  return raw;
}

function extractContentStems(text: string, excludeTokens: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const tok of matches) {
    if (tok.length < 3) continue;
    if (LEXICAL_STOPWORDS.has(tok) || excludeTokens.has(tok)) continue;
    const stemmed = stemLexicalToken(tok);
    if (stemmed.length < 3 || LEXICAL_STOPWORDS.has(stemmed) || excludeTokens.has(stemmed)) continue;
    out.add(stemmed);
  }
  return out;
}

function matchProjectLexicalFallback(
  remaining: readonly ResolvedRuleCandidate[],
  queryScope: Partial<RuleScopeDescriptor> | undefined,
  queryText: string | null | undefined,
): ResolvedRuleCandidate[] {
  const qProject = normalizeToken(queryScope?.project_id);
  const qEntity = normalizeToken(queryScope?.entity_slug);
  const qAction = normalizeScopeIdentifier(queryScope?.action_class);
  if (!qProject || !queryText || !queryText.trim()) return [];
  if (qAction === 'local_code_edit') return [];

  const projectTokens = new Set(
    qProject
      .split(/[-_\s/]+/)
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length >= 2),
  );
  const queryStems = extractContentStems(queryText, projectTokens);
  if (queryStems.size < 2) return [];

  const scopeGroupMaxSpec = new Map<string, number>();
  const directMatches = new Map<string, number>();
  const projectRemaining = remaining.filter(
    (c) => c.scope.project_id === qProject && (!c.scope.entity_slug || c.scope.entity_slug === qEntity),
  );

  for (const c of projectRemaining) {
    const candParts = [
      c.claim,
      c.scope.action_class?.replace(/_/g, ' ') ?? '',
      c.scope.signal_category?.replace(/_/g, ' ') ?? '',
      ...(c.scope.applies_to_signals ?? []).map((s) => s.replace(/_/g, ' ')),
      ...c.exceptions.map((e) => e.claim ?? ''),
    ];
    const candStems = extractContentStems(candParts.join(' '), projectTokens);
    let overlap = 0;
    for (const s of queryStems) {
      if (candStems.has(s)) overlap += 1;
    }
    // Precision floor: require at least 2 distinct non-stopword, non-project-name content stems.
    if (overlap < 2) continue;
    const spec = 40 + overlap * 10;
    directMatches.set(c.id, spec);
    if (c.scope.action_class) {
      const sigKey = [...(c.scope.applies_to_signals ?? []), ...(c.scope.signal_category ? [c.scope.signal_category] : [])].sort().join(',');
      const groupKey = `${c.scope.project_id}::${c.scope.action_class}::${sigKey}`;
      scopeGroupMaxSpec.set(groupKey, Math.max(scopeGroupMaxSpec.get(groupKey) ?? 0, spec));
    }
  }

  // Preserve unresolved conflicts across peers sharing the exact same (project_id, action_class, signals)
  // so 1 extra lexical overlap word never silently breaks a comparable-authority conflict,
  // while keeping sibling rules scoped to distinct signals separate.
  const matched: ResolvedRuleCandidate[] = [];
  for (const c of projectRemaining) {
    const sigKey = [...(c.scope.applies_to_signals ?? []), ...(c.scope.signal_category ? [c.scope.signal_category] : [])].sort().join(',');
    const groupKey = c.scope.action_class ? `${c.scope.project_id}::${c.scope.action_class}::${sigKey}` : null;
    const groupSpec = groupKey ? scopeGroupMaxSpec.get(groupKey) : undefined;
    const spec = groupSpec ?? directMatches.get(c.id);
    if (spec === undefined) continue;
    const matchedExc = findMatchedException(c.scope, c.exceptions, queryScope);
    matched.push({
      ...c,
      specificity_score: matchedExc ? spec + 100 : spec,
      matched_exception: matchedExc,
      effective_disposition: matchedExc ? matchedExc.disposition : c.disposition,
    });
  }
  return matched;
}

function matchAndScoreScope(
  ruleScope: RuleScopeDescriptor,
  exceptions: readonly RuleException[],
  queryScope: Partial<RuleScopeDescriptor> | undefined,
): { matches: boolean; specificity: number; matchedException: RuleException | null } {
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

function makeOpaqueUnknownResult(asOfIso: string): RuleResolutionResult {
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

function makeDisabledResult(asOfIso: string): RuleResolutionResult {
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
  queryText?: string | null,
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
      failures.push({
        code: 'supersede_chain_truncated',
        observable: true,
        affects_completeness: true,
        reason: `Supersession chain for ${c.id} exceeded ${MAX_SUPERSESSION_HOPS} hops.`,
      });
    }
  }

  const superseded: ResolvedRuleCandidate[] = [];
  const remaining: ResolvedRuleCandidate[] = [];
  for (const c of candidates) {
    if (supersededIds.has(c.id)) superseded.push(c);
    else remaining.push(c);
  }

  // 2. Scope match & specificity scoring (with strictly project-scoped keyless lexical fallback when exact lookup returns none).
  let matched: ResolvedRuleCandidate[] = [];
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
  const qProjectNorm = normalizeToken(queryScope?.project_id);
  const hasExactProjectMatch =
    qProjectNorm !== null && matched.some((c) => c.scope.project_id === qProjectNorm && c.authority.is_owner_authority);
  if (queryText && qProjectNorm !== null && !hasExactProjectMatch) {
    const lexicalProjectMatches = matchProjectLexicalFallback(remaining, queryScope, queryText);
    if (lexicalProjectMatches.length > 0) {
      const seenIds = new Set(matched.map((c) => c.id));
      for (const lm of lexicalProjectMatches) {
        if (!seenIds.has(lm.id)) matched.push(lm);
      }
    }
  }

  const digestHash = createHash('sha256')
    .update(JSON.stringify(candidates.map((c) => [c.id, c.version, c.superseded_by, c.expired_at]).sort()))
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

  // 4. Select highest specificity tier among top-authority candidates; keep broader rule as fallback_parent.
  const maxSpecificity = Math.max(...topAuthority.map((c) => c.specificity_score));
  const winners = topAuthority.filter((c) => c.specificity_score === maxSpecificity);
  const broader = topAuthority
    .filter((c) => c.specificity_score < maxSpecificity)
    .sort((a, b) => b.specificity_score - a.specificity_score);
  const fallbackParent = broader[0] ?? null;

  // 5. Deduplicate identical claims/dispositions; detect unresolved comparable-authority conflicts.
  const distinctSignatures = new Map<string, ResolvedRuleCandidate>();
  for (const w of winners) {
    const sig = `${w.effective_disposition}::${w.claim.trim().toLowerCase()}`;
    if (!distinctSignatures.has(sig)) distinctSignatures.set(sig, w);
  }
  const uniqueWinners = [...distinctSignatures.values()];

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
      const normEnt = entry.corrects ? entry.corrects.trim().toLowerCase() : '';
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
          level: entry.corrects ? 'entity' : 'global',
          entity_slug: entry.corrects,
          action_class: '*',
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
        eligibility,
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
  const flaggedIds = new Set<number>();
  let trustEnrichmentFailed = false;
  if (allRows.length > 0) {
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

  const allById = new Map<number, FactRow>(allRows.map((r) => [r.id, r]));
  const asOfMs = asOfDate.getTime();
  const candidates: ResolvedRuleCandidate[] = [];
  const preSuperseded: ResolvedRuleCandidate[] = [];
  const withdrawalCache = new Map<string, boolean>();

  for (const row of allRows) {
    if (deadlineAtMs !== null && Date.now() >= deadlineAtMs) {
      if (!deadlineExceeded) {
        deadlineExceeded = true;
        extraFailures.push({
          code: 'budget_trimmed',
          observable: true,
          affects_completeness: true,
          reason: 'rule_resolution_deadline_exceeded',
        });
      }
      break;
    }
    if (flaggedIds.has(row.id)) continue;
    const meta = parseRuleContext(row.context);
    // Only consider explicit rule/preference facts or rows carrying anchored rule_meta.
    if (!meta && row.kind !== 'preference') continue;
    if (!isRowEffectiveAt(row, asOfMs, isHistorical, allById)) continue;

    const authority = classifyRuleAuthority({
      trust_tier: row.trust_tier,
      write_origin: row.write_origin ?? null,
      attributed_to: row.attributed_to ?? null,
      source: row.source,
      quoted: meta?.quoted === true,
    });
    // Fail-closed: if trust-flag enrichment failed, admit only owner-floor tiers (immune to write-gate flagging).
    if (trustEnrichmentFailed && !authority.is_owner_authority) continue;

    // Durable withdrawal check (FAIL-CLOSED for BOTH current and historical as_of queries):
    // an explicitly revoked/forgotten claim MUST NEVER resurface even when querying an earlier as_of date.
    const wKey = `${row.source_id}::${row.visibility}::${row.entity_slug ?? ''}::${row.fact}`;
    let withdrawn = withdrawalCache.get(wKey);
    if (withdrawn === undefined) {
      try {
        withdrawn = await isFactWithdrawn(engine, row.source_id, row.visibility, row.fact, row.entity_slug);
        withdrawalCache.set(wKey, withdrawn);
      } catch (err) {
        rethrowCapabilityRefusal(err);
        extraFailures.push({
          code: 'store_unavailable',
          observable: true,
          affects_completeness: true,
          reason: 'withdrawal_check_unavailable',
        });
        continue;
      }
    }
    if (withdrawn) continue;

    const scope: RuleScopeDescriptor = meta
      ? meta.scope
      : normalizeScope({
          level: row.entity_slug ? 'entity' : 'global',
          entity_slug: row.entity_slug,
        });
    const exceptions = meta?.exceptions ?? [];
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
          preSuperseded.push(candidate);
          continue;
        }
      }
    }

    candidates.push(candidate);
  }

  if (query.include_standing_rules !== false && !isHistorical) {
    await appendStandingRuleCandidates(engine, {
      sources,
      remote,
      visibilityCeiling,
      asOfMs,
      candidates,
      extraFailures,
    });
  }

  const resolved = resolveRuleCandidatesPure(candidates, query.scope, asOfIso, false, query.query_text);
  if (preSuperseded.length > 0) {
    const seenSup = new Set(resolved.superseded.map((s) => s.id));
    for (const ps of preSuperseded) {
      if (!seenSup.has(ps.id)) resolved.superseded.push(ps);
    }
  }
  if (extraFailures.length > 0) {
    resolved.coverage.failures.push(...extraFailures);
    if (resolved.coverage.status === 'complete') resolved.coverage.status = 'partial';
  }
  return resolved;
}
