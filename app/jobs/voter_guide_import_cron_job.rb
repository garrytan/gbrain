# Weekly cron job: re-imports voter guide endorsements for upcoming elections.
# Orgs may update their endorsements as election day approaches.
class VoterGuideImportCronJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "voter-guide-import"
  CRON_MONITOR_INTERVAL = 10080 # 7 days

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    Election.where("date >= ?", Date.current).find_each do |election|
      next unless election.races.verified.exists?

      VoterGuideImportJob.perform_later(election.id)
      Rails.logger.info("[VoterGuideImportCronJob] Dispatched import for #{election.name}")
    end
  end
end
