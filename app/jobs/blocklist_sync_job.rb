class BlocklistSyncJob < ApplicationJob
  include CronRunnable

  queue_as :low

  CRON_KEY = "blocklist-sync-daily"
  CRON_MONITOR_INTERVAL = 1440 # 24 hours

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
    result = service.sync(connection: conn)

    Rails.logger.info "[BlocklistSyncJob] Done: fetched=#{result.total_fetched} new=#{result.created} updated=#{result.updated} skipped=#{result.sync_skipped} errors=#{result.errors}"
  end
end
