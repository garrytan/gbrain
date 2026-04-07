class BlocklistSyncJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "blocklist-sync-daily"
  CRON_MONITOR_INTERVAL = 1440 # 24 hours
  PIPELINE_CACHE_KEY = "block_list_pipeline_progress"

  # Pipeline progress: read-modify-write shared cache key.
  # Called by all jobs in the chain (enrich, classify, scan) to update stage.
  #
  #   Pipeline state machine:
  #   idle → queued → syncing_blocks → syncing_mutes → enriching → classifying → scanning → complete
  #                                         ↑ failed ← (any stage)
  #
  def self.update_pipeline_stage(stage, extra = {})
    pipeline = Rails.cache.read(PIPELINE_CACHE_KEY) || {}
    pipeline.merge!(stage: stage, stage_started_at: Time.current)
    pipeline.merge!(extra)
    Rails.cache.write(PIPELINE_CACHE_KEY, pipeline, expires_in: 2.hours)
  end

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    conn = SocialConnection.active.x.joins(:user)
      .where(users: { admin: true })
      .where(username: "garrytan")
      .first

    unless conn
      Rails.logger.warn "[BlocklistSyncJob] No admin X connection for @garrytan found, skipping"
      return
    end

    service = BlocklistService.new
    service.enable_verbose_logging!

    # Start pipeline fresh (not read-modify-write — avoids stale data from previous runs)
    Rails.cache.write(PIPELINE_CACHE_KEY,
      { stage: "syncing_blocks", started_at: Time.current, stage_started_at: Time.current },
      expires_in: 2.hours)

    block_result = service.sync(connection: conn, list_type: :block)
    Rails.logger.info "[BlocklistSyncJob] Blocks: fetched=#{block_result.total_fetched} new=#{block_result.created} updated=#{block_result.updated} skipped=#{block_result.sync_skipped} errors=#{block_result.errors}"

    self.class.update_pipeline_stage("syncing_mutes", blocks_fetched: block_result.total_fetched)

    mute_result = service.sync(connection: conn, list_type: :mute)
    Rails.logger.info "[BlocklistSyncJob] Mutes: fetched=#{mute_result.total_fetched} new=#{mute_result.created} updated=#{mute_result.updated} skipped=#{mute_result.sync_skipped} errors=#{mute_result.errors}"

    self.class.update_pipeline_stage("syncing_mutes", mutes_fetched: mute_result.total_fetched)

    # Pipeline: enrich new blocks/mutes → classify → scan members (sequential)
    BlockListEnrichmentJob.perform_later
    Rails.logger.info "[BlocklistSyncJob] Enqueued enrichment job (will chain classify → scan)"
  rescue => e
    self.class.update_pipeline_stage("failed", error: e.message)
    raise
  end
end
