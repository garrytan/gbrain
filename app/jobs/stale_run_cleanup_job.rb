class StaleRunCleanupJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "stale-run-cleanup"
  CRON_MONITOR_INTERVAL = 20  # every 15 minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    StaleRunCleanupService.new.detect_and_recover!
  end
end
