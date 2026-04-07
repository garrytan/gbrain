class RaceBriefingJob < ApplicationJob
  self.priority = Priority::Pipeline
  limits_concurrency to: 1, key: ->(election_id, **) { "race_briefing_#{election_id}" }
  discard_on ActiveRecord::RecordNotFound
  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def perform(election_id, force: false)
    election = Election.find(election_id)
    races = election.races.verified.includes(candidacies: :person)

    run = election.enrichment_runs.create!(
      run_type: "race_briefing",
      status: "generating",
      total_count: races.count,
      generation_started_at: Time.current
    )

    generated = 0
    skipped = 0
    error_messages = []

    races.find_each do |race|
      if race.candidacies.empty?
        skipped += 1
        EnrichmentRun.increment_counter(:skipped_count, run.id)
        next
      end

      if !force && race.ai_briefing.present? && race.ai_briefing["generated_at"].present?
        generated_at = Time.zone.parse(race.ai_briefing["generated_at"])
        if generated_at > 24.hours.ago
          skipped += 1
          EnrichmentRun.increment_counter(:skipped_count, run.id)
          next
        end
      end

      begin
        RaceBriefingService.new(race: race).generate!
        generated += 1
        EnrichmentRun.increment_counter(:generated_count, run.id)
      rescue => e
        error_messages << "#{race.name}: #{e.message}"
        EnrichmentRun.increment_counter(:skipped_count, run.id)
        Sentry.capture_exception(e, extra: { race: race.name, election: election.name }) if defined?(Sentry)
        Rails.logger.error("[RaceBriefingJob] #{race.name}: #{e.message}")
      end
    end

    run.update!(
      status: error_messages.any? && generated == 0 ? "failed" : "ready_for_review",
      generation_completed_at: Time.current,
      results: {
        "generated" => generated,
        "skipped" => skipped,
        "errors" => error_messages
      }
    )
  end
end
