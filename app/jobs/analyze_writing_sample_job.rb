# frozen_string_literal: true

# Analyzes a single writing sample for voice extraction.
# For URL sources, fetches content first via UrlContentFetcher.
#
# Enqueued by VoiceSampleIngester after creating ContentSource records.
class AnalyzeWritingSampleJob < ApplicationJob
  self.priority = Priority::Admin::Async

  limits_concurrency to: 1, key: ->(source_id) { "analyze_sample_#{source_id}" }
  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def perform(source_id)
    source = ContentSource.find(source_id)

    # For URL sources, fetch content first if not already crawled
    if source.raw_content.blank? && source.source_url.start_with?("http")
      Rails.logger.info "[AnalyzeWritingSampleJob] Fetching URL content for source ##{source_id}"
      UrlContentFetcher.fetch(source.source_url, source: source)
      source.reload
    end

    WritingSampleAnalyzerService.new(source).analyze!

    # Ingest into RAG so writing samples are searchable by chat, research, and fact-checking.
    # ContentIngestionService handles content-hash dedup (won't double-ingest).
    if source.raw_content.present?
      ContentIngestionService.new(source).ingest
      Rails.logger.info "[AnalyzeWritingSampleJob] RAG ingested source ##{source_id}"
    end

    Rails.logger.info "[AnalyzeWritingSampleJob] Complete for source ##{source_id} (#{source.word_count || 0} words)"
  rescue WritingSampleAnalyzerService::AnalysisError => e
    Rails.logger.error "[AnalyzeWritingSampleJob] Analysis failed for source ##{source_id}: #{e.message}"
    source&.mark_crawl_error!(e.message)
  rescue FirecrawlService::Error => e
    Rails.logger.error "[AnalyzeWritingSampleJob] URL fetch failed for source ##{source_id}: #{e.message}"
    source&.mark_crawl_error!("URL fetch failed: #{e.message}")
  end

  def proctitle_description
    "AnalyzeWritingSampleJob(ContentSource##{arguments.first})"
  end
end
