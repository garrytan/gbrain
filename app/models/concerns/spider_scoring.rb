# Derives spider chart sub-scores from violation_scores (news + commentary).
# Mixed into ArticleAnalysis. Sub-scores power the radar/spider charts.
#
# Three spider chart sets:
#   NEWS BIAS     (0-100, higher = more biased pattern detected)
#   NEWS QUALITY  (0-100, higher = better journalism)
#   COMMENTARY QUALITY (0-100, higher = better argumentation)
#
# Derivation uses MAX severity when multiple violations map to one axis.
# Quality formula: 100 - (MAX_severity * 33.3)
#   severity 0 → 100, 1 → 67, 2 → 33, 3 → 0
#
# Bias formula: MAX_severity * 33.3
#   severity 0 → 0, 1 → 33, 2 → 67, 3 → 100
#
# Weighted violation totals use severity weights per category to compute
# an overall severity metric. Used for comparing articles and publications.
#
# ┌──────────────────────────────────────────────────────────────────┐
# │ violation_scores (20 news categories, 0-3)                      │
# │                                                                  │
# │  ┌──────────────┐    ┌───────────────┐    ┌──────────────────┐  │
# │  │ Bias Mapping │    │ Quality       │    │ Non-violation    │  │
# │  │ 6 axes from  │    │ Mapping       │    │ axes (computed   │  │
# │  │ violations   │    │ 8 axes from   │    │ from other data) │  │
# │  │              │    │ violations    │    │                  │  │
# │  └──────┬───────┘    └──────┬────────┘    └──────┬───────────┘  │
# │         │                   │                    │              │
# │         ▼                   ▼                    ▼              │
# │  bias_sub_scores     quality_sub_scores    target_fixation     │
# │  (8 axes, 0-100)    (8 axes, 0-100)       topic_obsession     │
# └──────────────────────────────────────────────────────────────────┘
#
# ┌──────────────────────────────────────────────────────────────────┐
# │ commentary_violation_scores (20 commentary categories, 0-3)     │
# │                                                                  │
# │  ┌──────────────────────────────────────────────────────────┐   │
# │  │ Commentary Quality Mapping                               │   │
# │  │ 8 axes from violations                                   │   │
# │  └──────────────────┬───────────────────────────────────────┘   │
# │                     ▼                                           │
# │       commentary_quality_sub_scores (8 axes, 0-100)            │
# └──────────────────────────────────────────────────────────────────┘
module SpiderScoring
  extend ActiveSupport::Concern

  # ─────────────────────────────────────────────────────────
  # News violation keys (must match ArticleBiasAnalyzer output)
  # ─────────────────────────────────────────────────────────

  VIOLATION_KEYS = %w[
    editorializing loaded_language source_imbalance missing_seek_response
    attribution_failure headline_mismatch passive_evasion missing_context
    cherry_picked_data unlabeled_opinion advocacy_framing protagonist_villain
    unvetted_sourcing correlation_causation vague_attribution buried_counter
    undisclosed_conflict missing_scope speculation_as_fact news_pr_blur
  ].freeze

  # Severity weight tiers for news violations (Critical ×1.5, High ×1.25, Standard ×1.0)
  NEWS_SEVERITY_WEIGHTS = {
    "unlabeled_opinion" => 1.5, "undisclosed_conflict" => 1.5, "news_pr_blur" => 1.5,
    "editorializing" => 1.25, "source_imbalance" => 1.25, "missing_seek_response" => 1.25,
    "missing_context" => 1.25, "cherry_picked_data" => 1.25
  }.tap { |h| h.default = 1.0 }.freeze

  # ─────────────────────────────────────────────────────────
  # Commentary violation keys (must match ArticleCommentaryAnalyzer output)
  # ─────────────────────────────────────────────────────────

  COMMENTARY_VIOLATION_KEYS = %w[
    thesis_absence unsupported_claims strawmanning no_counterevidence
    evidence_claim_mismatch cherry_picked_data logical_fallacy ad_hominem
    motive_attribution emotional_manipulation absent_qualifiers prediction_as_fact
    scope_inflation undisclosed_conflict vague_attribution passive_evasion
    headline_thesis_mismatch disproportionate_prescription manipulative_framing astroturf
  ].freeze

  # Severity weight tiers for commentary violations (Critical ×1.5, High ×1.25, Standard ×1.0)
  COMMENTARY_SEVERITY_WEIGHTS = {
    "strawmanning" => 1.5, "logical_fallacy" => 1.5,
    "motive_attribution" => 1.5, "undisclosed_conflict" => 1.5,
    "unsupported_claims" => 1.25, "no_counterevidence" => 1.25,
    "evidence_claim_mismatch" => 1.25, "cherry_picked_data" => 1.25
  }.tap { |h| h.default = 1.0 }.freeze

  # ─────────────────────────────────────────────────────────
  # News bias spider: violation key(s) → axis
  # Higher = more biased pattern detected (0-100)
  # ─────────────────────────────────────────────────────────

  BIAS_MAPPING = {
    "source_selection"    => %w[source_imbalance],
    "language_loading"    => %w[loaded_language],
    "framing_consistency" => %w[protagonist_villain buried_counter],
    # target_fixation: derived from figure_sentiments, not violations
    "omission_pattern"    => %w[missing_context missing_scope],
    "advocacy_crossing"   => %w[unlabeled_opinion advocacy_framing],
    "narrative_casting"   => %w[protagonist_villain],
    # topic_obsession: derived from topic_tags, not violations
  }.freeze

  # ─────────────────────────────────────────────────────────
  # News quality spider: violation key(s) → axis
  # Higher = better journalism (0-100)
  # ─────────────────────────────────────────────────────────

  QUALITY_MAPPING = {
    "source_diversity"      => %w[source_imbalance unvetted_sourcing],
    "attribution_rigor"     => %w[attribution_failure vague_attribution],
    "headline_integrity"    => %w[headline_mismatch],
    "context_completeness"  => %w[missing_context cherry_picked_data missing_scope],
    "opinion_separation"    => %w[editorializing unlabeled_opinion],
    "data_integrity"        => %w[cherry_picked_data correlation_causation],
    "seek_response"         => %w[source_imbalance missing_seek_response],
    "structural_balance"    => %w[buried_counter],
  }.freeze

  # ─────────────────────────────────────────────────────────
  # Commentary quality spider: violation key(s) → axis
  # Higher = better argumentation quality (0-100)
  # ─────────────────────────────────────────────────────────

  COMMENTARY_QUALITY_MAPPING = {
    "thesis_coherence"       => %w[thesis_absence evidence_claim_mismatch headline_thesis_mismatch],
    "evidentiary_rigor"      => %w[unsupported_claims cherry_picked_data scope_inflation vague_attribution],
    "logical_validity"       => %w[logical_fallacy absent_qualifiers prediction_as_fact],
    "opponent_engagement"    => %w[strawmanning no_counterevidence],
    "intellectual_integrity" => %w[ad_hominem motive_attribution],
    "rhetorical_fairness"    => %w[emotional_manipulation manipulative_framing],
    "transparency"           => %w[undisclosed_conflict passive_evasion astroturf],
    "prescription_fit"       => %w[disproportionate_prescription],
  }.freeze

  BIAS_AXES = (BIAS_MAPPING.keys + %w[target_fixation topic_obsession]).freeze
  QUALITY_AXES = QUALITY_MAPPING.keys.freeze
  COMMENTARY_QUALITY_AXES = COMMENTARY_QUALITY_MAPPING.keys.freeze

  included do
    before_save :compute_spider_scores, if: -> { violation_scores_changed? || commentary_violation_scores_changed? }
  end

  # ─────────────────────────────────────────────────────────
  # Public API
  # ─────────────────────────────────────────────────────────

  def compute_spider_scores
    if violation_scores_changed? && violation_scores.present?
      self.bias_sub_scores = compute_bias_sub_scores
      self.quality_sub_scores = compute_quality_sub_scores
    end

    if commentary_violation_scores_changed? && commentary_violation_scores.present?
      self.commentary_quality_sub_scores = compute_commentary_quality_sub_scores
    end
  end

  def compute_bias_sub_scores
    scores = {}
    BIAS_MAPPING.each do |axis, violation_keys|
      max_severity = max_severity_for(violation_keys, violation_scores)
      scores[axis] = severity_to_bias(max_severity)
    end
    # Non-violation axes default to 0 (computed separately by WriterProfileService)
    scores["target_fixation"] = 0
    scores["topic_obsession"] = 0
    scores
  end

  def compute_quality_sub_scores
    scores = {}
    QUALITY_MAPPING.each do |axis, violation_keys|
      max_severity = max_severity_for(violation_keys, violation_scores)
      scores[axis] = severity_to_quality(max_severity)
    end
    scores
  end

  def compute_commentary_quality_sub_scores
    scores = {}
    COMMENTARY_QUALITY_MAPPING.each do |axis, violation_keys|
      max_severity = max_severity_for(violation_keys, commentary_violation_scores)
      scores[axis] = severity_to_quality(max_severity)
    end
    scores
  end

  # Weighted sum of news violation severities (accounts for category importance)
  def weighted_violation_total
    compute_weighted_total(violation_scores, NEWS_SEVERITY_WEIGHTS)
  end

  # Weighted sum of commentary violation severities (accounts for category importance)
  def commentary_weighted_violation_total
    compute_weighted_total(commentary_violation_scores, COMMENTARY_SEVERITY_WEIGHTS)
  end

  private

  def max_severity_for(violation_keys, scores_hash)
    return 0 if scores_hash.blank?

    violation_keys.map { |key|
      entry = scores_hash[key]
      entry.is_a?(Hash) ? (entry["severity"] || 0).to_i : 0
    }.max || 0
  end

  def compute_weighted_total(scores_hash, weights)
    return 0.0 if scores_hash.blank?

    scores_hash.sum { |key, entry|
      severity = entry.is_a?(Hash) ? (entry["severity"] || 0).to_i : 0
      severity * (weights[key] || 1.0)
    }.round(2)
  end

  # severity 0 → 0, 1 → 33, 2 → 67, 3 → 100
  def severity_to_bias(severity)
    (severity.clamp(0, 3) * 33.3).round.clamp(0, 100)
  end

  # severity 0 → 100, 1 → 67, 2 → 33, 3 → 0
  def severity_to_quality(severity)
    (100 - severity.clamp(0, 3) * 33.3).round.clamp(0, 100)
  end
end
