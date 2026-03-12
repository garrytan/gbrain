# Service to geocode addresses and lookup all district types via Cicero API
# https://www.cicerodata.com/api/
class CiceroDistrictService
  BASE_URL = "https://app.cicerodata.com/v3.1"

  class CiceroError < StandardError; end
  class RateLimitError < CiceroError; end
  class AuthenticationError < CiceroError; end

  def initialize(api_key: nil)
    @api_key = api_key ||
      Rails.application.credentials.dig(:cicero, :api_key) ||
      ENV["CICERO_API_KEY"]
    raise AuthenticationError, "CICERO_API_KEY not configured" if @api_key.blank?
  end

  # Main entry point - geocode address and get all districts
  # Returns: { lat:, lng:, districts:, ocd_ids:, county:, raw_response: }
  def lookup_address(address, city: nil, state: nil, country: "US")
    search_loc = [address, city, state, country].compact.join(", ")

    response = call_api("/legislative_district", {
      search_loc: search_loc,
      format: "json"
    })

    parse_response(response, state)
  end

  # Lookup by coordinates (if we already have lat/lng)
  def lookup_coordinates(lat:, lng:)
    response = call_api("/legislative_district", {
      lat: lat,
      lon: lng,
      format: "json"
    })

    parse_response(response, nil)
  end

  # Check remaining API credits
  def check_credits
    # Make a minimal call to check credits (uses 1 credit)
    response = call_api("/legislative_district", {
      lat: 37.7749,
      lon: -122.4194,
      format: "json",
      max: 1
    })

    response[:credit_balance]
  end

  # Determine the primary district based on location
  # Priority: city council > county supervisor > state assembly
  def determine_primary_district(districts, city: nil, county: nil)
    # San Francisco is both a city and county
    if city&.downcase&.include?("san francisco") || county&.downcase&.include?("san francisco")
      return { type: "sf_supervisor", code: districts["sf_supervisor"] || districts["local"] }
    end

    # Oakland
    if city&.downcase&.include?("oakland")
      return { type: "oakland_city_council", code: districts["local"] }
    end

    # Default to state assembly as primary
    state_assembly_key = districts.keys.find { |k| k.end_with?("_assembly") }
    if state_assembly_key
      return { type: state_assembly_key, code: districts[state_assembly_key] }
    end

    # Fallback to congressional
    if districts["us_congress"]
      return { type: "us_congress", code: districts["us_congress"] }
    end

    { type: nil, code: nil }
  end

  private

  def call_api(endpoint, params)
    url = "#{BASE_URL}#{endpoint}"
    params[:key] = @api_key

    uri = URI(url)
    uri.query = URI.encode_www_form(params)

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = 30

    request = Net::HTTP::Get.new(uri)
    request["Accept"] = "application/json"

    response = http.request(request)

    case response.code.to_i
    when 200
      parsed = JSON.parse(response.body)
      credit_balance = response["X-Cicero-Credit-Balance"]&.to_i
      { data: parsed, credit_balance: credit_balance }
    when 401, 403
      raise AuthenticationError, "Invalid API key or insufficient credits"
    when 429
      raise RateLimitError, "Rate limit exceeded (max 200/minute)"
    else
      raise CiceroError, "Cicero API error: #{response.code} - #{response.body}"
    end
  rescue Net::OpenTimeout, Net::ReadTimeout => e
    raise CiceroError, "Cicero API timeout: #{e.message}"
  rescue JSON::ParserError => e
    raise CiceroError, "Invalid JSON response: #{e.message}"
  end

  def parse_response(response, hint_state)
    data = response[:data]

    # Cicero nests districts under candidates[0].districts (address lookup)
    # or under results.districts (coordinate lookup)
    candidates = data.dig("response", "results", "candidates")
    raw_districts = data.dig("response", "results", "districts") ||
                    candidates&.first&.dig("districts")

    return nil if raw_districts.blank?

    districts = {}
    ocd_ids = []
    county = nil

    raw_districts.each do |d|
      # Legacy key format (for backward compat during transition)
      key = normalize_district_type(d["district_type"], d["state"] || hint_state)
      districts[key] = d["district_id"] if key

      # OCD ID — the canonical identifier going forward
      ocd_ids << d["ocd_id"] if d["ocd_id"].present?

      # Extract county from COUNTY district type
      if d["district_type"] == "COUNTY"
        county = d["label"]&.gsub(/ County$/i, "")
      end
    end

    ocd_ids.uniq!

    # Coordinates from the geocoded candidates array
    lat = nil
    lng = nil
    if candidates&.any?
      lat = candidates.first["y"]
      lng = candidates.first["x"]
      # match_subregion is more reliable for county than the COUNTY district label
      county ||= candidates.first["match_subregion"]&.gsub(/ County$/i, "")
    end

    {
      lat: lat,
      lng: lng,
      county: county,
      districts: districts,
      ocd_ids: ocd_ids,
      credit_balance: response[:credit_balance],
      raw_response: data
    }
  end

  # Normalize Cicero district types to our internal format
  # Cicero types: NATIONAL_UPPER, NATIONAL_LOWER, STATE_UPPER, STATE_LOWER, LOCAL, COUNTY, SCHOOL, etc.
  def normalize_district_type(cicero_type, state)
    state_prefix = state&.downcase || "unknown"

    case cicero_type
    when "NATIONAL_LOWER"
      "us_congress"
    when "NATIONAL_UPPER"
      "us_senate"
    when "STATE_LOWER"
      "#{state_prefix}_assembly"  # CA: ca_assembly, TX: tx_house, etc.
    when "STATE_UPPER"
      "#{state_prefix}_senate"
    when "LOCAL"
      # This could be city council, county supervisor, etc.
      # We'll need context to determine the specific type
      # For now, return a generic key that includes jurisdiction
      "local"
    when "LOCAL_EXEC"
      "local_exec"
    when "SCHOOL"
      "school_board"
    when "COUNTY"
      "#{state_prefix}_county"
    else
      # Return the raw type for unknown district types
      cicero_type&.downcase
    end
  end
end
