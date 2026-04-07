# Runs analysis on a single article — news bias, commentary quality, or both.
#
# Uses ContentRoutingService to determine analysis_mode:
#   - news:       ArticleBiasAnalyzer only (may escalate to dual via Cat 10)
#   - commentary: ArticleCommentaryAnalyzer only
#   - dual:       Both analyzers (news first for crash protection)
#
# Idempotent: find_or_initialize_by(content_source:) so re-running
# is safe — existing analyses get overwritten with fresh results.
#
# Status flow: pending → analyzing → completed | failed | unworthy
#
# Bulk queuing:
#   BulkJob.perform_later("ArticleBiasAnalysisJob", content_source_id)
#
# Direct queuing:
#   ArticleBiasAnalysisJob.perform_later(content_source_id)
class ArticleBiasAnalysisJob < ApplicationJob
  self.priority = Priority::Admin::Async

  # Category 10 (unlabeled_opinion) severity threshold for auto-escalation to dual
  CAT10_ESCALATION_THRESHOLD = 2

  def perform(content_source_id)
    source = ContentSource.find(content_source_id)

    # Ensure writer is linked before analysis
    link_writer(source)

    analysis = ArticleAnalysis.find_or_initialize_by(content_source: source)
    analysis.update!(status: "analyzing")

    # Route: determine analysis mode
    routing = ContentRoutingService.new(source).route
    mode = routing[:analysis_mode]

    # Write article_type from classifier (Decision 7A)
    article_type = routing[:content_type]

    case mode
    when "news"
      run_news_mode(source, analysis, article_type)
    when "commentary"
      run_commentary_mode(source, analysis, article_type)
    when "dual"
      run_dual_mode(source, analysis, article_type)
    end
  rescue ArticleAnalyzerBase::Error => e
    # Content issues (too short, blank) — not a real failure, just unworthy
    analysis&.update!(status: "unworthy", last_error: e.message.truncate(5000))
    Rails.logger.info("[ArticleBiasAnalysisJob] Unworthy ContentSource##{content_source_id}: #{e.message}")
  rescue => e
    analysis&.update!(status: "failed", last_error: e.message.truncate(5000))
    Sentry.capture_exception(e) if defined?(Sentry)
    Rails.logger.error("[ArticleBiasAnalysisJob] Failed for ContentSource##{content_source_id}: #{e.class} - #{e.message}")
  end

  private

  # ─────────────────────────────────────────────────────────
  # Mode: news (default)
  # Runs bias analyzer, then checks Cat 10 for escalation
  # ─────────────────────────────────────────────────────────

  def run_news_mode(source, analysis, article_type)
    result = ArticleBiasAnalyzer.new(source).analyze!

    save_news_result(analysis, result, article_type, "news")
    extract_mentions(analysis, result)

    # Cat 10 escalation: unlabeled_opinion severity >= 2 triggers commentary scan
    if should_escalate_to_dual?(result)
      Rails.logger.info("[ArticleBiasAnalysisJob] Cat 10 escalation for ContentSource##{source.id}")
      begin
        commentary_result = ArticleCommentaryAnalyzer.new(source).analyze!
        save_commentary_overlay(analysis, commentary_result)
      rescue => e
        # Commentary failure doesn't affect news results (Decision 6B)
        Rails.logger.warn("[ArticleBiasAnalysisJob] Cat 10 escalation failed for ContentSource##{source.id}: #{e.message}")
      end
    end
  end

  # ─────────────────────────────────────────────────────────
  # Mode: commentary
  # Runs commentary analyzer only
  # ─────────────────────────────────────────────────────────

  def run_commentary_mode(source, analysis, article_type)
    result = ArticleCommentaryAnalyzer.new(source).analyze!

    save_commentary_result(analysis, result, article_type)
    extract_mentions(analysis, result)
  end

  # ─────────────────────────────────────────────────────────
  # Mode: dual
  # Runs news first (crash protection), then commentary
  # ─────────────────────────────────────────────────────────

  def run_dual_mode(source, analysis, article_type)
    # News first — save immediately so crash doesn't lose results (Decision 6B)
    news_result = ArticleBiasAnalyzer.new(source).analyze!
    save_news_result(analysis, news_result, article_type, "news")
    extract_mentions(analysis, news_result)

    # Commentary second — upgrade to dual on success
    begin
      commentary_result = ArticleCommentaryAnalyzer.new(source).analyze!
      save_commentary_overlay(analysis, commentary_result)
    rescue => e
      # Commentary failure keeps mode='news', news results safe (Decision 6B)
      Rails.logger.warn("[ArticleBiasAnalysisJob] Dual mode commentary failed for ContentSource##{source.id}: #{e.message}")
    end
  end

  # ─────────────────────────────────────────────────────────
  # Persistence helpers
  # ─────────────────────────────────────────────────────────

  def save_news_result(analysis, result, article_type, mode)
    analysis.update!(
      status: "completed",
      analysis_mode: mode,
      article_type: article_type || result[:article_type],
      # v1 fields
      bias_score: result[:bias_score],
      quality_score: result[:quality_score],
      bias_reasoning: result[:bias_reasoning],
      logical_fallacies: result[:logical_fallacies],
      loaded_language: result[:loaded_language],
      sourcing_analysis: result[:sourcing_analysis],
      unsubstantiated_claims: result[:unsubstantiated_claims],
      framing_analysis: result[:framing_analysis],
      key_concerns: result[:key_concerns],
      # v2 fields
      violation_scores: result[:violation_scores],
      figure_sentiments: result[:figure_sentiments],
      entity_sentiments: result[:entity_sentiments],
      topic_tags: result[:topic_tags],
      implied_beliefs: result[:implied_beliefs],
      # Metadata
      model_used: result[:model_used],
      input_token_count: result[:input_token_count],
      output_token_count: result[:output_token_count],
      last_error: nil
    )
  end

  def save_commentary_result(analysis, result, article_type)
    analysis.update!(
      status: "completed",
      analysis_mode: "commentary",
      article_type: article_type,
      # Commentary-specific fields
      commentary_quality_score: result[:commentary_quality_score],
      commentary_violation_scores: result[:commentary_violation_scores],
      # Shared fields (commentary owns them in commentary-only mode, Decision 5)
      figure_sentiments: result[:figure_sentiments],
      entity_sentiments: result[:entity_sentiments],
      topic_tags: result[:topic_tags],
      implied_beliefs: result[:implied_beliefs],
      key_concerns: result[:key_concerns],
      # Metadata
      model_used: result[:model_used],
      input_token_count: result[:input_token_count],
      output_token_count: result[:output_token_count],
      last_error: nil
    )
  end

  # Overlay commentary results onto an existing news analysis (upgrade to dual)
  def save_commentary_overlay(analysis, result)
    analysis.update!(
      analysis_mode: "dual",
      commentary_quality_score: result[:commentary_quality_score],
      commentary_violation_scores: result[:commentary_violation_scores],
      # In dual mode, news owns shared fields — don't overwrite
      # But accumulate token counts
      input_token_count: (analysis.input_token_count || 0) + (result[:input_token_count] || 0),
      output_token_count: (analysis.output_token_count || 0) + (result[:output_token_count] || 0)
    )
  end

  def should_escalate_to_dual?(result)
    violations = result[:violation_scores]
    return false unless violations.is_a?(Hash)

    cat10 = violations["unlabeled_opinion"]
    cat10.is_a?(Hash) && cat10["severity"].to_i >= CAT10_ESCALATION_THRESHOLD
  end

  def extract_mentions(analysis, result)
    MentionExtractor.extract!(
      analysis,
      mentioned_figures: result[:mentioned_figures] || [],
      mentioned_entities: result[:mentioned_entities] || []
    )
  end

  def link_writer(source)
    return if source.writer_id.present? || source.author.blank?

    names = Writer.split_author_string(source.author)
    return if names.empty?

    # Create Writer records for ALL authors in the byline
    names.each { |name| Writer.find_or_create_by_name(name, publication: source.publication) }

    # FK = first (primary) author
    primary = Writer.find_or_create_by_name(names.first, publication: source.publication)
    source.update_column(:writer_id, primary.id) if primary
  end
end
