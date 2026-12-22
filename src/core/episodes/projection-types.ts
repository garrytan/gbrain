import type { EpisodeObservation, EpisodeOrigin, EpisodeStatus } from './types.ts';

export const MAX_TRAVERSAL_DEPTH = 8;
export const MAX_TRAVERSAL_VISITED = 1000;

export type EpisodeApplicabilityStatus = 'applicable' | 'expired' | 'unknown';

export type EpisodeVerificationState =
  | 'verified_independent'
  | 'contradicted'
  | 'reported'
  | 'unknown';

export type EpisodeRecurrenceClass =
  | 'none'
  | 'anchor'
  | 'prior'
  | 'later'
  | 'unordered';

export type EpisodeReconciliationStatus =
  | 'none'
  | 'reconciled'
  | 'conflict'
  | 'ambiguous';

export type EpisodeReasonEvidence = 'stated' | 'derived' | 'unknown';

export type EpisodeSkillEvidence =
  | 'none'
  | 'suggested'
  | 'read_only'
  | 'applied'
  | 'unverified'
  | 'unknown';

export type EpisodeEvidenceStatus = 'complete' | 'partial' | 'unknown';

export type EpisodeEvidenceEligibility =
  | 'eligible'
  | 'reverted'
  | 'disputed'
  | 'failed'
  | 'expired'
  | 'unverified';

export interface EpisodeVerifierInfo {
  event_id: string;
  principal: string;
  worker_id: string | null;
  verifier_id: string | null;
  verdict: 'supports' | 'contradicts' | 'unknown';
  independent: boolean;
  applicability: string | null;
  valid_until: string | null;
  applicability_status: EpisodeApplicabilityStatus;
}

export interface EpisodeMeasurementSummary {
  event_id: string;
  measurement: number;
  unit: string | null;
  variable: string | null;
}

export interface EpisodeOutcomeSummary {
  event_id: string;
  status: EpisodeStatus;
  attempt: number | null;
  reason: string | null;
  reason_evidence: EpisodeReasonEvidence;
}

export interface EpisodeExperimentGroup {
  experiment_id: string;
  attempt_event_ids: string[];
  objectives: string[];
  hypotheses: string[];
  alternatives: string[];
  setups: string[];
  controls: string[];
  variables: string[];
  measurements: EpisodeMeasurementSummary[];
  outcomes: EpisodeOutcomeSummary[];
  correction_event_ids: string[];
  verification_event_ids: string[];
  counterevidence_event_ids: string[];
  cited_event_ids: string[];
}

export interface EpisodeRecurrenceGroup {
  anchor_event_id: string;
  tuple_key: string | null;
  match_type: 'exact_tuple' | 'explicit_regression_edge' | 'both' | 'none';
  order_basis: 'commit_ancestry' | 'explicit_lineage' | 'serial_stream' | 'conflict' | 'unknown';
  order_conflict: boolean;
  prior_event_ids: string[];
  later_event_ids: string[];
  unordered_event_ids: string[];
  intermediate_event_ids: string[];
  explicit_edge_ids: string[];
  cited_event_ids: string[];
  context_changes: string[];
}

export interface EpisodeItem extends EpisodeObservation {
  cited_event_ids: string[];
  disputed: boolean;
  conflict: boolean;
  conflict_fields: string[];
  applicability_status: EpisodeApplicabilityStatus;
  applicability_conditions: string | null;
  applicability_valid_until: string | null;
  verification_state: EpisodeVerificationState;
  verified_by: EpisodeVerifierInfo[];
  supporting_event_ids: string[];
  contradicting_event_ids: string[];
  dispute_citations: string[];
  disputed_via_event_ids: string[];
  reverted: boolean;
  reverted_by_event_ids: string[];
  reversal_reasons: string[];
  evidence_eligibility: EpisodeEvidenceEligibility;
  has_missing_evidence: boolean;
  evidence_status: EpisodeEvidenceStatus;
  reason_evidence: EpisodeReasonEvidence;
  skill_evidence: EpisodeSkillEvidence;
  reconciliation_status: EpisodeReconciliationStatus;
  reconciled_event_ids: string[];
  reconciled_origins: EpisodeOrigin[];
  provisional_superseded: boolean;
  recurrence_class: EpisodeRecurrenceClass;
  recurrence_group: EpisodeRecurrenceGroup | null;
  experiment_group: EpisodeExperimentGroup | null;
  tree_depth: number | null;
  tree_truncated: boolean;
}

export interface EpisodeCompactItem {
  event_id: string;
  kind: EpisodeItem['kind'];
  status: EpisodeItem['status'];
  provenance: EpisodeItem['provenance'];
  occurred_at: string | null;
  run_id: string | null;
  domain: string | null;
  subject: string | null;
  tool: string | null;
  test_id?: string;
  error_code?: string;
  skill_id?: string;
  revision?: string;
  before_commit?: string;
  after_commit?: string;
  artifact_ref?: string;
  artifact_hash?: string;
  pr_number?: number;
  experiment_id?: string;
  reason?: string;
  applicability?: string;
  valid_until?: string;
  applicability_status: EpisodeApplicabilityStatus;
  counterexample?: string;
  voice_ref?: string;
  verification_state: EpisodeVerificationState;
  evidence_eligibility: EpisodeEvidenceEligibility;
  reverted?: boolean;
  reverted_by_event_ids?: string[];
  reversal_reasons?: string[];
  disputed: boolean;
  dispute_citations: string[];
  cited_event_ids: string[];
  target_id?: string;
  recurrence_group?: EpisodeRecurrenceGroup | null;
}

export interface EpisodeDisputeSummary {
  event_id: string;
  kind: EpisodeItem['kind'];
  status: EpisodeItem['status'];
  domain: string | null;
  subject: string | null;
  tool: string | null;
  test_id?: string;
  after_commit?: string;
  revision?: string;
  disputed: true;
  verification_state: EpisodeVerificationState;
  evidence_eligibility: EpisodeEvidenceEligibility;
  dispute_citations: string[];
  contradicting_event_ids: string[];
  cited_event_ids: string[];
  counterexample?: string;
}

export interface EpisodeExcludedCounts {
  failed: number;
  reverted: number;
  disputed: number;
  expired: number;
  unverified: number;
}

export interface EpisodeProjectionResult {
  items: EpisodeItem[];
  disputes: EpisodeDisputeSummary[];
  excluded_counts: EpisodeExcludedCounts;
  partial: boolean;
  gaps: Record<string, number>;
}
