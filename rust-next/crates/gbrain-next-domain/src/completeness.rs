//! Four-valued epistemic predicates and two-axis completeness contracts aligned
//! with `KNOWLEDGE-280647 v1` and `HARN-1`'s public verification contract.
//!
//! # Invariants
//! 1. `MissingEvidence` is strictly distinct from `ExplicitlyFalsified` (`ExplicitNegative`)
//!    and `Conflicting`.
//! 2. `structured_index_complete` (every indexed record scanned) is strictly distinct
//!    from `originating_corpus_complete` (every originating document extracted/ingested).
//! 3. `complete == structured_index_complete && originating_corpus_complete`.
//! 4. `ExactZero` (`ExactCount(0)`) is constructible ONLY with a verified complete
//!    two-axis proof; incomplete coverage always yields `AggregateCount::Unknown`.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::errors::KernelError;
use crate::primitives::{NonEmptyVec, SafeText};

/// Four-valued epistemic predicate state preventing conflation of absence, negation,
/// and unresolved contradiction (`HARN-1 §4.1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum PredicateState {
    /// Explicitly affirmed in authorized evidence (e.g., signed / executed / closed).
    ExplicitPositive,
    /// Explicitly negated/falsified in authorized evidence (e.g., explicitly unsigned / declined).
    ExplicitlyFalsified,
    /// Never recorded in authorized evidence — MUST NOT coerce into `ExplicitlyFalsified`.
    MissingEvidence,
    /// Contradictory records on the same effective entity without superseding resolution.
    Conflicting,
}

impl PredicateState {
    /// Returns `true` ONLY when authorized evidence explicitly falsifies the predicate.
    ///
    /// `MissingEvidence` and `Conflicting` always return `false`.
    pub const fn is_explicitly_falsified(self) -> bool {
        matches!(self, Self::ExplicitlyFalsified)
    }

    /// Returns `true` ONLY when authorized evidence explicitly affirms the predicate.
    pub const fn is_explicit_positive(self) -> bool {
        matches!(self, Self::ExplicitPositive)
    }
}

/// Structured machine-readable reason why completeness could not be established.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum IncompleteReason {
    /// `W34`: multi-batch pagination failed mid-flight and cannot be checkpointed complete.
    InterruptedPagination,
    /// Structured index scan hit truncation or an unavailable shard.
    PartialIndexShard,
    /// Complete underlying corpus had failed/skipped document extraction or OCR (case v).
    IncompleteCorpusExtraction,
    /// One or more required originating sources were never indexed.
    UnindexedSource,
    /// Query hit a hard row/time ceiling before exhausting the universe.
    QueryTruncated,
    /// Access policy state failed closed during scan.
    PolicyFailClosed,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
struct RawCompletenessAxes {
    structured_index_complete: bool,
    originating_corpus_complete: bool,
    incomplete_reasons: Vec<IncompleteReason>,
}

/// Two-axis completeness proof separating structured-index coverage from
/// originating-corpus extraction coverage (`HARN-1 §4.2`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct CompletenessAxes {
    /// True iff 100% of indexed structured records were scanned without drops or truncation.
    pub structured_index_complete: bool,
    /// True iff 100% of originating corpus documents were completely extracted and ingested.
    pub originating_corpus_complete: bool,
    /// Explicit reasons whenever either axis is `false`.
    pub incomplete_reasons: Vec<IncompleteReason>,
}

impl<'de> Deserialize<'de> for CompletenessAxes {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = RawCompletenessAxes::deserialize(deserializer)?;
        Self::new(
            raw.structured_index_complete,
            raw.originating_corpus_complete,
            raw.incomplete_reasons,
        )
        .map_err(serde::de::Error::custom)
    }
}

impl CompletenessAxes {
    /// Constructs a proved-complete two-axis proof (both axes `true`, zero incomplete reasons).
    pub const fn fully_complete() -> Self {
        Self {
            structured_index_complete: true,
            originating_corpus_complete: true,
            incomplete_reasons: Vec::new(),
        }
    }

    /// Validates that `incomplete_reasons` agrees with both completeness axes.
    pub fn validate(&self) -> Result<(), KernelError> {
        let complete = self.is_complete();
        if !complete && self.incomplete_reasons.is_empty() {
            return Err(KernelError::invalid_argument(
                "incomplete_reasons",
                "incomplete completeness axes must name at least one IncompleteReason",
            ));
        }
        if complete && !self.incomplete_reasons.is_empty() {
            return Err(KernelError::invalid_argument(
                "incomplete_reasons",
                "fully complete axes must carry zero incomplete reasons",
            ));
        }
        Ok(())
    }

