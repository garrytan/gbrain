class NewsScanJob < ApplicationJob
  include CronRunnable

  queue_as :low

  CRON_KEY = "news-scan"
  CRON_MONITOR_INTERVAL = 480  # 8 hours (3x/day)

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    NewsScanService.new(verbose: true).run!
  end
end
