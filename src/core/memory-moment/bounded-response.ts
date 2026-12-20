import type { ReadEligibility } from '../eligibility/policy.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isTrustTier } from '../trust/tier.ts';
import type { TrustTier } from '../trust/tier.ts';
import type { DegradedStageEntry } from '../types.ts';
import { isPendingProjectionCappedZero, type RetrievalCoverage } from '../search/retrieval-coverage.ts';
import { estimateTokens } from '../search/token-budget.ts';
import { isTimeoutError } from '../search/hybrid/degraded.ts';
import { TURN_CONTEXT_ENVELOPE } from '../context/turn-context-envelope.ts';
import type { ReflexPointer } from '../context/retrieval-reflex.ts';
import type { VolunteeredPage } from '../context/volunteer.ts';
import type { TurnContextFact, EntityFact } from '../context/turn-context.ts';
import type { EntityCard } from '../verbs/entity-card.ts';
import type { BriefView } from '../context/proactive-brief.ts';
import { createHash } from 'node:crypto';
import {
  BOUNDED_MEMORY_SCHEMA_VERSION,
  getRegisteredBoundedMemoryProducers,
  getRegisteredBoundedMemoryReceiptObservers,
  getRegisteredCoverageSignalSource,
  getRegisteredPreActionCheckHook,
  getTaggedRecordVisibility,
  isPushSurface,
  makeOpaqueUnknownResponse,
  renderBoundedMemoryTextBlock,
  resolveBudgets,
  sanitizeBoundedMemoryItem,
  type BoundedMemoryBudgetsInput,
  type BoundedMemoryCoverageFailure,
  type BoundedMemoryItemV1,
  type BoundedMemoryPriorityClass,
  type BoundedMemoryProducer,
  type BoundedMemoryResponseV1,
  type BoundedMemorySilenceReason,
  type BoundedMemorySurface,
  type CoverageSignalSource,
  type PreActionCheckHook,
  type PreActionCheckInput,
} from './contract.ts';

export interface BuildBoundedMemoryInput {
  surface: BoundedMemorySurface;
  sourceId: string;
  allowedSources?: readonly string[];
  visibilityCeiling: 'world' | 'private';
  /** True when the upstream fetch widened beyond world-only (e.g. includePrivate:true). */
  widenedPrivateRead?: boolean;
  includeQuarantined?: boolean;
  eligibility?: ReadEligibility;
  sessionId?: string;
  project?: string | null;
  asOf?: string;
  nowIso?: string;
  startedAtMs?: number;
  deadlineAtMs?: number;
  unauthorized?: boolean;
  pullOnlyClient?: boolean;
  explicitOwnerRuleRemoval?: boolean;
  preActionCheckEnabled?: boolean;
  proposedAction?: PreActionCheckInput['proposed_action'];
  preActionCheck?: PreActionCheckHook;
  producers?: readonly BoundedMemoryProducer[];
  coverageSource?: CoverageSignalSource;
  budgets?: BoundedMemoryBudgetsInput;
  entities?: readonly string[];
  prompt?: string;
  priorContextText?: string;
  pointers?: readonly ReflexPointer[];
  volunteered?: readonly VolunteeredPage[];
  facts?: readonly TurnContextFact[];
  cards?: readonly EntityCard[];
  entityFacts?: readonly EntityFact[];
  brief?: BriefView;
  extraItems?: readonly BoundedMemoryItemV1[];
  degradedReason?: string;
  degradedStages?: readonly DegradedStageEntry[];
  retrievalCoverage?: RetrievalCoverage;
  coverageFailures?: readonly BoundedMemoryCoverageFailure[];
  semanticRequested?: boolean;
  embeddingState?: 'ok' | 'emb_quarantined' | 'emb_null';
}

const PRIORITY_RANK: Record<BoundedMemoryPriorityClass, number> = {
  scoped_correction: 0,
  pre_action_check: 1,
  project_resume: 2,
  decision_record: 3,
  situation_analogy: 4,
  discovery: 5,
  general: 6,
};

function joinDedupeKey(...parts: string[]): string {
  return parts.join(':');
}

