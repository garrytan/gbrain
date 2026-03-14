# Processes bio enrichment for candidates in an EnrichmentRun.
#
# For each pending candidacy:
#   1. Fetch Vote Smart data (parallel thread)
#   2. Scrape Ballotpedia
#   3. Generate bio via Haiku
#   4. Update candidacy bio_status (generated or failed)
#   5. Increment run counters
#
# Uses skipped_count for failures so BatchRunLifecycle#generation_complete? works.
#
class EnrichmentRunJob < ApplicationJob
  include AsyncStatusSafetyNet

  queue_as :low

  REFUSAL_PATTERNS = ["I don't have", "I cannot", "I'm unable", "As an AI", "I apologize"].freeze

  def safety_net_record = @run
  def safety_net_status_field = :status
  def safety_net_active_values = %w[generating]

  def perform(enrichment_run_id)
    @run = EnrichmentRun.find(enrichment_run_id)
    @run.mark_generating!

    service = BallotpediaScraperService.new(verbose: false)
    candidacies = @run.candidacies.where(bio_status: "pending").includes(:person, :race)

    candidacies.each do |candidacy|
      enrich_candidacy(candidacy, service)
    end

    @run.mark_ready_for_review! if @run.reload.generation_complete?
  end

  private

  def enrich_candidacy(candidacy, service)
    candidacy.update_columns(bio_status: "generating")

    # Fetch Vote Smart data in parallel
    vote_smart_id = candidacy.vote_smart_id || candidacy.person.vote_smart_id
    vs_thread = nil
    if vote_smart_id.present?
      vs_thread = Thread.new { enrich_from_vote_smart(candidacy, vote_smart_id) }
    end

    result = Timeout.timeout(60) do
      vs_thread&.join
      service.enrich_person(candidacy.person, candidacy: candidacy, force: true)
    end

    if result[:status] == :enriched && reject_if_low_quality!(candidacy, :bio)
      candidacy.update_columns(bio_status: "failed")
      EnrichmentRun.increment_counter(:skipped_count, @run.id)
      return
    end

    case result[:status]
    when :enriched
      candidacy.update_columns(bio_status: "generated")
      EnrichmentRun.increment_counter(:generated_count, @run.id)
    when :no_ballotpedia, :error
      candidacy.update_columns(bio_status: "failed")
      EnrichmentRun.increment_counter(:skipped_count, @run.id)
    else
      candidacy.update_columns(bio_status: "generated")
      EnrichmentRun.increment_counter(:generated_count, @run.id)
    end
  rescue Timeout::Error, StandardError => e
    vs_thread&.kill
    candidacy.update_columns(bio_status: "failed")
    EnrichmentRun.increment_counter(:skipped_count, @run.id)
    Rails.logger.warn("[EnrichmentRunJob] Failed to enrich #{candidacy.person.name}: #{e.class}: #{e.message}")
  end

  def enrich_from_vote_smart(candidacy, vote_smart_id)
    vs = VoteSmartService.new
    bio_data = vs.fetch_candidate_bio(vote_smart_id)
    if bio_data
      candidacy.update!(
        vote_smart_data: candidacy.vote_smart_data.merge("vote_smart_bio" => bio_data),
        data_sources: candidacy.data_sources.merge("vote_smart_bio" => { "enriched_at" => Time.current.iso8601 })
      )
    end

    ratings = vs.fetch_candidate_ratings(vote_smart_id)
    if ratings.present?
      candidacy.update!(
        vote_smart_data: candidacy.vote_smart_data.merge("ratings" => ratings),
        data_sources: candidacy.data_sources.merge("vote_smart_ratings" => { "enriched_at" => Time.current.iso8601 })
      )
    end
  rescue VoteSmartService::VoteSmartNotFoundError
    # No data available — not an error
  rescue VoteSmartService::VoteSmartError => e
    Rails.logger.warn("[EnrichmentRunJob] Vote Smart failed for #{candidacy.person.name}: #{e.message}")
  end

  def reject_if_low_quality!(record, field)
    value = record.send(field)
    return false unless value.present?

    if value.length < 50 || REFUSAL_PATTERNS.any? { |p| value.include?(p) }
      record.update!(field => nil)
      Rails.logger.warn("[EnrichmentRunJob] Rejected low-quality #{field} for #{record}: #{value.truncate(100)}")
      true
    else
      false
    end
  end
end
