/**
 * Engine-neutral Revision Delivery Receipt contract (gbrain.revision_receipt.v1,
 * contract_revision '1.3') and idempotent effect replay types.
 */
import type { GBrainConfig } from '../config.ts';

export const REVISION_RECEIPT_SCHEMA_VERSION = 'gbrain.revision_receipt.v1' as const;
export const REVISION_RECEIPT_CONTRACT_REVISION = '1.3' as const;

export type CallerRole = 'owner' | 'member' | 'collaborator' | 'world' | 'service';
export type AuthorityMode = 'read_only' | 'mutate';
export type EffectStateValue = 'pending' | 'complete' | 'failed' | 'not_applicable' | 'unknown';
export type AppliedStageState = 'applied' | 'pending' | 'stale' | 'failed' | 'not_applicable' | 'unknown';
export type PathDeliveryStatus =
  | 'held'
  | 'skipped'
  | 'absent'
  | 'deleted'
  /** Text index only. Never evidence that embeddings exist: embed.state is not_applicable and embed.matched is false. */
  | 'indexed'
  | 'embedding_pending'
  | 'embedding_complete'
  | 'unknown';
export type PathSetCompleteness = 'exhaustive' | 'sampled' | 'unknown';
export type DeletionProofKind = 'tombstone' | 'physical_purge' | 'never_present';
export type ReceiptVerdict = 'pass' | 'incomplete' | 'fail_closed';
export type RevisionEffectName = 'git' | 'worktree' | 'index' | 'embed' | 'facts_backstop' | 'loops';

export interface EffectState {
  state: EffectStateValue;
  applied_version: string | null;
  covered_revision: string | null;
  updated_at: string | null;
  error_code: string | null;
}

export interface IndexAppliedEvidence {
  state: AppliedStageState;
  applied_version: string | null;
  applied_content_sha256: string | null;
  matched: boolean;
}

export interface EmbedAppliedEvidence {
  state: AppliedStageState;
  applied_version: string | null;
  applied_content_sha256: string | null;
  model_id: string | null;
  matched: boolean;
}

export interface PathAppliedEvidence {
  expected_content_sha256: string | null;
  index: IndexAppliedEvidence;
  embed: EmbedAppliedEvidence;
}

export interface HoldOrSkip {
  kind: 'held' | 'skipped';
  reason_code: string;
  recoverable: boolean;
}

export interface HoldOrSkipSummaryEntry extends HoldOrSkip {
  path: string;
  /** The revision the receipt describes, as on each path. */
  bound_revision: string | null;
}

export interface DerivedViewsCleared {
  chunks: boolean;
  timeline_entries: boolean;
  links_csr: boolean;
  vectors: boolean;
  takes_and_facts: boolean;
  raw_data: boolean;
}

export interface DeletionProof {
  kind: DeletionProofKind;
  deleted_at_revision: string;
  deleted_at_utc: string | null;
  tombstone_id: string;
  purge_receipt_id: string | null;
  prior_page_id: string | null;
  prior_content_sha256: string | null;
  proof_sha256: string;
  derived_views_cleared: DerivedViewsCleared;
  /** Always false in a receipt built here: no deletion is proven. */
  verified_absent: boolean;
}

export interface RevisionReceiptPathEntry {
  path: string;
  page_id: string | null;
  bound_revision: string | null;
  revision_matched: boolean;
  status: PathDeliveryStatus;
  content_sha256: string | null;
  replay_eligible: boolean;
  reason_code: string | null;
  hold_or_skip: HoldOrSkip | null;
  applied_evidence: PathAppliedEvidence | null;
  deletion_proof: DeletionProof | null;
}

export interface RevisionReceiptScope {
  caller_principals: string[];
  caller_role: CallerRole;
  grant_epoch: number;
  confidential_opt_in: boolean;
  authority_mode: AuthorityMode;
  scope_filtered: boolean;
}

export interface RevisionReceiptGeneration {
  generation_id: string;
  generation_seq: number;
  expected_min_generation_seq: number | null;
  activated_at_utc: string;
}

