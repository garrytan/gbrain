class PosthogViewSyncJob < ApplicationJob
  include CronRunnable

  queue_as :low

  CRON_KEY = "posthog-view-sync"
  CRON_MONITOR_INTERVAL = 15 # minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    PosthogViewSyncService.new.sync_all
  end
end
