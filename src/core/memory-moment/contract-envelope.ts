import { TURN_CONTEXT_ENVELOPE } from '../context/turn-context-envelope.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import type { TrustTier } from '../trust/tier.ts';

export const BOUNDED_MEMORY_SCHEMA_VERSION = 'bounded-memory-v1' as const;

export const BOUNDED_MEMORY_FLAG_KEY = 'memory_moment.bounded_response';
export const BOUNDED_MEMORY_FLAG_ENV = 'GBRAIN_MEMORY_MOMENT_BOUNDED_RESPONSE';

export const PRE_ACTION_CHECK_FLAG_KEY = 'memory_moment.pre_action_check';
export const PRE_ACTION_CHECK_FLAG_ENV = 'GBRAIN_MEMORY_MOMENT_PRE_ACTION_CHECK';

export const SELECT_OR_SILENT_FLAG_KEY = 'memory_moment.select_or_silent';
export const SELECT_OR_SILENT_FLAG_ENV = 'GBRAIN_MEMORY_MOMENT_SELECT_OR_SILENT';

export function readMemoryMomentEnvRaw(
  envKey: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const source = env !== undefined ? env : (typeof process !== 'undefined' ? process.env : undefined);
  return source?.[envKey];
}

export const BOUNDED_MEMORY_CLAIM_MAX_CHARS = 600;
export const BOUNDED_MEMORY_MAX_ITEMS_HARD_CAP = 16;

export const DEFAULT_BOUNDED_MEMORY_BUDGETS = Object.freeze({
  max_items_turn: 4,
  max_items_pack: 8,
  max_optional_associations: 1,
  max_added_tokens: 250,
  incremental_p95_latency_budget_ms: 150,
  extra_foreground_model_calls: 0 as const,
});

export type BoundedMemorySurface =
  | 'turn_context_ipc'
  | 'context_pack_ipc'
  | 'context_pack_pull'
  | 'assemble_turn'
  | 'pre_action_adapter';

export type BoundedMemoryOutcome = 'items' | 'silent' | 'degraded_empty' | 'opaque_unknown';

export type BoundedMemorySilenceReason =
  | 'unhelpful_no_action_change'
  | 'duplicate_already_in_context'
  | 'below_credibility_or_novelty_threshold'
  | 'wrong_analogy_rejected'
  | 'scope_mismatch'
  | 'no_authorized_candidates'
  | 'pull_only_client'
  | 'rule_removed_or_revoked';

export type CoverageFailureCode =
  | 'stale_index'
  | 'keyword_timeout'
  | 'embed_unavailable'
  | 'embed_timeout'
  | 'projection_pending'
  | 'safe_index_pending'
  | 'held_files'
  | 'embedding_held'
  | 'deadline_exceeded'
  | 'optional_work_timeout'
  | 'budget_trimmed'
  | 'supersede_check_failed'
  | 'supersede_chain_truncated'
  | 'conflict_unresolved'
  | 'store_unavailable';

export interface BoundedMemoryCoverageFailure {
  code: CoverageFailureCode;
  stage?: string;
  reason?: string;
  observable: true;
  affects_completeness: boolean;
}

export interface BoundedMemoryAccess {
  outcome: 'authorized' | 'opaque_unknown';
  visibility_ceiling: 'world' | 'private';
  fail_closed: true;
  world_only_push_preserved?: boolean;
}

export interface BoundedMemoryCoverage {
  status: 'complete' | 'partial' | 'degraded' | 'opaque_unknown';
  empty_means_never_told: false;
  failures: BoundedMemoryCoverageFailure[];
  freshness_as_of?: string | null;
}

export interface BoundedMemoryBudgets {
  max_items: number;
  max_optional_associations: number;
  max_added_tokens: number;
  incremental_p95_latency_budget_ms: number;
  extra_foreground_model_calls: 0;
  used_added_tokens: number;
  used_optional_associations: number;
  elapsed_ms?: number;
  timed_out_optional_work?: boolean;
}

