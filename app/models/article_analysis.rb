# Stores per-article LLM bias analysis results.
# One analysis per article (unique on content_source_id).
# publication_id is denormalized from content_source for fast aggregation.
#
# Two-pass analysis pipeline:
#   Pass 1 (Haiku): extraction → article_type, raw data
#   Pass 2 (Sonnet): judgment → bias_score, quality_score, structured analysis
#
# Status: pending → analyzing → completed | failed | unworthy
#
#              ┌──────────┐
#              │ pending  │
#              └────┬─────┘
#                   │ job starts
#              ┌────▼─────┐
#              │analyzing │
#              └────┬─────┘
#         ┌─────────┼──────────┐
#         │         │          │
#  ┌──────▼───┐ ┌───▼────┐ ┌──▼───────┐
#  │completed │ │ failed │ │ unworthy │
#  └──────────┘ └────────┘ └──────────┘
#   (success)   (LLM/net)  (content)
#
# Scoring:
#   bias_score:    -100 (far left) to +100 (far right), political direction
#   quality_score: 0 (very poor) to 100 (excellent), journalistic rigor
#   bias_direction: derived from bias_score via class method (NOT stored)
#
# v2 additions:
#   violation_scores:   20 MECE categories (0-3 severity each) → feeds spider charts
#   figure_sentiments:  per-figure sentiment (positive/negative/neutral + intensity)
#   topic_tags:         fixed taxonomy topic classification
#   implied_beliefs:    writer's unstated assumptions revealed by framing
#   bias_sub_scores:    8-axis bias spider (derived from violation_scores by SpiderScoring)
#   quality_sub_scores: 8-axis quality spider (derived from violation_scores by SpiderScoring)

