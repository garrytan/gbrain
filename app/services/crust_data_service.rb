require "net/http"
require "json"

class CrustDataService
  BASE_URL = "https://api.crustdata.com/screener/person/enrich".freeze

  class Error < StandardError; end
  class RateLimitError < Error; end

  def initialize
    @api_key = Rails.application.credentials.dig(:crustdata, :api_key)
    raise "CrustData API key not configured" if @api_key.blank?
  end

  # Enrich a person by LinkedIn URL
  # Returns parsed profile data or nil
  def enrich_by_linkedin_url(linkedin_url)
    enrich(linkedin_profile_url: linkedin_url)
  end

  # Enrich a person by business email address
  # CrustData parameter is "business_email" (not "email")
  # Returns parsed profile data or nil
  def enrich_by_email(email)
    enrich(business_email: email)
  end

  private

  # Shared HTTP enrichment logic
  #
  # enrich_by_email(email)            ──┐
  # enrich_by_linkedin_url(url)       ──┴──► enrich(**query_params) ──► HTTP GET api.crustdata.com
  #                                              │
  #                                              ├── 200 OK  → parse JSON → return Hash
  #                                              ├── 404     → return nil (no match)
  #                                              ├── 429     → raise RateLimitError
  #                                              ├── other   → raise Error
  #                                              └── bad JSON → raise Error
  def enrich(**query_params)
    uri = URI(BASE_URL)
    uri.query = URI.encode_www_form(query_params)

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = 30

    request = Net::HTTP::Get.new(uri)
    request["Authorization"] = "Token #{@api_key}"
    request["Accept"] = "application/json"

    Rails.logger.info("[CrustDataService] Enriching: #{query_params.inspect}")
    response = http.request(request)

    case response
    when Net::HTTPSuccess
      data = JSON.parse(response.body)
      # Response may be an array (one result per profile) or a hash
      result = data.is_a?(Array) ? data.first : data
      Rails.logger.info("[CrustDataService] Success: #{result&.dig('name') || 'unknown'}")
      result
    when Net::HTTPNotFound
      Rails.logger.info("[CrustDataService] No match found for: #{query_params.inspect}")
      nil
    when Net::HTTPTooManyRequests
      raise RateLimitError, "CrustData rate limited"
    else
      raise Error, "CrustData API error: #{response.code} - #{response.body.truncate(200)}"
    end
  rescue JSON::ParserError => e
    raise Error, "CrustData invalid response: #{e.message}"
  end
end