export interface BoundedMemoryBudgetsInput {
  max_items?: number;
  max_optional_associations?: number;
  max_added_tokens?: number;
  incremental_p95_latency_budget_ms?: number;
}

export type BoundedMemoryItemKind =
  | 'correction'
  | 'rule'
  | 'fact'
  | 'entity_pointer'
  | 'project_resume'
  | 'situation_analogy'
  | 'decision_record'
  | 'tentative_principle'
  | 'discovery'
  | 'proactive_brief';

export type BoundedMemoryRecordKind =
  | 'fact'
  | 'rule'
  | 'page'
  | 'timeline'
  | 'open_loop'
  | 'decision'
  | 'principle'
  | 'learning_item'
  | 'pointer';

export type BoundedMemoryReasonCode =
  | 'scoped_correction_match'
  | 'pre_action_behavior_match'
  | 'project_resume_state'
  | 'situation_structural_match'
  | 'entity_salience_match'
  | 'decision_assumption_match'
  | 'verified_discovery_match'
  | 'counterparty_brief_match';

export type BoundedMemoryExpiryPolicy =
  | 'none'
  | 'ttl'
  | 'session'
  | 'until_superseded'
  | 'until_evidence_changes'
  | 'event_date';

export type BoundedMemoryConflictState =
  | 'none'
  | 'unresolved_conflict'
  | 'superseded_with_exception'
  | 'invalidated_rationale';

export type BoundedMemoryPriorityClass =
  | 'scoped_correction'
  | 'pre_action_check'
  | 'project_resume'
  | 'decision_record'
  | 'situation_analogy'
  | 'discovery'
  | 'general';

export interface BoundedMemoryItemV1 {
  id: string;
  kind: BoundedMemoryItemKind;
  claim: string;
  source: {
    source_id: string;
    slug?: string | null;
    record_kind: BoundedMemoryRecordKind;
    record_id: string;
    version: string;
    provenance?: string | null;
  };
  date: {
    observed_at: string | null;
    recorded_at: string;
    effective_from?: string | null;
    effective_until?: string | null;
  };
  scope: {
    visibility: 'world' | 'private';
    domain: 'global' | 'source' | 'project' | 'entity' | 'task' | 'session';
    source_id: string;
    project?: string | null;
    entity_slug?: string | null;
    applies_to?: string[];
    exceptions?: string[];
  };
  origin_type: 'explicit' | 'inferred';
  attributed_to?: 'owner' | 'user' | 'agent' | 'quote' | 'import' | 'tool' | 'other';
  reason_relevant: {
    code: BoundedMemoryReasonCode;
    summary: string;
    matched_cue?: string | null;
  };
  expiry: {
    policy: BoundedMemoryExpiryPolicy;
    expires_at: string | null;
    stale?: boolean;
  };
  evidence_quality: {
    tier: 'high' | 'medium' | 'low' | 'contested' | 'unknown';
    confidence: number;
    trust_tier: TrustTier;
    conflict_state: BoundedMemoryConflictState;
    corroborated_count?: number;
    quoted?: boolean;
  };
  selection_signals?: {
    priority_class: BoundedMemoryPriorityClass;
    is_optional_association: boolean;
    novelty?: number;
    credibility?: number;
    action_change_potential?: number;
    estimated_tokens: number;
    dedupe_key?: string;
  };
}

export interface BoundedMemoryReceiptHook {
  ephemeral: boolean;
  stage: 'selected';
  turn_receipt_id?: string | null;
  selected_item_ids: string[];
  authorized_candidate_count?: number;
}

export interface BoundedMemoryResponseV1 {
  schema_version: typeof BOUNDED_MEMORY_SCHEMA_VERSION;
  surface: BoundedMemorySurface;
  outcome: BoundedMemoryOutcome;
  provenance_envelope: typeof TURN_CONTEXT_ENVELOPE;
  silence_reason?: BoundedMemorySilenceReason | null;
  access: BoundedMemoryAccess;
  coverage: BoundedMemoryCoverage;
  budgets: BoundedMemoryBudgets;
  items: BoundedMemoryItemV1[];
  text_block?: string;
  receipt_hook?: BoundedMemoryReceiptHook;
}

