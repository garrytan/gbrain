class PostMetricsSyncJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled
  limits_concurrency to: 1, key: "post_metrics_sync"

  CRON_KEY = "post-metrics-sync"
  CRON_MONITOR_INTERVAL = 15 # minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    PostMetricsSync.new.sync_all
  end
end
