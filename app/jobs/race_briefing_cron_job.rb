# Daily cron job: regenerates stale or missing race briefings for upcoming elections.
class RaceBriefingCronJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "race-briefing-generation"
  CRON_MONITOR_INTERVAL = 1440 # 24 hours

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    Election.where("date >= ?", Date.current).find_each do |election|
      next unless election.races.verified.exists?

      RaceBriefingJob.perform_later(election.id)
      Rails.logger.info("[RaceBriefingCronJob] Dispatched briefings for #{election.name}")
    end
  end
end
