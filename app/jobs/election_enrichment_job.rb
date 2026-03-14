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

    update_enrichment_counters(total: candidacies.size, completed: 0)
    log "Generating bios for #{candidacies.size} candidates..."

    candidacies.each_with_index do |candidacy, i|
      label = "Bio #{i + 1}/#{candidacies.size}: #{candidacy.person.name}"
      update_progress(nil, "Generating #{label}...")
      log "  #{label}..."

      # Fetch Vote Smart and Ballotpedia in parallel
      vote_smart_id = candidacy.vote_smart_id || candidacy.person.vote_smart_id
      vs_thread = nil
      if vote_smart_id.present?
        log "    fetching Vote Smart data..."
        vs_thread = Thread.new { enrich_from_vote_smart(candidacy, vote_smart_id) }
      end

      log "    scraping Ballotpedia..."
      result = Timeout.timeout(60) do
        vs_thread&.join # Wait for Vote Smart before bio generation
        service.enrich_person(candidacy.person, candidacy: candidacy, force: @force)
      end

      if result[:status] == :enriched && reject_if_low_quality!(candidacy, :bio)
        results[:failed] += 1
        log "    ✗ rejected low-quality bio"
        next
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
      vs_thread&.kill
      results[:failed] += 1
      log "    ✗ #{e.class}: #{e.message}"
      Rails.logger.warn("[ElectionEnrichmentJob] Failed to enrich bio for #{candidacy.person.name}: #{e.message}")
    ensure
      increment_enrichment_counter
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

      if result[:status] == :enriched && reject_if_low_quality!(measure, :plain_english_summary)
        results[:failed] += 1
        log "    ✗ rejected low-quality summary"
        next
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
    scope = Candidacy.joins(:race).where(races: { verified: true }).includes(:person)
    scope = scope.where("candidacies.bio IS NULL OR candidacies.bio = ''") unless @force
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

  def update_enrichment_counters(total:, completed:)
    return unless @election
    @election.update_columns(candidates_enrichment_total: total, candidates_enriched: completed)
  end

  def increment_enrichment_counter
    return unless @election
    Election.where(id: @election.id).update_all("candidates_enriched = candidates_enriched + 1")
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
    Rails.logger.warn("[ElectionEnrichmentJob] Vote Smart enrichment failed for #{candidacy.person.name}: #{e.message}")
  end

  def reject_if_low_quality!(record, field)
    value = record.send(field)
    return false unless value.present?

    if value.length < 50 || REFUSAL_PATTERNS.any? { |p| value.include?(p) }
      record.update!(field => nil)
      Rails.logger.warn("[ElectionEnrichmentJob] Rejected low-quality #{field} for #{record}: #{value.truncate(100)}")
      true
    else
      false
    end
  end
end