function isoOrNull(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function trustTierOrUnknown(tier: TrustTier | undefined): TrustTier {
  return tier ?? 'unknown';
}

function qualityTierOf(trustTier: TrustTier, confidence: number): 'high' | 'medium' | 'low' | 'unknown' {
  if (trustTier === 'user_confirmed' && confidence >= 0.75) return 'high';
  if ((trustTier === 'operator_curated' || trustTier === 'tool_observed') && confidence >= 0.65) return 'medium';
  if (trustTier === 'unknown') return 'unknown';
  return confidence >= 0.7 ? 'medium' : 'low';
}

function shortVersionDigest(parts: readonly (string | null | undefined)[]): string {
  return createHash('sha256')
    .update(parts.map((p) => p ?? '').join(String.fromCharCode(0)))
    .digest('hex')
    .slice(0, 12);
}

function resolveRecordVisibility(
  record: unknown,
  widenedPrivateRead: boolean,
): 'world' | 'private' {
  const tagged = getTaggedRecordVisibility(record);
  if (tagged) return tagged;
  if (record && typeof record === 'object') {
    const rec = record as Record<string, unknown>;
    if (rec.visibility === 'private' || rec.is_private === true || rec.private === true) return 'private';
    if (rec.visibility === 'world') return 'world';
    const entity = rec.entity as Record<string, unknown> | undefined;
    if (entity && typeof entity === 'object') {
      if (entity.visibility === 'private' || entity.is_private === true) return 'private';
      if (entity.visibility === 'world') return 'world';
    }
  }
  return widenedPrivateRead ? 'private' : 'world';
}

function factAttributionOf(raw: TurnContextFact['attributed_to']): BoundedMemoryItemV1['attributed_to'] {
  if (raw === 'user') return 'user';
  if (raw === 'assistant') return 'agent';
  if (raw === 'other') return 'other';
  return undefined;
}

function factOriginTypeOf(trustTier: TrustTier, attributedTo: TurnContextFact['attributed_to']): 'explicit' | 'inferred' {
  if (trustTier === 'user_confirmed' || trustTier === 'operator_curated' || attributedTo === 'user') return 'explicit';
  return 'inferred';
}

export function adaptFactToBoundedItem(
  fact: TurnContextFact,
  opts: { sourceId: string; visibility: 'world' | 'private'; nowIso: string; slug?: string | null; provenance?: string | null },
): BoundedMemoryItemV1 {
  const trustTier = trustTierOrUnknown(fact.trust_tier);
  const recordedAt = isoOrNull(fact.created_at) ?? isoOrNull(fact.valid_from) ?? opts.nowIso;
  const observedAt = isoOrNull(fact.valid_from) ?? isoOrNull(fact.created_at);
  const slug = opts.slug ?? fact.entity_slug ?? null;
  const recordId = String(fact.id);
  const version = `fact:${recordId}:${recordedAt}`;
  const claim = fact.fact;
  const isQuoted = fact.quoted === 'transcript' || trustTier === 'external_untrusted' || trustTier === 'agent_written';
  return {
    id: `mm:fact:${opts.sourceId}:${recordId}`,
    kind: 'fact',
    claim,
    source: {
      source_id: opts.sourceId,
      slug,
      record_kind: 'fact',
      record_id: recordId,
      version,
      provenance: opts.provenance ?? fact.origin ?? null,
    },
    date: {
      observed_at: observedAt,
      recorded_at: recordedAt,
      effective_from: observedAt,
      effective_until: null,
    },
    scope: {
      visibility: opts.visibility,
      domain: slug ? 'entity' : 'source',
      source_id: opts.sourceId,
      entity_slug: slug,
    },
    origin_type: factOriginTypeOf(trustTier, fact.attributed_to),
    ...(factAttributionOf(fact.attributed_to) ? { attributed_to: factAttributionOf(fact.attributed_to) } : {}),
    reason_relevant: {
      code: 'entity_salience_match',
      summary: slug ? `Hot fact associated with ${slug}.` : 'Recent hot memory fact for the active source.',
      matched_cue: slug,
    },
    expiry: {
      policy: 'until_superseded',
      expires_at: null,
      stale: false,
    },
    evidence_quality: {
      tier: qualityTierOf(trustTier, fact.confidence),
      confidence: fact.confidence,
      trust_tier: trustTier,
      conflict_state: 'none',
      ...(typeof fact.reinforced_days === 'number' && fact.reinforced_days > 0
        ? { corroborated_count: fact.reinforced_days + 1 }
        : {}),
      quoted: isQuoted,
    },
    selection_signals: {
      priority_class: 'general',
      is_optional_association: false,
      estimated_tokens: Math.max(1, estimateTokens(claim)),
      dedupe_key: joinDedupeKey('fact', opts.sourceId, recordId),
    },
  };
}

export function adaptPointerToBoundedItem(
  pointer: ReflexPointer | VolunteeredPage,
  opts: { visibility: 'world' | 'private'; nowIso: string; volunteered?: boolean },
): BoundedMemoryItemV1 {
  const trustTier = trustTierOrUnknown(pointer.trust_tier);
  const sourceId = pointer.source_id || 'default';
  const claim = pointer.synopsis
    ? `${pointer.display} (${pointer.slug}): ${pointer.synopsis}`
    : `${pointer.display} (${pointer.slug})`;
  return {
    id: `mm:pointer:${sourceId}:${pointer.slug}`,
    kind: 'entity_pointer',
    claim,
    source: {
      source_id: sourceId,
      slug: pointer.slug,
      record_kind: 'pointer',
      record_id: `${sourceId}:${pointer.slug}`,
      version: `arm:${pointer.arm}:${shortVersionDigest([pointer.slug, pointer.display, pointer.synopsis])}`,
      provenance: pointer.origin ?? pointer.arm,
    },
    date: {
      observed_at: null,
      recorded_at: opts.nowIso,
    },
    scope: {
      visibility: opts.visibility,
      domain: 'entity',
      source_id: sourceId,
      entity_slug: pointer.slug,
    },
    origin_type: opts.volunteered ? 'inferred' : 'explicit',
    reason_relevant: {
      code: 'entity_salience_match',
      summary: 'rationale' in pointer && pointer.rationale ? pointer.rationale : `Matched entity ${pointer.display} via ${pointer.arm}.`,
      matched_cue: pointer.display,
    },
    expiry: {
      policy: 'session',
      expires_at: null,
      stale: false,
    },
    evidence_quality: {
      tier: qualityTierOf(trustTier, pointer.confidence),
      confidence: pointer.confidence,
      trust_tier: trustTier,
      conflict_state: 'none',
      quoted: trustTier === 'external_untrusted' || trustTier === 'agent_written',
    },
    selection_signals: {
      priority_class: 'general',
      is_optional_association: Boolean(opts.volunteered),
      estimated_tokens: Math.max(1, estimateTokens(claim)),
      dedupe_key: joinDedupeKey('page', sourceId, pointer.slug),
    },
  };
}

export function adaptCardToBoundedItem(
  card: EntityCard,
  opts: { visibility: 'world' | 'private'; nowIso: string },
): BoundedMemoryItemV1 {
  const isQuarantined = card.quarantined === true;
  const isUnconfirmed = card.unconfirmed === true;
  const trustTier: TrustTier = isQuarantined ? 'external_untrusted' : trustTierOrUnknown(card.trust_tier);
  const sourceId = card.entity.source_id;
  const slug = card.entity.slug;
  const claim = card.summary ? `${card.entity.title}: ${card.summary}` : `${card.entity.title} (${card.entity.type})`;
  const confidence = isQuarantined ? 0.25 : isUnconfirmed ? 0.6 : 0.85;
  const qualityTier = isQuarantined
    ? 'contested'
    : isUnconfirmed
      ? 'medium'
      : qualityTierOf(trustTier, confidence);
  return {
    id: `mm:card:${sourceId}:${slug}`,
    kind: 'entity_pointer',
    claim,
    source: {
      source_id: sourceId,
      slug,
      record_kind: 'page',
      record_id: `${sourceId}:${slug}`,
      version: `card:${shortVersionDigest([slug, card.entity.title, card.summary, card.last_touched?.updated_at ?? null])}`,
      provenance: isQuarantined ? 'quarantined' : (card.origin ?? null),
    },
    date: {
      observed_at: isoOrNull(card.last_touched?.last_timeline_date ?? null),
      recorded_at: isoOrNull(card.last_touched?.updated_at ?? null) ?? opts.nowIso,
    },
    scope: {
      visibility: opts.visibility,
      domain: 'entity',
      source_id: sourceId,
      entity_slug: slug,
    },
    origin_type:
      !isQuarantined && !isUnconfirmed && (trustTier === 'user_confirmed' || trustTier === 'operator_curated')
        ? 'explicit'
        : 'inferred',
    reason_relevant: {
      code: 'entity_salience_match',
      summary: `Entity card assembled for ${card.entity.title}.`,
      matched_cue: card.entity.title,
    },
    expiry: {
      policy: 'until_evidence_changes',
      expires_at: null,
      stale: false,
    },
    evidence_quality: {
      tier: qualityTier,
      confidence,
      trust_tier: trustTier,
      conflict_state: 'none',
      quoted: isQuarantined || trustTier === 'external_untrusted' || trustTier === 'agent_written',
    },
    selection_signals: {
      priority_class: 'general',
      is_optional_association: false,
      estimated_tokens: Math.max(1, estimateTokens(claim)),
      dedupe_key: joinDedupeKey('page', sourceId, slug),
    },
  };
}

export function adaptBriefToBoundedItems(
  brief: BriefView,
  opts: { visibility: 'world' | 'private'; nowIso: string },
): BoundedMemoryItemV1[] {
  return brief.items.map((item) => {
    const observedAt = item.date ? isoOrNull(`${item.date}T00:00:00Z`) : null;
    const recordKind = item.kind === 'loop' ? 'open_loop' : item.kind === 'change' ? 'fact' : 'page';
    const rawTier = (item as { trust_tier?: unknown }).trust_tier;
    const trustTier: TrustTier = isTrustTier(rawTier) ? rawTier : 'unknown';
    const isExplicit = trustTier === 'user_confirmed' || trustTier === 'operator_curated';
    return {
      id: `mm:brief:${item.source_id}:${item.id}`,
      kind: 'proactive_brief' as const,
      claim: item.text,
      source: {
        source_id: item.source_id,
        slug: item.slug,
        record_kind: recordKind,
        record_id: item.id,
        version: `brief:${item.id}`,
        provenance: brief.trigger,
      },
      date: {
        observed_at: observedAt,
        recorded_at: opts.nowIso,
      },
      scope: {
        visibility: opts.visibility,
        domain: 'entity',
        source_id: item.source_id,
        entity_slug: item.slug,
      },
      origin_type: isExplicit ? 'explicit' : 'inferred',
      reason_relevant: {
        code: 'counterparty_brief_match',
        summary: `Dated counterparty item for ${item.counterparty}.`,
        matched_cue: item.counterparty,
      },
      expiry: {
        policy: item.due ? 'event_date' : 'until_evidence_changes',
        expires_at: item.due ? observedAt : null,
        stale: false,
      },
      evidence_quality: {
        tier: qualityTierOf(trustTier, item.confidence),
        confidence: item.confidence,
        trust_tier: trustTier,
        conflict_state: 'none',
        quoted: !isExplicit && trustTier !== 'tool_observed',
      },
      selection_signals: {
        priority_class: 'general',
        is_optional_association: false,
        estimated_tokens: Math.max(1, estimateTokens(item.text)),
        dedupe_key: joinDedupeKey('brief', item.source_id, item.id),
      },
    };
  });
}

export function mapErrorToCoverageFailure(err: unknown, stage: string): BoundedMemoryCoverageFailure {
  if (isTimeoutError(err)) {
    const isKeyword = stage.includes('keyword');
    return {
      code: isKeyword ? 'keyword_timeout' : 'deadline_exceeded',
      stage,
      reason: 'timeout',
      observable: true,
      affects_completeness: true,
    };
  }
  return {
    code: 'store_unavailable',
    stage,
    reason: 'provider_error',
    observable: true,
    affects_completeness: true,
  };
}

export function collectCoverageFailures(input: {
  degradedReason?: string;
  degradedStages?: readonly DegradedStageEntry[];
  retrievalCoverage?: RetrievalCoverage;
  explicitFailures?: readonly BoundedMemoryCoverageFailure[];
  semanticRequested?: boolean;
  embeddingState?: 'ok' | 'emb_quarantined' | 'emb_null';
}): BoundedMemoryCoverageFailure[] {
  const byKey = new Map<string, BoundedMemoryCoverageFailure>();
  const add = (f: BoundedMemoryCoverageFailure) => {
    const key = `${f.code}:${f.stage ?? ''}`;
    if (!byKey.has(key)) byKey.set(key, f);
  };

  if (input.degradedReason) {
    for (const part of input.degradedReason.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (part === 'deadline') {
        add({ code: 'deadline_exceeded', stage: 'assembly_deadline', reason: 'timeout', observable: true, affects_completeness: true });
      } else if (part === 'budget_trimmed') {
        add({ code: 'budget_trimmed', stage: 'render_budget', reason: 'budget', observable: true, affects_completeness: true });
      } else if (part === 'stale_index') {
        add({ code: 'stale_index', stage: 'index_freshness', reason: 'bounds_exceeded', observable: true, affects_completeness: true });
      } else if (part === 'keyword_timeout') {
        add({ code: 'keyword_timeout', stage: 'keyword_arm_failed', reason: 'timeout', observable: true, affects_completeness: true });
      }
    }
  }

  for (const s of input.degradedStages ?? []) {
    if (s.stage === 'keyword_arm_failed') {
      const isTimeout = s.reason === 'timeout' || s.reason === 'skipped_after_timeout';
      add({
        code: isTimeout ? 'keyword_timeout' : 'store_unavailable',
        stage: s.stage,
        reason: s.reason ?? 'provider_error',
        observable: true,
        affects_completeness: true,
      });
    } else if (s.stage === 'projection_pending') {
      add({ code: 'stale_index', stage: s.stage, reason: s.reason ?? 'bounds_exceeded', observable: true, affects_completeness: true });
      add({ code: 'projection_pending', stage: s.stage, reason: s.reason ?? 'bounds_exceeded', observable: true, affects_completeness: true });
    } else if (s.stage === 'safe_index_pending') {
      add({ code: 'safe_index_pending', stage: s.stage, reason: s.reason, observable: true, affects_completeness: true });
    } else if (s.stage === 'embed_unavailable') {
      if (s.reason !== 'embedding_disabled' || input.semanticRequested) {
        add({ code: 'embed_unavailable', stage: s.stage, reason: s.reason, observable: true, affects_completeness: true });
      }
    } else if (s.stage === 'embed_timeout') {
      add({ code: 'embed_timeout', stage: s.stage, reason: s.reason ?? 'timeout', observable: true, affects_completeness: true });
    } else if (s.stage === 'supersede_check_failed') {
      add({ code: 'supersede_check_failed', stage: s.stage, reason: s.reason, observable: true, affects_completeness: true });
    } else if (s.stage === 'supersede_chain_truncated') {
      add({ code: 'supersede_chain_truncated', stage: s.stage, reason: s.reason, observable: true, affects_completeness: true });
    } else if (s.stage === 'budget_dropped_all' || s.stage === 'budget_truncated') {
      add({ code: 'budget_trimmed', stage: s.stage, reason: s.reason, observable: true, affects_completeness: true });
    } else if (s.stage === 'entity_lookup_failed') {
      add({
        code: s.reason === 'timeout' ? 'deadline_exceeded' : 'store_unavailable',
        stage: s.stage,
        reason: s.reason ?? 'provider_error',
        observable: true,
        affects_completeness: true,
      });
    }
  }

  const cov = input.retrievalCoverage;
  if (cov) {
    if ((cov.could_affect?.pending_projection ?? 0) > 0 || isPendingProjectionCappedZero(cov) || cov.rebuild) {
      add({ code: 'stale_index', stage: 'projection_pending', reason: 'bounds_exceeded', observable: true, affects_completeness: true });
    }
    if ((cov.could_affect?.held_files ?? 0) > 0) {
      add({ code: 'held_files', stage: 'held_files', reason: 'bounds_exceeded', observable: true, affects_completeness: true });
    }
    if ((cov.could_affect?.embedding_held ?? 0) > 0) {
      add({ code: 'embedding_held', stage: 'embedding_held', reason: 'bounds_exceeded', observable: true, affects_completeness: true });
    }
  }

  if (input.embeddingState === 'emb_quarantined') {
    add({ code: 'held_files', stage: 'emb_quarantined', reason: 'bounds_exceeded', observable: true, affects_completeness: true });
  } else if (input.embeddingState === 'emb_null' && input.semanticRequested) {
    add({ code: 'embed_unavailable', stage: 'emb_null', reason: 'embedding_disabled', observable: true, affects_completeness: true });
  }

  for (const f of input.explicitFailures ?? []) {
    if (!f || typeof f !== 'object' || typeof f.code !== 'string' || !f.code.trim()) continue;
    add({
      code: f.code,
      ...(typeof f.stage === 'string' ? { stage: f.stage } : {}),
      ...(typeof f.reason === 'string' ? { reason: f.reason } : {}),
      observable: true,
      affects_completeness: f.affects_completeness !== false,
    });
  }
  return Array.from(byKey.values()).sort(
    (a, b) => a.code.localeCompare(b.code) || (a.stage ?? '').localeCompare(b.stage ?? ''),
  );
}

async function raceBounded<T>(
  fn: () => Promise<T>,
  remainingMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  if (remainingMs <= 0) return { timedOut: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
    timer.unref?.();
  });
  const promise = Promise.resolve().then(fn);
  try {
    const result = await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      timeout,
    ]);
    if (result.timedOut) promise.catch(() => {});
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runSingleProducer(
  producer: BoundedMemoryProducer,
  input: BuildBoundedMemoryInput,
  effectiveAllowedSources: readonly string[],
  visibilityCeiling: 'world' | 'private',
  incrementalBudgetMs: number,
): Promise<{
  items: BoundedMemoryItemV1[];
  failures: BoundedMemoryCoverageFailure[];
  timedOutOptionalWork: boolean;
  unauthorized: boolean;
}> {
  const defaultBudget = producer.is_optional ? incrementalBudgetMs : Math.max(incrementalBudgetMs, 300);
  const remaining = input.deadlineAtMs ? Math.min(defaultBudget, input.deadlineAtMs - Date.now()) : defaultBudget;
  try {
    const raced = await raceBounded(
      () =>
        producer.produce({
          surface: input.surface,
          source_id: input.sourceId,
          allowed_sources: effectiveAllowedSources,
          visibility_ceiling: visibilityCeiling,
          eligibility: input.eligibility ?? { suppressFlagged: true },
          session_id: input.sessionId,
          ...(typeof input.project === 'string' && input.project.trim() ? { project: input.project.trim() } : {}),
          as_of: input.asOf,
          entities: input.entities,
          prompt: input.prompt,
          prior_context_text: input.priorContextText,
          deadline_at_ms: input.deadlineAtMs,
          optional_budget_ms: producer.is_optional ? incrementalBudgetMs : undefined,
        }),
      remaining,
    );
    if (raced.timedOut) {
      return {
        items: [],
        failures: [
          {
            code: producer.is_optional ? 'optional_work_timeout' : 'deadline_exceeded',
            stage: producer.id,
            reason: 'timeout',
            observable: true,
            affects_completeness: true,
          },
        ],
        timedOutOptionalWork: Boolean(producer.is_optional),
        unauthorized: false,
      };
    }
    if (raced.value.unauthorized === true) {
      return { items: [], failures: [], timedOutOptionalWork: false, unauthorized: true };
    }
    const failures: BoundedMemoryCoverageFailure[] = [...(raced.value.coverage_failures ?? [])];
    const timedOutOptionalWork = Boolean(raced.value.timed_out && producer.is_optional);
    if (raced.value.timed_out && !failures.some((f) => f.code === 'optional_work_timeout' || f.code === 'deadline_exceeded')) {
      failures.push({
        code: producer.is_optional ? 'optional_work_timeout' : 'deadline_exceeded',
        stage: producer.id,
        reason: 'timeout',
        observable: true,
        affects_completeness: true,
      });
    }
    return {
      items: Array.isArray(raced.value.items) ? raced.value.items : [],
      failures,
      timedOutOptionalWork,
      unauthorized: false,
    };
  } catch (err) { // silent-read-ok: producer errors degrade to observable coverage failure
    rethrowCapabilityRefusal(err);
    return {
      items: [],
      failures: [mapErrorToCoverageFailure(err, producer.id)],
      timedOutOptionalWork: false,
      unauthorized: false,
    };
  }
}

