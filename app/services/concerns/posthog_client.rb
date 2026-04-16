# Shared PostHog API client for services that query PostHog.
#
# Usage:
#   class MyService
#     include PosthogClient
#
#     def self.posthog_timeout = 5  # override default 30s
#
#     def fetch_data
#       result = posthog_query("SELECT count() FROM events WHERE event = '$pageview'")
#       result.dig(:results, 0, 0)
#     end
#   end
#
module PosthogClient
  extend ActiveSupport::Concern

  API_BASE = "https://us.i.posthog.com".freeze
  PROJECT_ID = "301850".freeze

  class_methods do
    # Override in including class to change timeout (default 30s)
    def posthog_timeout
      30
    end
  end

  private

  def posthog_api_key
    @posthog_api_key ||= Rails.application.credentials.dig(:posthog, :api_key)
  end

  # Execute a HogQL query, returns parsed response hash with symbolized keys.
  # Raises on HTTP errors.
  def posthog_query(sql)
    posthog_request("/api/projects/#{PROJECT_ID}/query", {
      query: { kind: "HogQLQuery", query: sql }
    })
  end

  # Low-level POST to PostHog API. Returns parsed JSON with symbolized keys.
  # Raises on non-2xx responses.
  def posthog_request(endpoint, body)
    uri = URI("#{API_BASE}#{endpoint}")
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = self.class.posthog_timeout
    http.write_timeout = 30

    request = Net::HTTP::Post.new(uri)
    request["Authorization"] = "Bearer #{posthog_api_key}"
    request["Content-Type"] = "application/json"
    request.body = body.to_json

    response = http.request(request)

    unless response.is_a?(Net::HTTPSuccess)
      raise "PostHog API error: #{response.code} - #{response.body}"
    end

    JSON.parse(response.body, symbolize_names: true)
  end
end
