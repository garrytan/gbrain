# Derives 8-axis bias and quality sub-scores from violation_scores.
# Mixed into ArticleAnalysis. Sub-scores power the radar/spider charts.
#
# Two spiderwebs:
#   BIAS (0-100, higher = more biased pattern detected)
#   QUALITY (0-100, higher = better journalism)
#
# Derivation uses MAX severity when multiple violations map to one axis.
# Quality formula: 100 - (MAX_severity * 33.3)
#   severity 0 → 100, 1 → 67, 2 → 33, 3 → 0
#
# Bias formula: MAX_severity * 33.3
#   severity 0 → 0, 1 → 33, 2 → 67, 3 → 100
#
# ┌──────────────────────────────────────────────────────────────────┐
# │ violation_scores (20 categories, 0-3)                           │
# │                                                                  │
# │  ┌──────────────┐    ┌───────────────┐    ┌──────────────────┐  │
# │  │ Bias Mapping │    │ Quality       │    │ Non-violation    │  │
# │  │              │    │ Mapping       │    │ axes (computed   │  │
# │  │ 6 axes from  │    │ 8 axes from   │    │ from other data) │  │
# │  │ violations   │    │ violations    │    │                  │  │
# │  └──────┬───────┘    └──────┬────────┘    └──────┬───────────┘  │
# │         │                   │                    │              │
# │         ▼                   ▼                    ▼              │
# │  bias_sub_scores     quality_sub_scores    target_fixation     │
# │  (8 axes, 0-100)    (8 axes, 0-100)       topic_obsession     │
# └──────────────────────────────────────────────────────────────────┘
module SpiderScoring
  extend ActiveSupport::Concern

  # ─────────────────────────────────────────────────────────
  # Violation keys (must match ArticleBiasAnalyzer output)
  # ─────────────────────────────────────────────────────────

  VIOLATION_KEYS = %w[
    editorializing loaded_language source_imbalance missing_seek_response
    attribution_failure headline_mismatch passive_evasion missing_context
    cherry_picked_data unlabeled_opinion advocacy_framing protagonist_villain
    unvetted_sourcing correlation_causation vague_attribution buried_counter
    undisclosed_conflict missing_scope speculation_as_fact news_pr_blur
  ].freeze

  # ─────────────────────────────────────────────────────────
  # Bias spider: violation key(s) → axis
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
  # Quality spider: violation key(s) → axis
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

  BIAS_AXES = (BIAS_MAPPING.keys + %w[target_fixation topic_obsession]).freeze
  QUALITY_AXES = QUALITY_MAPPING.keys.freeze

  included do
    before_save :compute_spider_scores, if: :violation_scores_changed?
  end

  # ─────────────────────────────────────────────────────────
  # Public API
  # ─────────────────────────────────────────────────────────

  def compute_spider_scores
    return if violation_scores.blank?

    self.bias_sub_scores = compute_bias_sub_scores
    self.quality_sub_scores = compute_quality_sub_scores
  end

  def compute_bias_sub_scores
    scores = {}
    BIAS_MAPPING.each do |axis, violation_keys|
      max_severity = max_severity_for(violation_keys)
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
      max_severity = max_severity_for(violation_keys)
      scores[axis] = severity_to_quality(max_severity)
    end
    scores
  end

  private

  def max_severity_for(violation_keys)
    return 0 if violation_scores.blank?

    violation_keys.map { |key|
      entry = violation_scores[key]
      entry.is_a?(Hash) ? (entry["severity"] || 0).to_i : 0
    }.max || 0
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