async function collectHookAndProducerCandidates(
  input: BuildBoundedMemoryInput,
  effectiveAllowedSources: readonly string[],
  visibilityCeiling: 'world' | 'private',
  incrementalBudgetMs: number,
): Promise<{
  items: BoundedMemoryItemV1[];
  failures: BoundedMemoryCoverageFailure[];
  timedOutOptionalWork: boolean;
  unauthorized: boolean;
}> {
  const items: BoundedMemoryItemV1[] = [];
  const failures: BoundedMemoryCoverageFailure[] = [];
  let timedOutOptionalWork = false;

  const preActionHook = input.preActionCheck ?? getRegisteredPreActionCheckHook();
  if (input.preActionCheckEnabled && preActionHook && input.proposedAction) {
    const remaining = input.deadlineAtMs
      ? Math.min(incrementalBudgetMs, input.deadlineAtMs - Date.now())
      : incrementalBudgetMs;
    try {
      const raced = await raceBounded(
        () =>
          preActionHook({
            surface: input.surface,
            source_id: input.sourceId,
            allowed_sources: effectiveAllowedSources,
            visibility_ceiling: visibilityCeiling,
            eligibility: input.eligibility ?? { suppressFlagged: true },
            session_id: input.sessionId,
            ...(typeof input.project === 'string' && input.project.trim() ? { project: input.project.trim() } : {}),
            as_of: input.asOf,
            proposed_action: input.proposedAction!,
            prior_context_text: input.priorContextText,
            deadline_at_ms: input.deadlineAtMs,
          }),
        remaining,
      );
      if (raced.timedOut) {
        failures.push({ code: 'deadline_exceeded', stage: 'pre_action_check', reason: 'timeout', observable: true, affects_completeness: true });
      } else {
        if (raced.value.unauthorized === true) return { items: [], failures: [], timedOutOptionalWork: false, unauthorized: true };
        if (Array.isArray(raced.value.items)) items.push(...raced.value.items);
        if (raced.value.coverage_failures?.length) failures.push(...raced.value.coverage_failures);
      }
    } catch (err) { // silent-read-ok: pre-action hook errors degrade to observable coverage failure
      rethrowCapabilityRefusal(err);
      failures.push(mapErrorToCoverageFailure(err, 'pre_action_check'));
    }
  }

  const producers = input.producers ?? getRegisteredBoundedMemoryProducers();
  if (producers.length > 0) {
    const results = await Promise.all(
      producers.map((p) => runSingleProducer(p, input, effectiveAllowedSources, visibilityCeiling, incrementalBudgetMs)),
    );
    for (const r of results) {
      if (r.unauthorized) return { items: [], failures: [], timedOutOptionalWork: false, unauthorized: true };
      if (r.timedOutOptionalWork) timedOutOptionalWork = true;
      items.push(...r.items);
      failures.push(...r.failures);
    }
  }

  return { items, failures, timedOutOptionalWork, unauthorized: false };
}

