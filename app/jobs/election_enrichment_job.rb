class ElectionEnrichmentJob < ApplicationJob
  include AsyncStatusSafetyNet

  queue_as :low

  REFUSAL_PATTERNS = ["I don't have", "I cannot", "I'm unable", "As an AI", "I apologize"].freeze

  def safety_net_record = @election
  def safety_net_status_field = :enrichment_status
  def safety_net_active_values = %w[generating]

  # election_id is optional — if nil, enriches all verified candidates/measures globally
  # verbose: true prints progress to stdout (for rake task usage)
  def perform(election_id = nil, type = "all", verbose: false, force: false, candidacy_id: nil)
    @election = Election.find(election_id) if election_id
    @verbose = verbose
    @force = force
    @candidacy_id = candidacy_id
    service = BallotpediaScraperService.new(verbose: false)

    case type
    when "bios"
      enrich_bios(service)
    when "summaries"
      enrich_summaries(service)
    when "all"
      enrich_bios(service)
      enrich_summaries(service)
    else
      update_progress("failed", "Unknown enrichment type: #{type}")
      Rails.logger.warn("[ElectionEnrichmentJob] Unknown type: #{type}")
      return
    end

    update_progress("idle", "Done.")
  end

  private

  def enrich_bios(service)
    candidacies = verified_candidacies_missing_bios
    results = { enriched: 0, failed: 0, skipped: 0 }

    log "Generating bios for #{candidacies.size} candidates..."

    candidacies.each_with_index do |candidacy, i|
      label = "Bio #{i + 1}/#{candidacies.size}: #{candidacy.person.name}"
      update_progress(nil, "Generating #{label}...")
      log "  #{label}..."

      # Vote Smart structured data (if ID available from discovery)
      if candidacy.person.vote_smart_id.present?
        log "    fetching Vote Smart data..."
        enrich_from_vote_smart(candidacy.person)
      end

      log "    scraping Ballotpedia..."
      result = Timeout.timeout(60) do
        service.enrich_person(candidacy.person, candidacy: candidacy, force: @force)
      end

      if result[:status] == :enriched
        reject_if_low_quality!(candidacy.person, :bio)
      end

      case result[:status]
      when :enriched
        results[:enriched] += 1
        log "    ✓ enriched"
      when :no_ballotpedia, :error
        results[:failed] += 1
        log "    ✗ #{result[:status]}"
      else
        results[:skipped] += 1
        log "    - skipped"
      end
    rescue Timeout::Error, StandardError => e
      results[:failed] += 1
      log "    ✗ #{e.class}: #{e.message}"
      Rails.logger.warn("[ElectionEnrichmentJob] Failed to enrich bio for #{candidacy.person.name}: #{e.message}")
    end

    summary = "Bios: #{results[:enriched]} enriched, #{results[:failed]} failed, #{results[:skipped]} skipped"
    update_progress(nil, summary)
    log summary
    Rails.logger.info("[ElectionEnrichmentJob] Bio generation complete: #{results.inspect}")
  end

  def enrich_summaries(service)
    measures = verified_measures_missing_summaries
    results = { enriched: 0, failed: 0, skipped: 0 }

    log "Generating summaries for #{measures.size} measures..."

    measures.each_with_index do |measure, i|
      label = "Summary #{i + 1}/#{measures.size}: #{measure.identifier}"
      update_progress(nil, "Generating #{label}...")
      log "  #{label}..."

      result = Timeout.timeout(30) do
        service.enrich_measure(measure)
      end

      if result[:status] == :enriched
        reject_if_low_quality!(measure, :plain_english_summary)
      end

      case result[:status]
      when :enriched
        results[:enriched] += 1
        log "    ✓ enriched"
      when :no_ballotpedia, :error
        results[:failed] += 1
        log "    ✗ #{result[:status]}"
      else
        results[:skipped] += 1
        log "    - skipped"
      end
    rescue Timeout::Error, StandardError => e
      results[:failed] += 1
      log "    ✗ #{e.class}: #{e.message}"
      Rails.logger.warn("[ElectionEnrichmentJob] Failed to enrich summary for #{measure.identifier}: #{e.message}")
    end

    summary = "Summaries: #{results[:enriched]} enriched, #{results[:failed]} failed, #{results[:skipped]} skipped"
    update_progress(nil, summary)
    log summary
    Rails.logger.info("[ElectionEnrichmentJob] Summary generation complete: #{results.inspect}")
  end

  def verified_candidacies_missing_bios
    if @candidacy_id
      return Candidacy.where(id: @candidacy_id).includes(:person).to_a
    end
    scope = Candidacy.joins(:race, :person).where(races: { verified: true }).includes(:person)
    scope = scope.where("people.bio IS NULL OR people.bio = ''") unless @force
    scope = scope.where(races: { election_id: @election.id }) if @election
    scope.to_a
  end

  def verified_measures_missing_summaries
    scope = BallotMeasure.verified.where("plain_english_summary IS NULL OR plain_english_summary = ''")
    scope = scope.where(election_id: @election.id) if @election
    scope.to_a
  end

  def log(msg)
    puts msg if @verbose
  end

  def update_progress(status, message)
    return unless @election
    updates = { enrichment_progress: message }
    updates[:enrichment_status] = status if status
    @election.update_columns(updates)
  end

  def enrich_from_vote_smart(person)
    vs = VoteSmartService.new
    bio_data = vs.fetch_candidate_bio(person.vote_smart_id)
    if bio_data
      person.update!(
        interest_group_ratings: person.interest_group_ratings.merge("vote_smart_bio" => bio_data),
        data_sources: person.data_sources.merge("vote_smart_bio" => { "enriched_at" => Time.current.iso8601 })
      )
    end

    ratings = vs.fetch_candidate_ratings(person.vote_smart_id)
    if ratings.present?
      person.update!(
        interest_group_ratings: person.interest_group_ratings.merge("ratings" => ratings),
        data_sources: person.data_sources.merge("vote_smart_ratings" => { "enriched_at" => Time.current.iso8601 })
      )
    end
  rescue VoteSmartService::VoteSmartNotFoundError
    # No data available — not an error
  rescue VoteSmartService::VoteSmartError => e
    Rails.logger.warn("[ElectionEnrichmentJob] Vote Smart enrichment failed for #{person.name}: #{e.message}")
  end

  def reject_if_low_quality!(record, field)
    value = record.send(field)
    return unless value.present?

    if value.length < 50 || REFUSAL_PATTERNS.any? { |p| value.include?(p) }
      record.update!(field => nil)
      Rails.logger.warn("[ElectionEnrichmentJob] Rejected low-quality #{field} for #{record}: #{value.truncate(100)}")
    end
  end
end
