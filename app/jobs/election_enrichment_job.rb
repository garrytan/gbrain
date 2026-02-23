class ElectionEnrichmentJob < ApplicationJob
  queue_as :low

  def perform(election_id, type)
    election = Election.find(election_id)
    service = BallotpediaScraperService.new(verbose: false)

    case type
    when "bios"
      enrich_bios(election, service)
    when "summaries"
      enrich_summaries(election, service)
    else
      Rails.logger.warn("[ElectionEnrichmentJob] Unknown type: #{type}")
    end
  end

  private

  def enrich_bios(election, service)
    candidacies = election.candidacies.includes(:person).select { |c| c.person.bio.blank? }
    results = { enriched: 0, failed: 0, skipped: 0 }

    candidacies.each do |candidacy|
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

    Rails.logger.info("[ElectionEnrichmentJob] Bio generation complete for election #{election.id}: #{results.inspect}")
  end

  def enrich_summaries(election, service)
    measures = election.ballot_measures.select { |m| m.plain_english_summary.blank? }
    results = { enriched: 0, failed: 0, skipped: 0 }

    measures.each do |measure|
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

    Rails.logger.info("[ElectionEnrichmentJob] Summary generation complete for election #{election.id}: #{results.inspect}")
  end
end