function collectAdaptedCandidates(
  input: BuildBoundedMemoryInput,
  nowIso: string,
  push: boolean,
): BoundedMemoryItemV1[] {
  const widened = input.widenedPrivateRead === true;
  const out: BoundedMemoryItemV1[] = [];
  if (input.brief) {
    out.push(...adaptBriefToBoundedItems(input.brief, { visibility: resolveRecordVisibility(input.brief, widened), nowIso }));
  }
  for (const card of input.cards ?? []) {
    if (card.quarantined === true && input.includeQuarantined !== true) continue;
    out.push(adaptCardToBoundedItem(card, { visibility: resolveRecordVisibility(card, widened), nowIso }));
  }
  for (const ef of input.entityFacts ?? []) {
    out.push(
      adaptFactToBoundedItem(ef, {
        sourceId: ef.source_id,
        visibility: resolveRecordVisibility(ef, widened),
        nowIso,
        slug: ef.slug,
        provenance: ef.provenance,
      }),
    );
  }
  for (const f of input.facts ?? []) {
    out.push(adaptFactToBoundedItem(f, { sourceId: input.sourceId, visibility: resolveRecordVisibility(f, widened), nowIso }));
  }
  for (const p of input.pointers ?? []) {
    out.push(adaptPointerToBoundedItem(p, { visibility: resolveRecordVisibility(p, widened), nowIso }));
  }
  for (const v of input.volunteered ?? []) {
    out.push(adaptPointerToBoundedItem(v, { visibility: resolveRecordVisibility(v, widened), nowIso, volunteered: true }));
  }
  return out;
}

