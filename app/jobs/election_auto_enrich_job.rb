# Daily cron job: catches verified races with unenriched candidates
# that weren't caught by the approval-triggered enrichment.
class ElectionAutoEnrichJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "election-auto-enrich"
  CRON_MONITOR_INTERVAL = 1440 # 24 hours
  discard_on ActiveRecord::RecordNotFound
  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    Election.where("date >= ?", Date.current).find_each do |election|
      unenriched = election.candidacies.joins(:race)
        .where(races: { verified: true }, bio: nil)
        .where(bio_status: [nil, "failed"])

      next if unenriched.empty?

      # Skip if there's already an active enrichment run for this election
      next if election.enrichment_runs.where(status: %w[pending generating]).exists?

      run = election.enrichment_runs.create!(status: "pending", total_count: unenriched.size)
      unenriched.update_all(enrichment_run_id: run.id, bio_status: "pending")
      EnrichmentRunJob.perform_later(run.id)

      Rails.logger.info("[ElectionAutoEnrichJob] Started enrichment for #{election.name}: #{unenriched.size} candidates")
    end
  end
end