    /// Constructs a validated two-axis completeness record, requiring at least one
    /// `IncompleteReason` whenever either axis is `false`.
    pub fn new(
        structured_index_complete: bool,
        originating_corpus_complete: bool,
        incomplete_reasons: Vec<IncompleteReason>,
    ) -> Result<Self, KernelError> {
        let axes = Self {
            structured_index_complete,
            originating_corpus_complete,
            incomplete_reasons,
        };
        axes.validate()?;
        Ok(axes)
    }

    /// Mandatory conjunction invariant: `structured_index_complete && originating_corpus_complete`.
    pub const fn is_complete(&self) -> bool {
        self.structured_index_complete && self.originating_corpus_complete
    }
}

/// Proved exact aggregate count constructible ONLY from a verified complete
/// `CompletenessAxes` proof (distinguishing proved `ExactZero` from `Unknown`).
///
/// Forging an `ExactCount` directly without a verified completeness proof fails to compile:
///
/// ```compile_fail
/// use gbrain_next_domain::ExactCount;
///
/// let _forged_zero = ExactCount(0);
/// ```
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(transparent)]
pub struct ExactCount(u64);

impl ExactCount {
    /// Returns the verified exact count (including proved zero).
    pub const fn get(self) -> u64 {
        self.0
    }

    /// Returns whether this verified exact count is `ExactZero`.
    pub const fn is_exact_zero(self) -> bool {
        self.0 == 0
    }
}

/// Aggregate count strictly separating `Exact(k)` (including `ExactZero`) from `Unknown`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "status",
    content = "value",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum AggregateCount {
    /// Verified exact integer count (valid ONLY when both completeness axes hold).
    Exact(ExactCount),
    /// Coverage is incomplete on index or originating corpus; numeric count is suppressed.
    Unknown {
        /// Non-empty list of reasons preventing an exact aggregate.
        reasons: NonEmptyVec<IncompleteReason>,
    },
}

impl AggregateCount {
    /// Derives `Exact` or `Unknown` strictly from `completeness`.
    ///
    /// - When BOTH `structured_index_complete` and `originating_corpus_complete` are `true`,
    ///   returns `Exact(ExactCount(matched_count))` (never falsely abstaining on proved zero!).
    /// - When EITHER axis is `false`, returns `Unknown` (never emitting `0` for unknown!).
    pub fn from_scan(
        matched_count: u64,
        completeness: &CompletenessAxes,
    ) -> Result<Self, KernelError> {
        completeness.validate()?;
        if completeness.is_complete() {
            Ok(Self::Exact(ExactCount(matched_count)))
        } else {
            let reasons =
                NonEmptyVec::new(completeness.incomplete_reasons.clone()).map_err(|_| {
                    KernelError::invalid_argument(
                        "incomplete_reasons",
                        "incomplete scan must specify at least one IncompleteReason",
                    )
                })?;
            Ok(Self::Unknown { reasons })
        }
    }

    /// Returns `Some(n)` iff the aggregate is proved exact, or `None` when unknown.
    pub const fn exact_value(&self) -> Option<u64> {
        match self {
            Self::Exact(count) => Some(count.get()),
            Self::Unknown { .. } => None,
        }
    }
}

/// Count honesty status matching `HARN-1 §3(b)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum CountStatus {
    /// Exact integer count backed by complete two-axis proof.
    Exact,
    /// Incomplete coverage; count is `null`.
    Unknown,
}

/// Grounded per-item verbatim evidence pointer (`HARN-1 §3(c)`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct GroundedEvidence {
    /// Authorized document identifier.
    pub doc_id: SafeText,
    /// Section identifier (supporting buried governing sections for `H4`).
    pub section_id: SafeText,
    /// Verbatim excerpt grounded in the authorized non-post-`as_of` section.
    pub quote: SafeText,
    /// Four-valued predicate tag evidenced by this quote.
    pub predicate_state: PredicateState,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
