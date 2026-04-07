class VoterGuideImportJob < ApplicationJob
  self.priority = Priority::Pipeline
  limits_concurrency to: 1, key: ->(election_id, **) { "voter_guide_import_#{election_id}" }
  discard_on ActiveRecord::RecordNotFound
  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def perform(election_id)
    election = Election.find(election_id)
    orgs = Organization.with_voter_guides

    run = election.enrichment_runs.create!(
      run_type: "voter_guide_import",
      status: "generating",
      total_count: orgs.count,
      generation_started_at: Time.current
    )

    total_imported = 0
    total_unmatched = 0
    all_errors = []
    all_unmatched_names = []
    completed = 0

    orgs.find_each do |org|
      result = VoterGuideScraperService.new(organization: org, election: election).scrape_and_store!
      total_imported += result[:imported]
      total_unmatched += result[:unmatched]
      all_errors.concat(result[:errors])
      all_unmatched_names.concat(result[:unmatched_names])
      completed += 1
      EnrichmentRun.increment_counter(:generated_count, run.id)
    rescue => e
      all_errors << "#{org.name}: #{e.message}"
      EnrichmentRun.increment_counter(:skipped_count, run.id)
      Sentry.capture_exception(e, extra: { org: org.name, election: election.name }) if defined?(Sentry)
      Rails.logger.error("[VoterGuideImportJob] #{org.name}: #{e.message}")
    end

    run.update!(
      status: all_errors.any? && total_imported == 0 ? "failed" : "ready_for_review",
      generation_completed_at: Time.current,
      results: {
        "imported" => total_imported,
        "unmatched" => total_unmatched,
        "unmatched_names" => all_unmatched_names,
        "errors" => all_errors
      }
    )

    # Chain: generate briefings with endorsement data
    RaceBriefingJob.perform_later(election_id, force: true)
  end
end
