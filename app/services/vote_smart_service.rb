# Vote Smart API client (parse-only, no DB writes).
# Returns structured hashes. ElectionSyncService handles imports.
#
# API: http://api.votesmart.org/{Class}.{method}?key={key}&o=JSON
# Auth: API key in query param. Free for civic use.
# Register: https://votesmart.org/share/api
#
# Response nesting:
#   bio.candidate.firstName    (deeply nested)
#   candidateRating.rating[]   (array inside wrapper)
#   candidateList.candidate[]  (array inside wrapper)
class VoteSmartService
  include HttpJsonClient

  BASE_URL = "http://api.votesmart.org"

  def initialize(api_key: nil)
    @api_key = api_key ||
      Rails.application.credentials.dig(:vote_smart, :api_key)
  end

  # Fetch candidate biography.
  # Returns: { name:, party:, photo_url:, birth_date:, home_city:, home_state:,
  #            education: [...], profession: [...], political: [...] }
  # Returns nil on error or missing candidate.
  def fetch_candidate_bio(candidate_id)
    data = api_call("CandidateBio.getBio", candidateId: candidate_id)
    return nil unless data

    candidate = data.dig("bio", "candidate")
    return nil unless candidate

    {
      name: [candidate["firstName"], candidate["middleName"], candidate["lastName"]].map(&:presence).compact.join(" "),
      party: extract_party(candidate),
      photo_url: candidate["photo"],
      birth_date: candidate["birthDate"],
      home_city: candidate["homeCity"],
      home_state: candidate["homeState"],
      gender: candidate["gender"],
      family: candidate["family"],
      education: Array(candidate["education"]).map { |e| e["fullText"] },
      profession: Array(candidate["profession"]).map { |p| p["fullText"] },
      political: Array(candidate["political"]).map { |p| p["fullText"] }
    }
  end

  # Fetch interest group ratings for a candidate.
  # Returns: [{ sig_name:, rating:, timespan:, category: }, ...]
  # Returns empty array on error.
  def fetch_candidate_ratings(candidate_id)
    data = api_call("Rating.getCandidateRating", candidateId: candidate_id)
    return [] unless data

    ratings = data.dig("candidateRating", "rating")
    return [] unless ratings

    Array(ratings).map do |r|
      categories = r.dig("categories", "category")
      category = case categories
      when Array then categories.first&.dig("name")
      when Hash then categories["name"]
      end

      {
        sig_name: r["sigName"],
        rating: r["rating"]&.to_i,
        timespan: r["timespan"],
        category: category,
        rating_name: r["ratingName"]
      }
    end
  end

  # Search candidates for a specific office/state/year.
  # Returns: [{ candidate_id:, name:, party:, office:, year: }, ...]
  # Returns empty array on error.
  def search_candidates(office_id:, state_id:, year:)
    throttle
    data = api_call("Candidates.getByOfficeState", officeId: office_id, stateId: state_id, year: year)
    return [] unless data

    candidates = data.dig("candidateList", "candidate")
    return [] unless candidates

    Array(candidates).map do |c|
      {
        candidate_id: c["candidateId"]&.to_i,
        name: [c["firstName"], c["middleName"], c["lastName"]].map(&:presence).compact.join(" "),
        party: c["electionParties"],
        office: c["electionOffice"],
        state: c["electionStateId"],
        year: c["electionYear"]&.to_i
      }
    end
  end

  def configured?
    @api_key.present?
  end

  private

  def api_call(method, **params)
    return nil unless configured?
    throttle

    url = "#{BASE_URL}/#{method}"
    all_params = params.merge(key: @api_key, o: "JSON")

    response = http_get(url, params: all_params)

    # Vote Smart returns {"error": {"errorMessage": "..."}} on errors
    if response.is_a?(Hash) && response["error"]
      Rails.logger.warn "[VoteSmartService] API error: #{response.dig("error", "errorMessage")}"
      return nil
    end

    response
  rescue JSON::ParserError, Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED => e
    Rails.logger.warn "[VoteSmartService] Request failed: #{e.class}: #{e.message}"
    nil
  end

  def throttle
    delay = ENV.fetch("VOTE_SMART_DELAY", "0.5").to_f
    sleep(delay) if delay > 0
  end

  def extract_party(candidate)
    # Try multiple fields where party might be stored
    candidate["officeParties"].presence || candidate["electionParties"].presence
  end
end
