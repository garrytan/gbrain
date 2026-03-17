# Vote Smart API client (parse-only, no DB writes).
# Returns structured hashes. ElectionDiscoveryService handles imports.
#
# New REST API: https://app.votesmart-api.org
# Auth: JWT Bearer token from POST /auth/login
#
# Typed exceptions for structured error handling:
#   VoteSmartAuthError     — 401 (expired/invalid token)
#   VoteSmartRateLimitError — 429
#   VoteSmartNotFoundError  — 404 (no data, not a hard error)
class VoteSmartService
  include HttpJsonClient

  class VoteSmartError < StandardError; end
  class VoteSmartAuthError < VoteSmartError; end
  class VoteSmartRateLimitError < VoteSmartError; end
  class VoteSmartNotFoundError < VoteSmartError; end

  BASE_URL = "https://app.votesmart-api.org".freeze

  def initialize
    @email = Rails.application.credentials.dig(:vote_smart, :email)
    @password = Rails.application.credentials.dig(:vote_smart, :password)
    # Also support legacy api_key for backward compat
    @api_key = Rails.application.credentials.dig(:vote_smart, :api_key)
    @token = nil
  end

  def configured?
    (@email.present? && @password.present?) || @api_key.present?
  end

  # ─── Discovery methods ─────────────────────────────────────────────

  # Fetch elections for a state/year.
  # Returns: [{ election_id:, name:, state_id:, year:, office_type_id: }, ...]
  def fetch_elections(state:, year:)
    data = api_get("/v1/elections/by-year-state", stateId: state, year: year)
    return [] unless data.is_a?(Hash)

    elections = data["data"] || []
    Array(elections).map do |e|
      stages = Array(e["stages"])
      primary = stages.find { |s| s["stageId"] == "P" }
      general = stages.find { |s| s["stageId"] == "G" }

      {
        election_id: e["id"],
        name: e["name"],
        state_id: e["stateId"],
        year: e["electionYear"]&.to_i,
        office_type_id: e["officeTypeId"],
        primary_date: primary&.dig("electionDate"),
        general_date: general&.dig("electionDate")
      }
    end
  end

  # Fetch candidates for a specific election.
  # Returns: [{ candidate_id:, name:, party:, office:, district:, status: }, ...]
  def fetch_candidates_by_election(election_id:)
    all_candidates = []
    page = 1

    loop do
      data = api_get("/v1/candidates/by-election", electionId: election_id, page: page, perPage: 50)
      break unless data.is_a?(Hash)

      candidates = data["data"] || []
      break if candidates.empty?

      candidates.each do |c|
        all_candidates << {
          candidate_id: c["id"]&.to_i,
          name: c["ballotName"] || [c["firstName"], c["lastName"]].compact.join(" "),
          party: c["electionParties"],
          office: c["electionOffice"],
          district: c["electionDistrictName"],
          status: c["electionStatus"]
        }
      end

      meta = data["meta"] || {}
      break if page >= (meta["lastPage"] || 1)
      page += 1
    end

    all_candidates
  end

  # Fetch ballot measures for a state/year.
  # Returns: [{ measure_id:, title:, code:, outcome: }, ...]
  def fetch_measures(state:, year:)
    data = api_get("/v1/measures/by-year-state", stateId: state, year: year)
    return [] unless data.is_a?(Hash)

    measures = data["data"] || []
    Array(measures).map do |m|
      {
        measure_id: m["id"],
        title: m["title"],
        code: m["code"],
        outcome: m["outcome"]
      }
    end
  end

  # ─── Existing methods (updated for new API) ────────────────────────

  # Fetch candidate biography.
  # Returns: hash with bio data, or nil if not found.
  def fetch_candidate_bio(candidate_id)
    data = api_get("/v1/candidatebios/#{candidate_id}")
    return nil unless data.is_a?(Hash)

    candidate = data.dig("data", "candidate") || data["data"]
    return nil unless candidate

    {
      name: [candidate["firstName"], candidate["middleName"], candidate["lastName"]].map(&:presence).compact.join(" "),
      party: candidate["electionParties"] || candidate["officeParties"],
      photo_url: candidate["photo"],
      birth_date: candidate["birthDate"],
      home_city: candidate["homeCity"],
      home_state: candidate["homeState"],
      gender: candidate["gender"],
      family: candidate["family"],
      education: extract_list(candidate["education"]),
      profession: extract_list(candidate["profession"]),
      political: extract_list(candidate["politicalExperience"] || candidate["political"])
    }
  rescue VoteSmartNotFoundError
    nil
  end

  # Fetch interest group ratings for a candidate (v2 endpoint includes SIG names).
  # Returns: [{ sig_name:, rating:, timespan:, category:, rating_name: }, ...]
  # Returns empty array when no ratings exist (404).
  def fetch_candidate_ratings(candidate_id)
    data = api_get("/v2/ratings/by-candidate", candidateId: candidate_id)
    return [] unless data.is_a?(Hash)

    ratings = data["data"] || []
    Array(ratings).map do |r|
      {
        sig_name: r.dig("sig", "name"),
        rating: r["ratingValue"]&.to_i,
        timespan: r["timeSpan"],
        category: r.dig("categories", 0, "name"),
        rating_name: r["ratingName"]
      }
    end
  rescue VoteSmartNotFoundError
    [] # No ratings for this candidate — not an error
  end

  # Search candidates for a specific office/state/year.
  # Returns: [{ candidate_id:, name:, party:, office:, state:, year: }, ...]
  def search_candidates(office_id:, state_id:, year:)
    data = api_get("/v1/candidates/by-office-state", officeId: office_id, stateId: state_id, year: year)
    return [] unless data.is_a?(Hash)

    candidates = data["data"] || []
    Array(candidates).map do |c|
      {
        candidate_id: c["candidateId"]&.to_i,
        name: c["ballotName"] || [c["firstName"], c["lastName"]].compact.join(" "),
        party: c["electionParties"],
        office: c["electionOffice"],
        state: c["electionStateId"],
        year: c["electionYear"]&.to_i
      }
    end
  rescue VoteSmartNotFoundError
    []
  end

  private

  def api_get(path, retried: false, **params)
    raise VoteSmartError, "Vote Smart API not configured" unless configured?
    throttle

    ensure_token!

    url = "#{BASE_URL}#{path}"
    http_get(url, params: params, headers: auth_headers, timeout: 20)
  rescue VoteSmartAuthError => e
    # Auto-retry once: clear token, re-authenticate, retry the request
    raise if retried
    Rails.logger.info "[VoteSmartService] Token expired on #{path}, re-authenticating..."
    @token = nil
    api_get(path, retried: true, **params)
  rescue Net::HTTPClientException, Net::HTTPServerException => e
    handle_http_error(e, path)
  rescue JSON::ParserError => e
    Rails.logger.warn "[VoteSmartService] JSON parse error on #{path}: #{e.message}"
    nil
  rescue Net::OpenTimeout, Net::ReadTimeout, SocketError, Errno::ECONNREFUSED => e
    Rails.logger.warn "[VoteSmartService] Network error on #{path}: #{e.class}: #{e.message}"
    raise VoteSmartError, "Network error: #{e.message}"
  end

  def ensure_token!
    return if @token.present?
    return if @email.blank? || @password.blank?

    uri = URI("#{BASE_URL}/auth/login")
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = 10

    request = Net::HTTP::Post.new(uri)
    request["Content-Type"] = "application/json"
    request.body = { email: @email, password: @password }.to_json

    response = http.request(request)
    body = JSON.parse(response.body)

    if response.code.to_i == 200 && body["access_token"]
      @token = body["access_token"]
    else
      raise VoteSmartAuthError, "Login failed: #{body['message'] || response.code}"
    end
  end

  def auth_headers
    if @token.present?
      { "Authorization" => "Bearer #{@token}" }
    elsif @api_key.present?
      {} # Legacy: key goes in query params via HttpJsonClient
    else
      {}
    end
  end

  def http_get(url, params: {}, headers: {}, timeout: 15)
    uri = URI(url)

    # For legacy API, add key to params
    if @api_key.present? && @token.blank?
      params = params.merge(key: @api_key, o: "JSON")
    end

    uri.query = URI.encode_www_form(params) if params.any?

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = (uri.scheme == "https")
    http.open_timeout = timeout
    http.read_timeout = timeout

    request = Net::HTTP::Get.new(uri)
    headers.each { |k, v| request[k] = v }
    request["Accept"] = "application/json"

    response = http.request(request)

    case response.code.to_i
    when 200..299
      JSON.parse(response.body)
    when 401
      @token = nil # Clear cached token
      raise VoteSmartAuthError, "API authentication failed"
    when 404
      raise VoteSmartNotFoundError, "#{uri.path} not found"
    when 429
      raise VoteSmartRateLimitError, "Rate limited"
    else
      raise VoteSmartError, "API error #{response.code}: #{response.body.to_s.truncate(200)}"
    end
  end

  def handle_http_error(error, path)
    Rails.logger.warn "[VoteSmartService] HTTP error on #{path}: #{error.class}: #{error.message}"
    raise VoteSmartError, "HTTP error: #{error.message}"
  end

  def throttle
    delay = ENV.fetch("VOTE_SMART_DELAY", "0.5").to_f
    sleep(delay) if delay > 0
  end

  def extract_list(data)
    return [] if data.blank?
    Array(data).map { |item| item.is_a?(Hash) ? (item["fullText"] || item["title"] || item.values.first) : item.to_s }
  end
end