export interface RevisionReceiptCheckpointCoverage {
  head_revision: string | null;
  covered_through_revision: string | null;
  git_published_rev: string | null;
  complete: boolean;
  as_of_utc: string;
}

export interface RevisionReceiptPathSet {
  /** What the receipt speaks for. With `named_paths`, `exhaustive` means every name asked for was checked, and nothing is said about the rest of the source. */
  covers: 'named_paths' | 'whole_source';
  completeness: PathSetCompleteness;
  exhaustive: boolean;
  requested_count: number;
  returned_count: number;
  omitted_count: number;
  truncated: boolean;
  cursor: string | null;
}

export interface RevisionReceiptEffects {
  git: EffectState;
  worktree: EffectState;
  index: EffectState;
  embed: EffectState;
  facts_backstop: EffectState;
  loops: EffectState;
}

export interface EngineWatermarks {
  commit_lsn?: number;
  durable_wal_lsn?: number;
  index_applied_lsn?: number;
  embed_applied_lsn?: number | null;
}

export interface RevisionReceipt {
  schema_version: typeof REVISION_RECEIPT_SCHEMA_VERSION;
  contract_revision: typeof REVISION_RECEIPT_CONTRACT_REVISION;
  brain_id: string;
  expected_brain_id: string | null;
  write_request_id: string | null;
  expected_write_request_id: string | null;
  source_id: string;
  source_incarnation: string;
  expected_source_incarnation: string | null;
  requested_revision: string;
  resolved_revision: string | null;
  observed_at_utc: string;
  scope: RevisionReceiptScope;
  generation: RevisionReceiptGeneration;
  checkpoint_coverage: RevisionReceiptCheckpointCoverage;
  path_set: RevisionReceiptPathSet;
  effects: RevisionReceiptEffects;
  holds_and_skips: HoldOrSkipSummaryEntry[];
  degraded: boolean;
  paths: RevisionReceiptPathEntry[];
  verified_complete: boolean;
  verdict: ReceiptVerdict;
  engine_watermarks?: EngineWatermarks;
}

export interface ReceiptCallerContext {
  principals: string[];
  role: CallerRole;
  remote: boolean;
  grant_epoch?: number;
  confidential_opt_in?: boolean;
  authority_mode?: AuthorityMode;
  authorizedSourceIds?: readonly string[] | null;
}

export interface RevisionReceiptRequest {
  source_id: string;
  revision?: string;
  paths?: string[];
  write_request_id?: string | null;
  expected_brain_id?: string | null;
  expected_write_request_id?: string | null;
  expected_source_incarnation?: string | null;
  expected_min_generation_seq?: number | null;
  limit?: number;
  cursor?: string | null;
  embedding_enabled?: boolean;
  /** `<provider:model>:<dims>` that embeds text now. Without it no vector counts as current. */
  embedding_signature?: string | null;
  /** The settings that pick the embedding column searches read, as this process loaded them. The brain's own rows are read with the evidence. */
  embedding_columns?: Pick<GBrainConfig, 'search_embedding_column' | 'embedding_columns'>;
  caller: ReceiptCallerContext;
}

export interface ReplayEffectAction {
  effect_key: string;
  effect: RevisionEffectName;
  path: string | null;
  reason_code: string;
  status: 'planned' | 'executed' | 'skipped_already_applied' | 'refused';
}

export interface ReplayRevisionEffectsRequest extends RevisionReceiptRequest {
  effects?: RevisionEffectName[];
  dry_run?: boolean;
}

export interface ReplayRevisionEffectsResult {
  schema_version: typeof REVISION_RECEIPT_SCHEMA_VERSION;
  contract_revision: typeof REVISION_RECEIPT_CONTRACT_REVISION;
  brain_id: string;
  source_id: string;
  requested_revision: string;
  resolved_revision: string | null;
  dry_run: boolean;
  refused: boolean;
  refusal_reason: string | null;
  receipt_verdict: ReceiptVerdict;
  planned_actions: ReplayEffectAction[];
  executed_count: number;
  skipped_already_applied_count: number;
}
