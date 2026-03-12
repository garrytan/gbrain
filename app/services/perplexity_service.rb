# Perplexity Sonar API for grounded web search and fact-checking.
#
# Uses the sonar model (cheapest, includes web search) for three use cases:
#   1. Fact-checking: verify_claim — verify factual claims with cited sources
#   2. Source finding: search_for_sources — editorial source research with synthesis
#   3. Writer discovery: search_for_writer_articles — find specific articles by a writer (sonar-pro)
#
# Class-method service following CaptainService/WebSearchService pattern.
# Faraday HTTP, retry on 429/timeout, defensive response parsing.
#
# Cost (sonar):     ~$1/1M input, ~$1/1M output, ~$5/1K searches.
# Cost (sonar-pro): ~$3/1M input, ~$15/1M output, ~$5/1K searches.
#
# Usage:
#   PerplexityService.verify_claim("OpenAI restricts OAuth scopes")
#   # => { answer: "OpenAI does restrict...", citations: ["https://..."] }
#
#   PerplexityService.search_for_sources("Matt Dorsey Recovery First ordinance")
#   # => { answer: "The Recovery First ordinance...", citations: ["https://..."], usage: {} }
#
#   PerplexityService.search_for_writer_articles("Paul Graham essays")
#   # => { answer: "Paul Graham has written...", citations: ["https://..."], usage: {} }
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
  MODEL_PRO = "sonar-pro"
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

  SOURCE_FINDER_PROMPT = <<~PROMPT.strip
    You are an editorial source researcher for Garry's List, a civic engagement platform covering Bay Area and California politics.

    Your job: find the most relevant, recent web sources for the given topic. Focus on:
    - News articles with specific facts, dates, and quotes
    - Government documents, meeting minutes, vote records
    - Expert analysis and opinion pieces
    - Data sources and official statistics

    Write a concise editorial brief (3-5 paragraphs) synthesizing what the sources reveal. Structure it as:
    1. What happened / what's the current state
    2. Key evidence and data points (with specific numbers/dates)
    3. Different perspectives or tensions
    4. What an editor should focus on when writing about this

    Be specific and factual. Include dates, names, vote counts, dollar amounts. Cite your sources inline.
  PROMPT

  WRITER_DISCOVERY_PROMPT = <<~PROMPT.strip
    You are a writing sample researcher. Your job is to find INDIVIDUAL articles, essays, blog posts,
    or opinion pieces written by a specific person.

    IMPORTANT RULES:
    - Only return URLs to individual articles/essays/posts — NOT listing pages, author profiles,
      homepages, tag pages, category pages, or search results pages.
    - Each URL should be a single piece of writing that can be read start to finish.
    - For each article you find, provide a 1-sentence description of what the article is about.
    - Prefer longer-form writing (essays, opinion pieces, blog posts) over short news blurbs.
    - Include articles from any publication or platform where the person has published.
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

      response = call_api_with_retry(user_content, system_prompt: SYSTEM_PROMPT)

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

    # Search for editorial sources using Perplexity's grounded web search.
    #
    # @param query [String] The topic to search for
    # @param post_context [String, nil] Optional post context (title, TLDR, channels, existing URLs)
    # @return [Hash] { answer:, citations:, usage: }
    def search_for_sources(query, post_context: nil)
      raise Error, "Perplexity API key not configured" unless api_key_configured?
      raise Error, "Query cannot be blank" if query.blank?

      user_content = query
      user_content = "#{post_context}\n\nSearch for sources about: #{query}" if post_context.present?

      Rails.logger.info "[PerplexityService] search_for_sources: #{query.truncate(80)}"

      response = call_api_with_retry(user_content, system_prompt: SOURCE_FINDER_PROMPT,
                                     search_recency_filter: "month")

      answer = response.dig("choices", 0, "message", "content").to_s.strip
      citations = Array(response["citations"]).select(&:present?)
      usage = response["usage"] || {}

      Rails.logger.info "[PerplexityService] sources: #{answer.size} chars, #{citations.size} citations, " \
                        "tokens: #{usage["prompt_tokens"]}/#{usage["completion_tokens"]}"

      { answer: answer, citations: citations, usage: usage }
    end

    # Search for individual articles/essays written by a specific person.
    # Uses sonar-pro with high search context for richer results.
    #
    # @param query [String] Search query (e.g. "Find articles written by Paul Graham")
    # @return [Hash] { answer:, citations:, usage: }
    def search_for_writer_articles(query)
      raise Error, "Perplexity API key not configured" unless api_key_configured?
      raise Error, "Query cannot be blank" if query.blank?

      Rails.logger.info "[PerplexityService] search_for_writer_articles: #{query.truncate(80)}"

      response = call_api_with_retry(query,
                                     system_prompt: WRITER_DISCOVERY_PROMPT,
                                     model: MODEL_PRO,
                                     search_context_size: "high")

      answer = response.dig("choices", 0, "message", "content").to_s.strip
      citations = Array(response["citations"]).select(&:present?)
      usage = response["usage"] || {}

      Rails.logger.info "[PerplexityService] writer_articles: #{answer.size} chars, #{citations.size} citations, " \
                        "tokens: #{usage["prompt_tokens"]}/#{usage["completion_tokens"]}"

      { answer: answer, citations: citations, usage: usage }
    end

    private

    def api_key_configured?
      api_key.present?
    end

    def api_key
      @api_key ||= Rails.application.credentials.dig(:perplexity, :api_key) ||
                    ENV["PERPLEXITY_API_KEY"]
    end

    def call_api_with_retry(user_content, system_prompt: SYSTEM_PROMPT, search_recency_filter: nil,
                            model: MODEL, search_context_size: nil)
      attempts = 0

      begin
        attempts += 1
        raw = connection.post do |req|
          body = {
            model: model,
            messages: [
              { role: "system", content: system_prompt },
              { role: "user", content: user_content }
            ]
          }
          body[:search_recency_filter] = search_recency_filter if search_recency_filter
          if search_context_size
            body[:web_search_options] = { search_context_size: search_context_size }
          end
          req.body = body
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
