# frozen_string_literal: true

# HTTP client for the Mosaic video editing API.
#
# Self-contained HTTP methods following FirecrawlService error pattern.
# Does NOT use HttpJsonClient (no POST, no error classification).
#
# ERROR HIERARCHY
# ===============
#
#   MosaicApiError (base)
#   ├── MosaicAuthError (401)
#   ├── MosaicRateLimitError (429)
#   ├── MosaicClientError (4xx)
#   └── MosaicServerError (5xx)
#
class MosaicApiService
  BASE_URL = "https://api.mosaic.so"
  OPEN_TIMEOUT = 10  # seconds
  READ_TIMEOUT = 30  # seconds

  # Mosaic serves output videos from GCS signed URLs
  MOSAIC_ALLOWED_DOMAINS = %w[mosaic.so videos.mosaic.so cdn.mosaic.so].freeze
  # GCS bucket prefix for Mosaic output videos
  MOSAIC_GCS_BUCKET_PREFIXES = %w[/mosaic/ /mosaic-].freeze

  class MosaicApiError < StandardError
    attr_reader :status_code
    def initialize(message, status_code: nil)
      @status_code = status_code
      super(message)
    end
  end

  class MosaicAuthError < MosaicApiError; end
  class MosaicRateLimitError < MosaicApiError; end
  class MosaicClientError < MosaicApiError; end
  class MosaicServerError < MosaicApiError; end

  def initialize
    @api_key = Rails.application.credentials.dig(:mosaic, :api_key)
    raise MosaicAuthError.new("Mosaic API key not configured") unless @api_key.present?
  end

  # POST /agent/{agent_id}/run → { "run_id" => "..." }
  def run_agent(agent_id:, video_urls:, callback_url:, update_params: {}, ignore_nodes: [])
    body = {
      video_urls: video_urls,
      callback_url: callback_url,
      update_params: update_params,
      ignore_nodes: ignore_nodes
    }

    post("/agent/#{agent_id}/run", body)
  end

  # GET /agent_run/{run_id} → { "status", "outputs", "node_status_counts" }
  def get_agent_run(run_id:)
    get("/agent_run/#{run_id}")
  end

  # GET /credits → { "credits" => { "balance" => ... } }
  def get_credits
    get("/credits")
  end

  # Validate that a URL points to an allowed Mosaic domain (SSRF protection).
  # GCS URLs (storage.googleapis.com) are only allowed if the path starts with
  # a known Mosaic bucket prefix — prevents open redirect to arbitrary GCS buckets.
  def self.validate_mosaic_url!(url)
    uri = URI.parse(url)
    host = uri.host&.downcase

    if host == "storage.googleapis.com"
      path = uri.path.to_s
      unless MOSAIC_GCS_BUCKET_PREFIXES.any? { |prefix| path.start_with?(prefix) }
        raise MosaicClientError.new("GCS URL not from Mosaic bucket: #{path}", status_code: 400)
      end
    elsif !(host && MOSAIC_ALLOWED_DOMAINS.any? { |d| host == d || host.end_with?(".#{d}") })
      raise MosaicClientError.new("URL not from Mosaic domain: #{host}", status_code: 400)
    end
  rescue URI::InvalidURIError => e
    raise MosaicClientError.new("Invalid URL: #{e.message}", status_code: 400)
  end

  private

  def get(path)
    response = connection.get(path)
    handle_response(response)
  end

  def post(path, body)
    response = connection.post(path, body)
    handle_response(response)
  end

  def connection
    @connection ||= Faraday.new(url: BASE_URL) do |f|
      f.request :json
      f.response :json
      f.adapter Faraday.default_adapter
      f.options.timeout = READ_TIMEOUT
      f.options.open_timeout = OPEN_TIMEOUT
      f.headers["Authorization"] = "Bearer #{@api_key}"
    end
  end

  def handle_response(response)
    case response.status
    when 200..299
      response.body
    when 401
      raise MosaicAuthError.new("Authentication failed", status_code: 401)
    when 429
      raise MosaicRateLimitError.new("Rate limited by Mosaic API", status_code: 429)
    when 400..499
      raise MosaicClientError.new(
        "Mosaic API error: #{response.status} - #{response.body}",
        status_code: response.status
      )
    when 500..599
      raise MosaicServerError.new(
        "Mosaic server error: #{response.status} - #{response.body}",
        status_code: response.status
      )
    else
      raise MosaicApiError.new(
        "Unexpected response: #{response.status} - #{response.body}",
        status_code: response.status
      )
    end
  end
end
