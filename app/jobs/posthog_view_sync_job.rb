class PosthogViewSyncJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled
  limits_concurrency to: 1, key: "posthog_view_sync"

  CRON_KEY = "posthog-view-sync"
  CRON_MONITOR_INTERVAL = 15 # minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    PosthogViewSyncService.new.sync_all
  end
end
