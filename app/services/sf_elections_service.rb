# SF Elections SODA API client (parse-only, no DB writes).
# Returns structured hashes. ElectionDiscoveryService handles imports.
#
# API: https://data.sfgov.org/resource/{dataset-id}.json
# Auth: None
#
# SODA JSON endpoints only. TXT/Excel file downloads deferred.
#
# QUIRKS:
#   - vote_counts_yes/no are comma-formatted strings ("158,391")
#   - percent_vote_yes/no are decimal fractions (0.0-1.0), not percentages
#   - pass_fail: "P" = passed, "F" = failed
#   - voter_information_pamphlet is nested {"url": "..."}
#   - Year filtering: $where=year='YYYY' (not date_extract_y)
class SfElectionsService
  include HttpJsonClient

  BASE_URL = "https://data.sfgov.org/resource"

  # Ballot propositions dataset (1907-present)
  BALLOT_PROPS_DATASET = "88s2-6ua9"

  # Campaign finance dataset
  CAMPAIGN_FINANCE_DATASET = "sv2b-bdbj"

  # Fetch SF ballot propositions for a given year.
  # Returns: [{ letter:, title:, description:, kind:, placed_by:,
  #             passed:, yes_votes:, no_votes:, yes_pct:, no_pct:,
  #             date:, threshold: }, ...]
  # Returns empty array on error.
  def fetch_ballot_props(year)
    raise ArgumentError, "year is required" unless year
    year = validate_year!(year)

    data = http_get(
      "#{BASE_URL}/#{BALLOT_PROPS_DATASET}.json",
      params: {
        "$where" => "year='#{year}'",
        "$limit" => "50",
        "$order" => "propletter ASC"
      }
    )

    return [] if data.is_a?(Hash) && data["error"]
    return [] unless data.is_a?(Array)

    data.map do |prop|
      {
        letter: prop["propletter"],
        title: prop["proptitle"],
        description: prop["description"],
        kind: prop["kind"],
        placed_by: prop["howplaced"],
        passed: prop["pass_fail"] == "P",
        yes_votes: parse_comma_int(prop["vote_counts_yes"]),
        no_votes: parse_comma_int(prop["vote_counts_no"]),
        yes_pct: fraction_to_pct(prop["percent_vote_yes"]),
        no_pct: fraction_to_pct(prop["percent_vote_no"]),
        date: prop["date"]&.then { |d| Date.parse(d) rescue nil },
        threshold: prop["percent_required_to_pass"],
        pamphlet_url: prop.dig("voter_information_pamphlet", "url")
      }
    end
  rescue JSON::ParserError, Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED => e
    Rails.logger.warn "[SfElectionsService] fetch_ballot_props failed: #{e.class}: #{e.message}"
    []
  end

  # Fetch campaign finance contributions for a candidate in a given year.
  # Returns: [{ contributor:, amount:, date:, ... }, ...]
  # Returns empty array on error.
  def fetch_campaign_finance(candidate, year)
    raise ArgumentError, "candidate and year are required" unless candidate && year
    year = validate_year!(year)
    candidate = sanitize_soql_string(candidate)

    data = http_get(
      "#{BASE_URL}/#{CAMPAIGN_FINANCE_DATASET}.json",
      params: {
        "$where" => "candidate='#{candidate}' AND election_year='#{year}'",
        "$limit" => "100",
        "$order" => "date DESC"
      }
    )

    return [] if data.is_a?(Hash) && data["error"]
    return [] unless data.is_a?(Array)

    data.map do |row|
      {
        contributor: row["contributor"],
        amount: row["amount"]&.to_f,
        date: row["date"],
        type: row["type"],
        candidate: row["candidate"]
      }
    end
  rescue JSON::ParserError, Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED => e
    Rails.logger.warn "[SfElectionsService] fetch_campaign_finance failed: #{e.class}: #{e.message}"
    []
  end

  private

  def validate_year!(year)
    year = year.to_s
    raise ArgumentError, "year must be a 4-digit year" unless year.match?(/\A\d{4}\z/)
    year
  end

  # Strip characters that could enable SoQL injection.
  # Allows: letters, digits, spaces, hyphens, periods, commas, apostrophes.
  def sanitize_soql_string(value)
    value.to_s.gsub(/[^a-zA-Z0-9\s\-\.\,\']/, "")
  end

  # "158,391" → 158391
  def parse_comma_int(val)
    val&.to_s&.gsub(",", "")&.to_i
  end

  # "0.7038943031983681" → 70.4 (decimal fraction to percentage)
  def fraction_to_pct(val)
    return nil unless val
    (val.to_f * 100).round(1)
  end
end
