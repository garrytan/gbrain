# Runs two-pass bias analysis on a single article (v2).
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
  queue_as :low

  def perform(content_source_id)
    source = ContentSource.find(content_source_id)

    # Ensure writer is linked before analysis
    link_writer(source)

    analysis = ArticleAnalysis.find_or_initialize_by(content_source: source)
    analysis.update!(status: "analyzing")

    result = ArticleBiasAnalyzer.new(source).analyze!

    analysis.update!(
      status: "completed",
      # v1 fields (kept for backward compatibility)
      article_type: result[:article_type],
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
      topic_tags: result[:topic_tags],
      implied_beliefs: result[:implied_beliefs],
      # bias_sub_scores and quality_sub_scores are derived by SpiderScoring
      # concern in before_save when violation_scores changes
      # Metadata
      model_used: result[:model_used],
      input_token_count: result[:input_token_count],
      output_token_count: result[:output_token_count],
      last_error: nil
    )

    # Resolve extracted people/organizations to canonical Figure/Entity records
    MentionExtractor.extract!(
      analysis,
      mentioned_figures: result[:mentioned_figures] || [],
      mentioned_entities: result[:mentioned_entities] || []
    )
  rescue ArticleBiasAnalyzer::Error => e
    # Content issues (too short, blank) — not a real failure, just unworthy
    analysis&.update!(status: "unworthy", last_error: e.message.truncate(5000))
    Rails.logger.info("[ArticleBiasAnalysisJob] Unworthy ContentSource##{content_source_id}: #{e.message}")
  rescue => e
    analysis&.update!(status: "failed", last_error: e.message.truncate(5000))
    Sentry.capture_exception(e) if defined?(Sentry)
    Rails.logger.error("[ArticleBiasAnalysisJob] Failed for ContentSource##{content_source_id}: #{e.class} - #{e.message}")
  end

  private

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