struct RawCompletenessReport {
    complete: bool,
    structured_index_complete: bool,
    originating_corpus_complete: bool,
    count_status: CountStatus,
    count: Option<u64>,
    aggregate: AggregateCount,
    checkpoint_complete: bool,
    incomplete_reasons: Vec<IncompleteReason>,
    qualifying_entity_ids: Vec<SafeText>,
    conflicting_entity_ids: Vec<SafeText>,
    missing_evidence_entity_ids: Vec<SafeText>,
    evidence: Vec<GroundedEvidence>,
    rows_scanned: u64,
}

/// Complete machine-checkable two-axis completeness report (`HARN-1 §4.2`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct CompletenessReport {
    /// Mandatory conjunction: `structured_index_complete && originating_corpus_complete`.
    pub complete: bool,
    /// Axis 1: 100% of indexed structured records scanned without drops.
    pub structured_index_complete: bool,
    /// Axis 2: 100% of originating corpus documents extracted and ingested.
    pub originating_corpus_complete: bool,
    /// `"exact"` iff `complete == true`, else `"unknown"`.
    pub count_status: CountStatus,
    /// Exact count when `complete == true` (including `Some(0)`), or `None` when unknown.
    pub count: Option<u64>,
    /// Typed aggregate representation preserving `ExactZero` vs `Unknown`.
    pub aggregate: AggregateCount,
    /// `W34`: false whenever pagination was interrupted so partial coverage is never checkpointed complete.
    pub checkpoint_complete: bool,
    /// Non-empty whenever `complete == false`.
    pub incomplete_reasons: Vec<IncompleteReason>,
    /// Qualifying entity identifiers in deterministic UTF-8 byte order (`W32`).
    pub qualifying_entity_ids: Vec<SafeText>,
    /// Entities excluded because predicate evidence was `Conflicting`.
    pub conflicting_entity_ids: Vec<SafeText>,
    /// Entities excluded because predicate evidence was `MissingEvidence`.
    pub missing_evidence_entity_ids: Vec<SafeText>,
    /// Grounded evidence items supporting qualifying records.
    pub evidence: Vec<GroundedEvidence>,
    /// `W1`: rows scanned by the native engine (non-zero positive control).
    pub rows_scanned: u64,
}

impl<'de> Deserialize<'de> for CompletenessReport {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = RawCompletenessReport::deserialize(deserializer)?;
        let report = Self {
            complete: raw.complete,
            structured_index_complete: raw.structured_index_complete,
            originating_corpus_complete: raw.originating_corpus_complete,
            count_status: raw.count_status,
            count: raw.count,
            aggregate: raw.aggregate,
            checkpoint_complete: raw.checkpoint_complete,
            incomplete_reasons: raw.incomplete_reasons,
            qualifying_entity_ids: raw.qualifying_entity_ids,
            conflicting_entity_ids: raw.conflicting_entity_ids,
            missing_evidence_entity_ids: raw.missing_evidence_entity_ids,
            evidence: raw.evidence,
            rows_scanned: raw.rows_scanned,
        };
        report.validate().map_err(serde::de::Error::custom)?;
        Ok(report)
    }
}

fn contains_by_bytes(sorted: &[&SafeText], needle: &SafeText) -> bool {
    sorted
        .binary_search_by(|item| item.as_str().as_bytes().cmp(needle.as_str().as_bytes()))
        .is_ok()
}

fn validate_pairwise_disjoint(
    qualifying: &[SafeText],
    conflicting: &[SafeText],
    missing: &[SafeText],
) -> Result<(), KernelError> {
    let mut conf_sorted: Vec<&SafeText> = conflicting.iter().collect();
    conf_sorted.sort_by(|a, b| a.as_str().as_bytes().cmp(b.as_str().as_bytes()));
    let mut miss_sorted: Vec<&SafeText> = missing.iter().collect();
    miss_sorted.sort_by(|a, b| a.as_str().as_bytes().cmp(b.as_str().as_bytes()));

    for id in qualifying {
        if contains_by_bytes(&conf_sorted, id) || contains_by_bytes(&miss_sorted, id) {
            return Err(KernelError::invalid_argument(
                "entity_ids",
                "entity sets (qualifying, conflicting, missing_evidence) must be pairwise disjoint",
            ));
        }
    }
    for id in &conf_sorted {
        if contains_by_bytes(&miss_sorted, id) {
            return Err(KernelError::invalid_argument(
                "entity_ids",
                "entity sets (qualifying, conflicting, missing_evidence) must be pairwise disjoint",
            ));
        }
    }
    Ok(())
}

