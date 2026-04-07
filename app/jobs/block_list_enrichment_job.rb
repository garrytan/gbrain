class BlockListEnrichmentJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform
    # Enrichment disabled — fetching tweets for 43K+ blocked/muted accounts
    # is not worth the X API cost. Skip straight to classification.
    # To re-enable: uncomment the service call below.
    BlocklistSyncJob.update_pipeline_stage("enriching")

    # service = BlockListEnrichmentService.new
    # result = service.enrich_pending
    # Rails.logger.info "[BlockListEnrichmentJob] Done: enriched=#{result[:enriched]} errors=#{result[:errors]} skipped=#{result[:skipped]}"

    Rails.logger.info "[BlockListEnrichmentJob] Enrichment skipped (disabled), chaining → BlockListClassifierJob"

    BlockListClassifierJob.perform_later
  rescue => e
    BlocklistSyncJob.update_pipeline_stage("failed", error: e.message)
    raise
  end
end
