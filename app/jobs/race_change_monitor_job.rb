class RaceChangeMonitorJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "race-change-monitor"
  CRON_MONITOR_INTERVAL = 4320 # 3 days in minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    RaceChangeMonitorService.new(verbose: true).monitor!
  end
end