function selectWithinBudgets(
  authorizedCandidates: readonly BoundedMemoryItemV1[],
  baseBudgets: ReturnType<typeof resolveBudgets>,
): { kept: BoundedMemoryItemV1[]; textBlock: string; usedTokens: number; usedOptional: number; trimmedByBudget: boolean } {
  const ordered = authorizedCandidates
    .map((item, idx) => ({ item, idx, rank: PRIORITY_RANK[item.selection_signals?.priority_class ?? 'general'] ?? 6 }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx);

  const kept: BoundedMemoryItemV1[] = [];
  let usedOptional = 0;
  let trimmedByBudget = false;
  let currentBlock = '';
  let currentTokens = 0;
  let minProducerEstimateSum = 0;

  for (const { item } of ordered) {
    if (kept.length >= baseBudgets.max_items) {
      trimmedByBudget = true;
      break;
    }
    const isOptional = item.selection_signals?.is_optional_association === true;
    if (isOptional && usedOptional >= baseBudgets.max_optional_associations) {
      trimmedByBudget = true;
      continue;
    }
    const nextKept = [...kept, item];
    const nextBlock = renderBoundedMemoryTextBlock(nextKept);
    const nextBlockTokens = estimateTokens(nextBlock);
    const rawEst = item.selection_signals?.estimated_tokens;
    const claimFloor = Math.max(1, estimateTokens(item.claim));
    const producerEst =
      typeof rawEst === 'number' && Number.isFinite(rawEst) && rawEst > 0
        ? Math.max(claimFloor, Math.ceil(rawEst))
        : claimFloor;
    const candidateTotalTokens = Math.max(nextBlockTokens, minProducerEstimateSum + producerEst);
    if (candidateTotalTokens > baseBudgets.max_added_tokens) {
      trimmedByBudget = true;
      continue;
    }
    kept.push(item);
    currentBlock = nextBlock;
    currentTokens = nextBlockTokens;
    minProducerEstimateSum += producerEst;
    if (isOptional) usedOptional += 1;
  }

  return {
    kept,
    textBlock: currentBlock,
    usedTokens: kept.length > 0 ? currentTokens : 0,
    usedOptional,
    trimmedByBudget,
  };
}

function notifyReceiptObservers(
  input: BuildBoundedMemoryInput,
  response: BoundedMemoryResponseV1,
  authorizedCandidateIds: string[],
): void {
  const observers = getRegisteredBoundedMemoryReceiptObservers();
  if (observers.length === 0) return;
  for (const observer of observers) {
    try {
      const event = {
        surface: input.surface,
        session_id: input.sessionId,
        response: structuredClone(response),
        authorized_candidate_ids: [...authorizedCandidateIds],
        stage_boundary: {
          retrieved: true as const,
          surfaced: false as const,
          acted_upon: false as const,
          correctly_acted_upon: false as const,
        },
      };
      const maybePromise = observer(event) as unknown;
      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === 'function') {
        (maybePromise as Promise<unknown>).catch(() => {
          // Receipt observers are strictly fail-open.
        });
      }
    } catch {
      // Receipt observers are strictly fail-open.
    }
  }
}

