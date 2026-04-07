class BlockListClassifierJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform
    BlocklistSyncJob.update_pipeline_stage("classifying")

    service = BlockListClassifierService.new
    result = service.classify_pending

    Rails.logger.info "[BlockListClassifierJob] Done: classified=#{result[:classified]} skipped=#{result[:skipped]} errors=#{result[:errors]}"

    BlockListScanJob.perform_later
    Rails.logger.info "[BlockListClassifierJob] Chained → BlockListScanJob"
  rescue => e
    BlocklistSyncJob.update_pipeline_stage("failed", error: e.message)
    raise
  end
end
