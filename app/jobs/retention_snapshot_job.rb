class RetentionSnapshotJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled
  limits_concurrency to: 1, key: "retention-snapshot"

  CRON_KEY = "retention-snapshot"
  CRON_MONITOR_INTERVAL = 10080 # 7 days

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    service = RetentionService.new
    # Compute the week that just ended
    last_week = Date.current.beginning_of_week(:monday) - 1.week
    service.compute_week(last_week)
    # Recompute the week before that (catches late-arriving data)
    service.compute_week(last_week - 1.week)
  end
end