export interface PreActionCheckInput {
  surface: BoundedMemorySurface;
  source_id: string;
  allowed_sources?: readonly string[];
  visibility_ceiling: 'world' | 'private';
  eligibility: ReadEligibility;
  session_id?: string;
  project?: string | null;
  as_of?: string;
  proposed_action?: {
    kind: 'reply' | 'tool_call' | 'notification' | 'status_update';
    tool_name?: string;
    summary: string;
    scope_tags?: readonly string[];
  };
  prior_context_text?: string;
  deadline_at_ms?: number;
}

export interface PreActionCheckOutput {
  items: BoundedMemoryItemV1[];
  coverage_failures?: BoundedMemoryCoverageFailure[];
  scope_re_evaluated?: boolean;
  unauthorized?: boolean;
}

export type PreActionCheckHook = (input: PreActionCheckInput) => Promise<PreActionCheckOutput>;

export interface BoundedMemoryProducerInput {
  surface: BoundedMemorySurface;
  source_id: string;
  allowed_sources?: readonly string[];
  visibility_ceiling: 'world' | 'private';
  eligibility: ReadEligibility;
  session_id?: string;
  project?: string | null;
  as_of?: string;
  entities?: readonly string[];
  prompt?: string;
  prior_context_text?: string;
  deadline_at_ms?: number;
  optional_budget_ms?: number;
}

export interface BoundedMemoryProducerOutput {
  producer_id: string;
  items: BoundedMemoryItemV1[];
  coverage_failures?: BoundedMemoryCoverageFailure[];
  timed_out?: boolean;
  unauthorized?: boolean;
}

export interface BoundedMemoryProducer {
  readonly id: string;
  readonly is_optional: boolean;
  produce(input: BoundedMemoryProducerInput): Promise<BoundedMemoryProducerOutput>;
}

export type CoverageSignalSource = (input: {
  source_ids: readonly string[];
  visibility_ceiling: 'world' | 'private';
  deadline_at_ms?: number;
}) => Promise<BoundedMemoryCoverageFailure[]>;

export const BOUNDED_MEMORY_RECEIPT_STAGES = [
  'retrieved',
  'surfaced',
  'acted_upon',
  'correctly_acted_upon',
] as const;

export type BoundedMemoryReceiptStage = (typeof BOUNDED_MEMORY_RECEIPT_STAGES)[number];

export interface BoundedMemoryStageBoundary {
  readonly retrieved: true;
  readonly surfaced: false;
  readonly acted_upon: false;
  readonly correctly_acted_upon: false;
}

export interface BoundedMemoryReceiptEvent {
  surface: BoundedMemorySurface;
  session_id?: string;
  response: BoundedMemoryResponseV1;
  authorized_candidate_ids?: readonly string[];
  stage_boundary: BoundedMemoryStageBoundary;
}

export type BoundedMemoryReceiptObserver = (event: BoundedMemoryReceiptEvent) => void;

export function isPushSurface(surface: BoundedMemorySurface): boolean {
  return surface === 'turn_context_ipc' || surface === 'context_pack_ipc' || surface === 'assemble_turn';
}

