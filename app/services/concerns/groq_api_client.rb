# Shared HTTP client for Groq's OpenAI-compatible chat completions API.
#
# Provides low-level HTTP POST, error classification, and retry logic.
# Each consumer includes this concern and builds its own request body
# and parses its own response format.
#
# Consumers:
#   GroqClusterService  — editorial clustering (tool_call response)
#   GroqQuerySimplifier — Captain search query simplification (text response)
#
# Pipeline:
#   Consumer builds body (model, messages, tools, max_tokens)
#     │
#     ▼
#   groq_request_with_retry(body, timeout:, max_retries:)
#     │ wraps groq_post with retry on transient errors
#     ▼
#   groq_post(body, timeout:)
#     │ Net::HTTP POST → Groq API
#     │ classifies response codes → Error subclasses
#     ▼
#   Parsed JSON Hash (or nil on failure)
#     │
#     ▼
#   Consumer parses response (tool_calls, text, etc.)
#
module GroqApiClient
  extend ActiveSupport::Concern

  API_URL = "https://api.groq.com/openai/v1/chat/completions"

  class Error < StandardError; end
  class ParseError < Error; end
  class RateLimitError < Error; end

  # Transient errors safe to retry
  TRANSIENT_ERRORS = [
    Net::ReadTimeout, Net::OpenTimeout, Errno::ECONNREFUSED,
    Errno::ECONNRESET, Errno::ETIMEDOUT
  ].freeze

  included do
    include VerboseLogging
  end

  private

  def groq_api_key
    @groq_api_key ||= Rails.application.credentials.dig(:groq, :api_key)
  end

  # Low-level HTTP POST to Groq API. Returns parsed JSON Hash.
  # Raises GroqApiClient::Error subclasses on failure.
  def groq_post(body, timeout:)
    uri = URI(API_URL)
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.read_timeout = timeout
    http.open_timeout = [timeout, 5].min

    request = Net::HTTP::Post.new(uri)
    request["Content-Type"] = "application/json"
    request["Authorization"] = "Bearer #{groq_api_key}"
    request.body = body.to_json

    response = http.request(request)

    case response.code.to_i
    when 200
      JSON.parse(response.body)
    when 429
      raise RateLimitError, "Groq API rate limited (429)"
    when 400..499
      raise Error, "Groq API client error (#{response.code}): #{response.body.to_s.truncate(200)}"
    when 500..599
      raise Error, "Groq API server error (#{response.code})"
    else
      raise Error, "Groq API unexpected response (#{response.code})"
    end
  rescue JSON::ParserError => e
    raise ParseError, "Groq response not valid JSON: #{e.message}"
  end

  # Wraps groq_post with retry logic. Returns parsed JSON Hash or nil on any failure.
  # RateLimitError and ParseError are not retried. Transient network errors are retried
  # up to max_retries times.
  def groq_request_with_retry(body, timeout:, max_retries:)
    attempt = 0
    begin
      attempt += 1
      groq_post(body, timeout: timeout)
    rescue RateLimitError => e
      log "[#{self.class.name}] rate limited, skipping: #{e.message}"
      nil
    rescue ParseError => e
      log "[#{self.class.name}] parse error, skipping: #{e.message}"
      nil
    rescue *TRANSIENT_ERRORS => e
      if attempt <= max_retries
        log "[#{self.class.name}] attempt #{attempt} failed: #{e.class}. Retrying..."
        retry
      end
      log "[#{self.class.name}] FAILED after #{attempt} attempts: #{e.class}: #{e.message}"
      nil
    rescue Error => e
      log "[#{self.class.name}] non-retryable error: #{e.class}: #{e.message}"
      nil
    end
  end
end
