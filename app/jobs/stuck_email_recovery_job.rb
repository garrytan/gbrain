class StuckEmailRecoveryJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::User::Async

  CRON_KEY = "stuck-email-recovery"
  CRON_MONITOR_INTERVAL = 10  # every 5 minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    StuckEmailDetector.new.detect_and_recover!
  end
end
