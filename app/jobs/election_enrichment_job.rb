class ElectionEnrichmentJob < ApplicationJob
  include AsyncStatusSafetyNet

  queue_as :low

  def safety_net_record = @election
  def safety_net_status_field = :enrichment_status
  def safety_net_active_values = %w[generating]

  def perform(election_id, type)
    @election = Election.find(election_id)
    service = BallotpediaScraperService.new(verbose: false)

    case type
    when "bios"
      enrich_bios(@election, service)
    when "summaries"
      enrich_summaries(@election, service)
    else
      @election.update_columns(enrichment_status: "failed", enrichment_progress: "Unknown enrichment type: #{type}")
      Rails.logger.warn("[ElectionEnrichmentJob] Unknown type: #{type}")
      return
    end

    @election.update_columns(enrichment_status: "idle", enrichment_progress: "Done.")
  end

  private

  def enrich_bios(election, service)
    candidacies = election.candidacies.includes(:person).select { |c| c.person.bio.blank? }
    results = { enriched: 0, failed: 0, skipped: 0 }

    candidacies.each_with_index do |candidacy, i|
      election.update_columns(enrichment_progress: "Generating bio #{i + 1}/#{candidacies.size}: #{candidacy.person.name}...")

      result = Timeout.timeout(30) do
        service.enrich_person(candidacy.person, candidacy: candidacy)
      end
      case result[:status]
      when :enriched then results[:enriched] += 1
      when :no_ballotpedia, :error then results[:failed] += 1
      else results[:skipped] += 1
      end
    rescue Timeout::Error, StandardError => e
      results[:failed] += 1
      Rails.logger.warn("[ElectionEnrichmentJob] Failed to enrich bio for #{candidacy.person.name}: #{e.message}")
    end

    election.update_columns(enrichment_progress: "Bios: #{results[:enriched]} enriched, #{results[:failed]} failed, #{results[:skipped]} skipped")
    Rails.logger.info("[ElectionEnrichmentJob] Bio generation complete for election #{election.id}: #{results.inspect}")
  end

  def enrich_summaries(election, service)
    measures = election.ballot_measures.select { |m| m.plain_english_summary.blank? }
    results = { enriched: 0, failed: 0, skipped: 0 }

    measures.each_with_index do |measure, i|
      election.update_columns(enrichment_progress: "Generating summary #{i + 1}/#{measures.size}: #{measure.identifier}...")

      result = Timeout.timeout(30) do
        service.enrich_measure(measure)
      end
      case result[:status]
      when :enriched then results[:enriched] += 1
      when :no_ballotpedia, :error then results[:failed] += 1
      else results[:skipped] += 1
      end
    rescue Timeout::Error, StandardError => e
      results[:failed] += 1
      Rails.logger.warn("[ElectionEnrichmentJob] Failed to enrich summary for #{measure.identifier}: #{e.message}")
    end

    election.update_columns(enrichment_progress: "Summaries: #{results[:enriched]} enriched, #{results[:failed]} failed, #{results[:skipped]} skipped")
    Rails.logger.info("[ElectionEnrichmentJob] Summary generation complete for election #{election.id}: #{results.inspect}")
  end
end