class ArticleAnalysis < ApplicationRecord
  # == Data Documentation ==
  # ArticleAnalysis.
  #
  # == Key Columns ==
  # content_source_id: integer.
  # publication_id: integer (nullable).
  # article_type: string (nullable).
  # bias_score: integer (nullable).
  # quality_score: integer (nullable).
  # bias_reasoning: text (nullable).
  # logical_fallacies: jsonb (nullable).
  # loaded_language: jsonb (nullable).
  # sourcing_analysis: jsonb (nullable).
  # unsubstantiated_claims: jsonb (nullable).
  # framing_analysis: jsonb (nullable).
  # key_concerns: jsonb (nullable).
  # model_used: string (nullable).
  # status: string.
  # last_error: text (nullable).
  # input_token_count: integer (nullable).
  # output_token_count: integer (nullable).
  # violation_scores: jsonb (nullable).
  # figure_sentiments: jsonb (nullable).
  # topic_tags: jsonb (nullable).
  # implied_beliefs: jsonb (nullable).
  # bias_sub_scores: jsonb (nullable).
  # quality_sub_scores: jsonb (nullable).
  # writer_id: integer (nullable).
  # analysis_mode: string (nullable).
  # commentary_violation_scores: jsonb (nullable).
  # commentary_quality_sub_scores: jsonb (nullable).
  # commentary_quality_score: integer (nullable).
  # entity_sentiments: jsonb (nullable).

  include SpiderScoring

  belongs_to :content_source
  belongs_to :publication, optional: true
  belongs_to :writer, optional: true

  has_many :article_figure_mentions, dependent: :destroy
  has_many :figures, through: :article_figure_mentions
  has_many :article_entity_mentions, dependent: :destroy
  has_many :entities, through: :article_entity_mentions

  ANALYSIS_MODES = %w[news commentary dual].freeze

  validates :content_source_id, uniqueness: true
  validates :bias_score, inclusion: { in: -100..100 }, allow_nil: true
  validates :quality_score, inclusion: { in: 0..100 }, allow_nil: true
  validates :commentary_quality_score, inclusion: { in: 0..100 }, allow_nil: true
  validates :analysis_mode, inclusion: { in: ANALYSIS_MODES }
  validates :status, presence: true, inclusion: { in: %w[pending analyzing completed failed unworthy] }

  before_save :sync_denormalized_ids

  # ─────────────────────────────────────────────────────────
  # Scopes
  # ─────────────────────────────────────────────────────────

  scope :completed, -> { where(status: "completed") }
  scope :unworthy, -> { where(status: "unworthy") }
  scope :by_publication, ->(pub_id) { where(publication_id: pub_id) }
  # Finds analyses where author appears anywhere in the byline (primary or co-author).
  # Splits multi-author strings in Ruby for zero false matches.
  # Returns an AR relation so callers can chain .includes, .count, etc.
  scope :by_author, ->(author) {
    canonical = Writer.canonicalize(author)
    if canonical.blank?
      none
    else
      matching_source_ids = ContentSource.where(source_type: ContentSource::ARTICLE_TYPES)
        .where.not(author: [nil, ""])
        .pluck(:id, :author)
        .select { |_id, auth| Writer.split_author_string(auth).any? { |n| Writer.canonicalize(n) == canonical } }
        .map(&:first)

      where(content_source_id: matching_source_ids)
    end
  }
  scope :recent, -> { order(created_at: :desc) }

  # ─────────────────────────────────────────────────────────
  # Aggregation Scopes (used by NewsBiasController)
  # ─────────────────────────────────────────────────────────

  # Publications with aggregated bias stats
  scope :publication_stats, -> {
    completed.joins(:publication)
      .group("publications.id")
      .select(
        "publications.*",
        "COUNT(*) as analysis_count",
        "ROUND(AVG(article_analyses.bias_score)) as avg_bias",
        "COUNT(CASE WHEN article_analyses.bias_score < -25 THEN 1 END) as left_count",
        "COUNT(CASE WHEN article_analyses.bias_score BETWEEN -25 AND 25 THEN 1 END) as center_count",
        "COUNT(CASE WHEN article_analyses.bias_score > 25 THEN 1 END) as right_count"
      )
      .order("avg_bias ASC")
  }

  # Bias direction distribution: {"far_left" => 3, "center" => 12, ...}
  scope :bias_distribution, -> {
    completed.group(
      Arel.sql("CASE
        WHEN article_analyses.bias_score <= -75 THEN 'far_left'
        WHEN article_analyses.bias_score <= -40 THEN 'left'
        WHEN article_analyses.bias_score <= -10 THEN 'center_left'
        WHEN article_analyses.bias_score <= 10 THEN 'center'
        WHEN article_analyses.bias_score <= 40 THEN 'center_right'
        WHEN article_analyses.bias_score <= 75 THEN 'right'
        ELSE 'far_right' END")
    ).count
  }

  # Writer breakdown for a publication: [{author, article_count, avg_bias, avg_quality}]
  scope :writer_stats, ->(publication_id) {
    completed.where(publication_id: publication_id)
      .joins(:content_source)
      .where.not(content_sources: { author: [nil, ""] })
      .group("content_sources.author")
      .select(
        "content_sources.author",
        "COUNT(*) as article_count",
        "ROUND(AVG(article_analyses.bias_score)) as avg_bias",
        "ROUND(AVG(article_analyses.quality_score)) as avg_quality",
        "ROUND(AVG(article_analyses.commentary_quality_score)) as avg_commentary_quality"
      )
      .order("avg_bias ASC")
  }

  # ─────────────────────────────────────────────────────────
  # Helper Methods
  # ─────────────────────────────────────────────────────────

  def fallacy_count
    logical_fallacies&.size || 0
  end

  def loaded_language_count
    loaded_language&.size || 0
  end

  def claim_count
    unsubstantiated_claims&.size || 0
  end

  def one_sided?
    sourcing_analysis&.dig("one_sided") == true
  end

  # ─────────────────────────────────────────────────────────
  # Bias Direction (derived from score, NOT stored)
  #
  #   -100 ──── -75 ──── -40 ──── -10 ── 0 ── 10 ──── 40 ──── 75 ──── 100
  #   far_left   left   center_left  center  center_right  right   far_right
  # ─────────────────────────────────────────────────────────

  def self.bias_direction_for(score)
    score = score.to_i
    case score
    when ..-75 then "far_left"
    when -74..-40 then "left"
    when -39..-10 then "center_left"
    when -9..10 then "center"
    when 11..40 then "center_right"
    when 41..75 then "right"
    else "far_right"
    end
  end

  # Quality tier label (mirrors ContentSource.affinity_label pattern)
  # Works for both news quality_score and commentary_quality_score
  def self.quality_label(score)
    case score.to_i
    when 80..100 then "excellent"
    when 60..79 then "good"
    when 40..59 then "fair"
    when 20..39 then "poor"
    else "very_poor"
    end
  end

  # Convenience for commentary quality tier
  def commentary_quality_label
    return nil unless commentary_quality_score
    self.class.quality_label(commentary_quality_score)
  end

  # Dual-scan synthesis: one-line summary comparing news and commentary scores
  def dual_scan_synthesis
    return nil unless analysis_mode == "dual"
    news_q = quality_score.to_i
    comm_q = commentary_quality_score.to_i
    if news_q < 40 && comm_q >= 60
      "Presented as news but functions as commentary. Weak journalism, decent opinion."
    elsif news_q < 40 && comm_q < 40
      "Poor quality as either news or commentary."
    elsif news_q >= 60 && comm_q >= 60
      "Competent as both news and commentary."
    elsif news_q >= 60
      "Solid journalism."
    else
      "Mixed signals — review violation details."
    end
  end

  private

  def sync_denormalized_ids
    self.publication_id = content_source&.publication_id
    self.writer_id = content_source&.writer_id
  end
end