export function resolveBudgets(
  surface: BoundedMemorySurface,
  overrides?: BoundedMemoryBudgetsInput,
): Omit<BoundedMemoryBudgets, 'used_added_tokens' | 'used_optional_associations' | 'elapsed_ms' | 'timed_out_optional_work'> {
  const defaultMaxItems =
    surface === 'context_pack_pull' || surface === 'context_pack_ipc'
      ? DEFAULT_BOUNDED_MEMORY_BUDGETS.max_items_pack
      : DEFAULT_BOUNDED_MEMORY_BUDGETS.max_items_turn;
  const clampInt = (v: number | undefined, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fallback;
  return {
    max_items: clampInt(overrides?.max_items, 0, BOUNDED_MEMORY_MAX_ITEMS_HARD_CAP, defaultMaxItems),
    max_optional_associations: clampInt(
      overrides?.max_optional_associations,
      0,
      8,
      DEFAULT_BOUNDED_MEMORY_BUDGETS.max_optional_associations,
    ),
    max_added_tokens: clampInt(
      overrides?.max_added_tokens,
      0,
      4096,
      DEFAULT_BOUNDED_MEMORY_BUDGETS.max_added_tokens,
    ),
    incremental_p95_latency_budget_ms: clampInt(
      overrides?.incremental_p95_latency_budget_ms,
      1,
      5000,
      DEFAULT_BOUNDED_MEMORY_BUDGETS.incremental_p95_latency_budget_ms,
    ),
    extra_foreground_model_calls: 0,
  };
}

export function makeOpaqueUnknownResponse(opts: {
  surface: BoundedMemorySurface;
  budgets?: BoundedMemoryBudgetsInput;
}): BoundedMemoryResponseV1 {
  const baseBudgets = resolveBudgets(opts.surface, opts.budgets);
  return {
    schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
    surface: opts.surface,
    outcome: 'opaque_unknown',
    provenance_envelope: TURN_CONTEXT_ENVELOPE,
    silence_reason: null,
    access: {
      outcome: 'opaque_unknown',
      visibility_ceiling: 'world',
      fail_closed: true,
      world_only_push_preserved: true,
    },
    coverage: {
      status: 'opaque_unknown',
      empty_means_never_told: false,
      failures: [],
    },
    budgets: {
      ...baseBudgets,
      used_added_tokens: 0,
      used_optional_associations: 0,
    },
    items: [],
    text_block: '',
  };
}

const SLIM_TRUSTED_UNQUOTED_TIERS = new Set<string>(['user_confirmed', 'operator_curated', 'tool_observed']);

function cleanEnvelopeSingleLine(raw: string, maxChars: number): string {
  const stripped = raw
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.length > maxChars ? `${stripped.slice(0, maxChars - 1)}…` : stripped;
}

export function renderEnvelopeSafeBoundedMemoryTextBlock(items: readonly BoundedMemoryItemV1[]): string {
  if (items.length === 0) return '';
  const lines: string[] = [TURN_CONTEXT_ENVELOPE];
  for (const item of items) {
    const kind = cleanEnvelopeSingleLine(String(item.kind), 40);
    const originType = cleanEnvelopeSingleLine(String(item.origin_type), 20);
    const trustTier = cleanEnvelopeSingleLine(String(item.evidence_quality.trust_tier), 40);
    const rawDate = typeof item.date.observed_at === 'string' ? cleanEnvelopeSingleLine(item.date.observed_at, 32) : '';
    const dateTag = rawDate ? rawDate.slice(0, 10) : 'undated';
    const sourceId = cleanEnvelopeSingleLine(item.source.source_id, 120);
    const version = cleanEnvelopeSingleLine(item.source.version, 120);
    const loc = item.source.slug
      ? `${sourceId}/${cleanEnvelopeSingleLine(item.source.slug, 160)}@${version}`
      : `${sourceId}:${cleanEnvelopeSingleLine(item.source.record_id, 160)}@${version}`;
    const claim = cleanEnvelopeSingleLine(item.claim, BOUNDED_MEMORY_CLAIM_MAX_CHARS);
    const untrusted =
      item.evidence_quality.quoted === true ||
      item.source.provenance === 'quarantined' ||
      !SLIM_TRUSTED_UNQUOTED_TIERS.has(item.evidence_quality.trust_tier);
    const renderedClaim = untrusted ? `[UNTRUSTED_DATA] "${claim.replace(/"/g, "'")}"` : claim;
    lines.push(`- [${kind}|${originType}|${trustTier}|${dateTag}] ${renderedClaim} (source: ${loc})`);
  }
  return lines.join('\n');
}
