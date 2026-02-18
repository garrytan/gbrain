# Runs two-pass bias analysis on a single article.
#
# Idempotent: find_or_initialize_by(content_source:) so re-running
# is safe — existing analyses get overwritten with fresh results.
#
# Status flow: pending → analyzing → completed | failed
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
    analysis = ArticleAnalysis.find_or_initialize_by(content_source: source)

    analysis.update!(status: "analyzing")

    result = ArticleBiasAnalyzer.new(source).analyze!

    analysis.update!(
      status: "completed",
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
  rescue => e
    analysis&.update!(status: "failed", last_error: e.message.truncate(5000))
    Sentry.capture_exception(e) if defined?(Sentry)
    Rails.logger.error("[ArticleBiasAnalysisJob] Failed for ContentSource##{content_source_id}: #{e.class} - #{e.message}")
  end
end
