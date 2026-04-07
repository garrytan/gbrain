class FunnelSnapshotJob < ApplicationJob
  include CronRunnable
  self.priority = Priority::Admin::Scheduled
  limits_concurrency to: 1, key: "funnel-snapshot"

  CRON_KEY = "funnel-snapshot"
  CRON_MONITOR_INTERVAL = 60 # minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    FunnelSnapshotService.new.record_today
  end
end
