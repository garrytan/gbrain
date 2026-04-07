class DigestGenerationJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Waiting

  CRON_KEY = "digest-generation"
  CRON_MONITOR_INTERVAL = 1500  # daily (25 hours)

  def perform(frequency = "daily", triggered_by = "manual")
    @frequency = frequency
    perform_with_cron_tracking(frequency, triggered_by)
  end

  def perform_cron(frequency = "daily", triggered_by = "manual")
    DigestGenerationService.new.generate!(frequency, triggered_by)
  end

  # Dynamic key so daily and weekly cron entries get separate CronLog rows.
  def cron_task_key
    "#{@frequency || 'daily'}-#{self.class::CRON_KEY}"
  end
end
