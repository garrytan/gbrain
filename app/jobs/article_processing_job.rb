# Processes articles submitted via the API (chunk + embed + affinity score)
#
# Thin wrapper that calls existing services:
#   1. ContentIngestionService — chunks text and creates embeddings
#   2. AffinityScoreAgent — scores civic/political alignment (-100 to +100)
#
# Triggered by: Api::ArticlesController#create
#
class ArticleProcessingJob < ApplicationJob
  queue_as :low

  def proctitle_description
    source_id = arguments.first
    "ArticleProcessingJob(ContentSource##{source_id})"
  end

  def perform(source_id)
    source = ContentSource.find_by(id: source_id)
    return unless source

    # 1. Chunk + embed
    if source.raw_content.present? && source.content_chunks.empty?
      ContentIngestionService.new(source).ingest
      Rails.logger.info("[ArticleProcessingJob] Ingested ContentSource##{source_id}")
    end

    # 2. Affinity score (only if organization present for context)
    if source.needs_scoring? && source.effective_organization.present?
      AffinityScoreAgent.new(source).score!
      Rails.logger.info("[ArticleProcessingJob] Scored ContentSource##{source_id}: #{source.affinity_score}")
    end
  rescue => e
    Rails.logger.error("[ArticleProcessingJob] Failed for ContentSource##{source_id}: #{e.message}")
    raise
  end
end
