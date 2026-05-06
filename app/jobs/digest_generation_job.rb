class DigestGenerationJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Waiting

  CRON_KEY = "digest-generation"
  CRON_MONITOR_INTERVAL = 1500  # daily (25 hours)

  # `newsroom_slug` is required because Current.newsroom is not set in
  # jobs and DigestGenerationService raises on a nil newsroom. The cron
  # entry (or other queueing caller) decides which newsroom this run is
  # for and passes it through. See config/recurring.yml for the entry
  # shape when the cron is re-enabled.
  def perform(frequency = "daily", triggered_by = "manual", newsroom_slug: nil)
    @frequency = frequency
    Current.set(newsroom: Newsroom.find_by!(slug: newsroom_slug)) do
      perform_with_cron_tracking(frequency, triggered_by)
    end
  end

  def perform_cron(frequency = "daily", triggered_by = "manual")
    DigestGenerationService.new.generate!(frequency, triggered_by)
  end

  # Dynamic key so daily and weekly cron entries get separate CronLog rows.
  def cron_task_key
    "#{@frequency || 'daily'}-#{self.class::CRON_KEY}"
  end
end