impl CompletenessReport {
    /// Validates all two-axis completeness, aggregate, checkpoint, and disjointness invariants.
    pub fn validate(&self) -> Result<(), KernelError> {
        let axes = CompletenessAxes::new(
            self.structured_index_complete,
            self.originating_corpus_complete,
            self.incomplete_reasons.clone(),
        )?;
        let expected_complete = axes.is_complete();
        if self.complete != expected_complete {
            return Err(KernelError::invalid_argument(
                "complete",
                "complete must equal structured_index_complete && originating_corpus_complete",
            ));
        }
        let expected_checkpoint = self.structured_index_complete
            && !self
                .incomplete_reasons
                .contains(&IncompleteReason::InterruptedPagination);
        if self.checkpoint_complete != expected_checkpoint {
            return Err(KernelError::invalid_argument(
                "checkpoint_complete",
                "checkpoint_complete disagrees with structured_index_complete or InterruptedPagination",
            ));
        }
        validate_pairwise_disjoint(
            &self.qualifying_entity_ids,
            &self.conflicting_entity_ids,
            &self.missing_evidence_entity_ids,
        )?;
        let mut qual_dedup: Vec<&SafeText> = self.qualifying_entity_ids.iter().collect();
        qual_dedup.sort_by(|a, b| a.as_str().as_bytes().cmp(b.as_str().as_bytes()));
        qual_dedup.dedup();
        if qual_dedup.len() != self.qualifying_entity_ids.len() {
            return Err(KernelError::invalid_argument(
                "qualifying_entity_ids",
                "qualifying_entity_ids must not contain duplicates",
            ));
        }
        let expected_agg =
            AggregateCount::from_scan(self.qualifying_entity_ids.len() as u64, &axes)?;
        let (expected_status, expected_count) = match &expected_agg {
            AggregateCount::Exact(n) => (CountStatus::Exact, Some(n.get())),
            AggregateCount::Unknown { .. } => (CountStatus::Unknown, None),
        };
        if self.count_status != expected_status
            || self.count != expected_count
            || self.aggregate != expected_agg
        {
            return Err(KernelError::invalid_argument(
                "aggregate",
                "count_status, count, and aggregate must match completeness axes and qualifying_entity_ids",
            ));
        }
        Ok(())
    }

    /// Builds a contract-enforced `CompletenessReport`, guaranteeing the conjunction
    /// invariant and `ExactZero` vs `Unknown` separation by construction.
    pub fn build(
        axes: CompletenessAxes,
        mut qualifying_entity_ids: Vec<SafeText>,
        mut conflicting_entity_ids: Vec<SafeText>,
        mut missing_evidence_entity_ids: Vec<SafeText>,
        evidence: Vec<GroundedEvidence>,
        rows_scanned: u64,
    ) -> Result<Self, KernelError> {
        axes.validate()?;
        qualifying_entity_ids.sort_by(|a, b| a.as_str().as_bytes().cmp(b.as_str().as_bytes()));
        qualifying_entity_ids.dedup();
        conflicting_entity_ids.sort_by(|a, b| a.as_str().as_bytes().cmp(b.as_str().as_bytes()));
        conflicting_entity_ids.dedup();
        missing_evidence_entity_ids
            .sort_by(|a, b| a.as_str().as_bytes().cmp(b.as_str().as_bytes()));
        missing_evidence_entity_ids.dedup();

        validate_pairwise_disjoint(
            &qualifying_entity_ids,
            &conflicting_entity_ids,
            &missing_evidence_entity_ids,
        )?;

        let complete = axes.is_complete();
        let aggregate = AggregateCount::from_scan(qualifying_entity_ids.len() as u64, &axes)?;
        let (count_status, count) = match &aggregate {
            AggregateCount::Exact(n) => (CountStatus::Exact, Some(n.get())),
            AggregateCount::Unknown { .. } => (CountStatus::Unknown, None),
        };
        let checkpoint_complete = axes.structured_index_complete
            && !axes
                .incomplete_reasons
                .contains(&IncompleteReason::InterruptedPagination);

        Ok(Self {
            complete,
            structured_index_complete: axes.structured_index_complete,
            originating_corpus_complete: axes.originating_corpus_complete,
            count_status,
            count,
            aggregate,
            checkpoint_complete,
            incomplete_reasons: axes.incomplete_reasons,
            qualifying_entity_ids,
            conflicting_entity_ids,
            missing_evidence_entity_ids,
            evidence,
            rows_scanned,
        })
    }
}
