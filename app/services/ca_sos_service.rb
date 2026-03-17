# CA Secretary of State API client (parse-only, no DB writes).
# Returns structured hashes. ElectionDiscoveryService handles imports.
#
# API: https://api.sos.ca.gov/returns/{contest-type}
# Auth: None (fully public)
#
# QUIRKS:
#   - ALL numeric values are strings ("100.0" not 100.0)
#   - Data only exists during/after elections, returns empty between elections
#   - Inconsistent key casing: PascalCase, camelCase, kebab-case mixed
#   - Some timestamp fields contain <br /> HTML
#   - County keys are lowercase with hyphens: "san-francisco"
class CaSosService
  include HttpJsonClient

  BASE_URL = "https://api.sos.ca.gov/returns"

  # Fetch election reporting status.
  # Always responds (even between elections).
  # Returns: { reporting_pct:, precincts_reporting:, precincts_total:,
  #            voter_turnout:, sf: { ... }, statewide: { ... } }
  def fetch_status
    data = http_get("#{BASE_URL}/status")
    return { reporting_pct: nil } unless data.is_a?(Hash)

    statewide = data["statewide"]
    sf = data["san-francisco"]

    {
      reporting_pct: safe_decimal(statewide&.dig("precinctsReportingPercent")),
      precincts_reporting: safe_int(statewide&.dig("precinctsReporting")),
      precincts_total: safe_int(statewide&.dig("precinctsTotal")),
      voter_turnout: safe_int(statewide&.dig("voterTurnout")),
      voter_turnout_pct: safe_decimal(statewide&.dig("voterTurnoutPercentage")),
      last_updated: statewide&.dig("timestamp"),
      sf_reporting_pct: safe_decimal(sf&.dig("precinctsReportingPercent")),
      sf_precincts_reporting: safe_int(sf&.dig("precinctsReporting")),
      sf_precincts_total: safe_int(sf&.dig("precinctsTotal"))
    }
  rescue JSON::ParserError, Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED => e
    Rails.logger.warn "[CaSosService] fetch_status failed: #{e.class}: #{e.message}"
    { reporting_pct: nil }
  end

  # Fetch statewide ballot measure results.
  # Returns: [{ number:, name:, yes_votes:, yes_pct:, no_votes:, no_pct: }, ...]
  # Returns empty array when no active election.
  def fetch_ballot_measures
    parse_ballot_measures("#{BASE_URL}/ballot-measures")
  end

  # Fetch SF-specific ballot measure results.
  # Returns same shape as fetch_ballot_measures.
  def fetch_sf_measures
    parse_ballot_measures("#{BASE_URL}/ballot-measures/county/san-francisco")
  end

  # Fetch governor race results.
  # Returns: [{ candidate:, votes:, pct: }, ...]
  def fetch_governor_results
    data = http_get("#{BASE_URL}/governor")
    return [] unless data.is_a?(Hash)

    # Governor endpoint structure may differ; handle gracefully
    candidates = data["candidates"] || data["governor"] || []
    Array(candidates).map do |c|
      {
        candidate: c["Name"] || c["name"],
        votes: safe_int(c["votes"] || c["Votes"]),
        pct: safe_decimal(c["percent"] || c["Percent"])
      }
    end
  rescue JSON::ParserError, Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED => e
    Rails.logger.warn "[CaSosService] fetch_governor_results failed: #{e.class}: #{e.message}"
    []
  end

  private

  def parse_ballot_measures(url)
    data = http_get(url)
    return [] unless data.is_a?(Hash)

    measures = data["ballot-measures"] || []
    return [] if measures.empty?

    measures.map do |m|
      {
        number: m["Number"],
        name: m["Name"],
        yes_votes: safe_int(m["yesVotes"]),
        yes_pct: safe_decimal(m["yesPercent"]),
        no_votes: safe_int(m["noVotes"]),
        no_pct: safe_decimal(m["noPercent"])
      }
    end
  rescue JSON::ParserError, Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED => e
    Rails.logger.warn "[CaSosService] parse_ballot_measures failed: #{e.class}: #{e.message}"
    []
  end

  # CA SOS returns all numbers as strings. Cast safely.
  def safe_int(val)
    val&.to_s&.gsub(",", "")&.to_i
  end

  def safe_decimal(val)
    val&.to_s&.to_f
  end
end