export async function buildBoundedMemoryResponse(
  input: BuildBoundedMemoryInput,
): Promise<BoundedMemoryResponseV1> {
  const startedAt = input.startedAtMs ?? Date.now();
  const push = isPushSurface(input.surface);
  const visibilityCeiling: 'world' | 'private' = push ? 'world' : input.visibilityCeiling;
  const baseBudgets = resolveBudgets(input.surface, input.budgets);

  if (input.unauthorized === true) {
    return makeOpaqueUnknownResponse({ surface: input.surface, budgets: input.budgets });
  }

  if (input.pullOnlyClient === true && push) {
    return {
      schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
      surface: input.surface,
      outcome: 'silent',
      provenance_envelope: TURN_CONTEXT_ENVELOPE,
      silence_reason: 'pull_only_client',
      access: {
        outcome: 'authorized',
        visibility_ceiling: visibilityCeiling,
        fail_closed: true,
        world_only_push_preserved: true,
      },
      coverage: {
        status: 'complete',
        empty_means_never_told: false,
        failures: [],
        freshness_as_of: input.nowIso ?? new Date().toISOString(),
      },
      budgets: {
        ...baseBudgets,
        used_added_tokens: 0,
        used_optional_associations: 0,
        elapsed_ms: Math.max(0, Date.now() - startedAt),
        timed_out_optional_work: false,
      },
      items: [],
      text_block: '',
    };
  }

  const effectiveAllowedSources = Array.isArray(input.allowedSources)
    ? input.allowedSources
    : (input.sourceId ? [input.sourceId] : []);
  const nowIso = input.nowIso ?? new Date().toISOString();
  const explicitFailures: BoundedMemoryCoverageFailure[] = [...(input.coverageFailures ?? [])];
  const hookRes = await collectHookAndProducerCandidates(
    input,
    effectiveAllowedSources,
    visibilityCeiling,
    baseBudgets.incremental_p95_latency_budget_ms,
  );
  if (hookRes.unauthorized) {
    return makeOpaqueUnknownResponse({ surface: input.surface, budgets: input.budgets });
  }
  const timedOutOptionalWork = hookRes.timedOutOptionalWork;
  const rawCandidates: BoundedMemoryItemV1[] = [
    ...hookRes.items,
    ...(input.extraItems ?? []),
    ...collectAdaptedCandidates(input, nowIso, push),
  ];
  explicitFailures.push(...hookRes.failures);

  const coverageSource = input.coverageSource ?? getRegisteredCoverageSignalSource();
  if (coverageSource && effectiveAllowedSources.length > 0) {
    const remaining = input.deadlineAtMs ? Math.min(100, input.deadlineAtMs - Date.now()) : 100;
    try {
      const raced = await raceBounded(
        () =>
          coverageSource({
            source_ids: effectiveAllowedSources,
            visibility_ceiling: visibilityCeiling,
            deadline_at_ms: input.deadlineAtMs,
          }),
        remaining,
      );
      if (raced.timedOut) {
        explicitFailures.push({
          code: 'deadline_exceeded',
          stage: 'coverage_probe',
          reason: 'timeout',
          observable: true,
          affects_completeness: true,
        });
      } else if (raced.value.length) {
        explicitFailures.push(...raced.value);
      }
    } catch (err) { // silent-read-ok: coverage probe errors degrade to observable coverage failure
      rethrowCapabilityRefusal(err);
      explicitFailures.push(mapErrorToCoverageFailure(err, 'coverage_probe'));
    }
  }

  const sanitizedCandidates: BoundedMemoryItemV1[] = [];
  let droppedMalformed = false;
  for (const candidate of rawCandidates) {
    let clean: BoundedMemoryItemV1 | null = null;
    try {
      clean = sanitizeBoundedMemoryItem(candidate, {
        visibilityCeiling,
        allowedSources: effectiveAllowedSources,
        floor: input.eligibility?.floor,
        includeQuarantined: input.includeQuarantined === true,
        project: typeof input.project === 'string' && input.project.trim() ? input.project.trim() : null,
      });
    } catch {
      droppedMalformed = true;
      continue;
    }
    if (clean) sanitizedCandidates.push(clean);
  }
  const rankedCandidates = sanitizedCandidates
    .map((item, idx) => ({ item, idx, rank: PRIORITY_RANK[item.selection_signals?.priority_class ?? 'general'] ?? 6 }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((x) => x.item);

  const authorizedCandidates: BoundedMemoryItemV1[] = [];
  const seenIds = new Set<string>();
  const seenDedupe = new Set<string>();
  for (const clean of rankedCandidates) {
    const dedupeKey = clean.selection_signals?.dedupe_key;
    if (seenIds.has(clean.id) || (dedupeKey && seenDedupe.has(dedupeKey))) continue;
    seenIds.add(clean.id);
    if (dedupeKey) seenDedupe.add(dedupeKey);
    authorizedCandidates.push(clean);
  }
  if (droppedMalformed) {
    explicitFailures.push({
      code: 'store_unavailable',
      stage: 'candidate_validation',
      reason: 'malformed_item',
      observable: true,
      affects_completeness: true,
    });
  }

  const { kept, textBlock, usedTokens, usedOptional, trimmedByBudget } = selectWithinBudgets(
    authorizedCandidates,
    baseBudgets,
  );

  if (trimmedByBudget) {
    explicitFailures.push({
      code: 'budget_trimmed',
      stage: 'bounded_memory_budget',
      reason: 'budget',
      observable: true,
      affects_completeness: true,
    });
  }

  const failures = collectCoverageFailures({
    degradedReason: input.degradedReason,
    degradedStages: input.degradedStages,
    retrievalCoverage: input.retrievalCoverage,
    explicitFailures,
    semanticRequested: input.semanticRequested,
    embeddingState: input.embeddingState,
  });

  const outcome = kept.length > 0 ? 'items' : failures.length > 0 ? 'degraded_empty' : 'silent';
  const silenceReason: BoundedMemorySilenceReason | null =
    outcome === 'silent'
      ? input.explicitOwnerRuleRemoval
        ? 'rule_removed_or_revoked'
        : 'no_authorized_candidates'
      : null;
  const coverageStatus = failures.length === 0 ? 'complete' : kept.length > 0 ? 'partial' : 'degraded';

  const response: BoundedMemoryResponseV1 = {
    schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
    surface: input.surface,
    outcome,
    provenance_envelope: TURN_CONTEXT_ENVELOPE,
    silence_reason: silenceReason,
    access: {
      outcome: 'authorized',
      visibility_ceiling: visibilityCeiling,
      fail_closed: true,
      world_only_push_preserved: push ? visibilityCeiling === 'world' : true,
    },
    coverage: {
      status: coverageStatus,
      empty_means_never_told: false,
      failures,
      freshness_as_of: nowIso,
    },
    budgets: {
      ...baseBudgets,
      used_added_tokens: usedTokens,
      used_optional_associations: usedOptional,
      elapsed_ms: Math.max(0, Date.now() - startedAt),
      timed_out_optional_work: timedOutOptionalWork,
    },
    items: kept,
    text_block: textBlock,
    receipt_hook: {
      ephemeral: true,
      stage: 'selected',
      selected_item_ids: kept.map((i) => i.id),
      authorized_candidate_count: authorizedCandidates.length,
    },
  };

  notifyReceiptObservers(input, response, authorizedCandidates.map((c) => c.id));
  return response;
}
