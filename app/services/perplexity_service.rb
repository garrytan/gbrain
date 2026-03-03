# Perplexity Sonar API for grounded fact-checking verification.
#
# Uses the sonar model (cheapest, includes web search) to verify factual claims
# with cited sources. Returns a grounded answer + citation URLs.
#
# Class-method service following CaptainService/WebSearchService pattern.
# Faraday HTTP, retry on 429/timeout, defensive response parsing.
#
# Cost: ~$1/1M input, ~$1/1M output, ~$5/1K searches.
# Per fact-check: ~$0.10-0.15 (15-25 claims × 1 call each).
#
# Usage:
#   PerplexityService.verify_claim("OpenAI restricts OAuth scopes")
#   # => { answer: "OpenAI does restrict...", citations: ["https://..."] }
#
#   PerplexityService.available?
#   # => true if API key is configured
#
class PerplexityService
  class Error < StandardError; end

  class RateLimitError < Error
    attr_reader :retry_after
    def initialize(message, retry_after: nil)
      @retry_after = retry_after
      super(message)
    end
  end

  API_URL = "https://api.perplexity.ai/chat/completions"
  MODEL = "sonar"
  MAX_RETRIES = 2
  BASE_DELAY = 2 # seconds
  TIMEOUT = 30 # seconds
  OPEN_TIMEOUT = 10 # seconds

  TRANSIENT_ERRORS = [
    Errno::ECONNREFUSED, Errno::ECONNRESET, Errno::ETIMEDOUT,
    Timeout::Error, Net::OpenTimeout, Net::ReadTimeout,
    Faraday::TimeoutError, Faraday::ConnectionFailed
  ].freeze

  SYSTEM_PROMPT = <<~PROMPT.strip
    You are a fact-checker. For the given claim, determine whether it is TRUE, FALSE, or UNVERIFIABLE based on current evidence.
    Be specific and cite your sources. Keep your answer concise (2-4 sentences).
    If the claim contains specific numbers, dates, or quotes, verify those details exactly.
  PROMPT

  class << self
    def available?
      api_key_configured?
    rescue StandardError
      false
    end

    # Verify a factual claim using Perplexity's grounded search.
    #
    # @param claim_text [String] The factual claim to verify
    # @param context [String, nil] Optional surrounding context for the claim
    # @return [Hash] { answer:, citations: [] }
    def verify_claim(claim_text, context: nil)
      raise Error, "Perplexity API key not configured" unless api_key_configured?
      raise Error, "Claim text cannot be blank" if claim_text.blank?

      user_content = "Claim: #{claim_text}"
      user_content += "\nContext: #{context}" if context.present?

      Rails.logger.info "[PerplexityService] verify_claim: #{claim_text.truncate(80)}"

      response = call_api_with_retry(user_content)

      answer = response.dig("choices", 0, "message", "content").to_s.strip
      citations = Array(response["citations"]).select(&:present?)
      usage = response["usage"] || {}

      Rails.logger.info "[PerplexityService] result: #{answer.size} chars, #{citations.size} citations, " \
                        "tokens: #{usage["prompt_tokens"]}/#{usage["completion_tokens"]}"

      { answer: answer, citations: citations, usage: usage }
    rescue *TRANSIENT_ERRORS => e
      Rails.logger.warn "[PerplexityService] Transient error: #{e.class}: #{e.message}"
      { answer: "", citations: [], usage: {} }
    end

    private

    def api_key_configured?
      api_key.present?
    end

    def api_key
      @api_key ||= Rails.application.credentials.dig(:perplexity, :api_key) ||
                    ENV["PERPLEXITY_API_KEY"]
    end

    def call_api_with_retry(user_content)
      attempts = 0

      begin
        attempts += 1
        raw = connection.post do |req|
          req.body = {
            model: MODEL,
            messages: [
              { role: "system", content: SYSTEM_PROMPT },
              { role: "user", content: user_content }
            ]
          }
        end

        case raw.status
        when 200..299
          raw.body
        when 429
          retry_after = raw.headers["retry-after"]&.to_i
          raise RateLimitError.new("Rate limited (429)", retry_after: retry_after)
        when 400..499
          raise Error, "Client error #{raw.status}: #{raw.body.to_s.truncate(200)}"
        else
          raise Error, "Server error #{raw.status}: #{raw.body.to_s.truncate(200)}"
        end
      rescue RateLimitError, *TRANSIENT_ERRORS => e
        if attempts <= MAX_RETRIES
          delay = e.is_a?(RateLimitError) && e.retry_after ? e.retry_after : BASE_DELAY * (2**(attempts - 1))
          Rails.logger.warn "[PerplexityService] Retry #{attempts}/#{MAX_RETRIES} in #{delay}s: #{e.class}"
          sleep delay
          retry
        end
        raise
      end
    end

    def connection
      @connection ||= Faraday.new(url: API_URL) do |f|
        f.request :json
        f.response :json
        f.adapter Faraday.default_adapter
        f.options.timeout = TIMEOUT
        f.options.open_timeout = OPEN_TIMEOUT
        f.headers["Authorization"] = "Bearer #{api_key}"
        f.headers["Content-Type"] = "application/json"
      end
    end
  end
end
