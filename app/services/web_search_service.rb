# Exa API web search for post research and chat
#
# Class-method service using raw Faraday (Exa has no official Ruby SDK).
# Follows FirecrawlService error hierarchy pattern.
#
# Usage:
#   WebSearchService.search("SF housing crisis", num_results: 3)
#   # => { results: [{ title:, url:, content:, published_date:, score: }], query:, total: }
#
#   WebSearchService.available?
#   # => true if API key is configured
#
# Caching:
#   Results are cached with tiered TTL based on recency:
#   - start_date within 24hrs → 15 minutes (breaking news)
#   - start_date within 7 days → 1 hour (recent news)
#   - Everything else → 6 hours (general)
#
class WebSearchService
  class Error < StandardError; end

  class ClientError < Error
    attr_reader :status_code
    def initialize(message, status_code: nil)
      @status_code = status_code
      super(message)
    end
  end

  class ServerError < Error
    attr_reader :status_code
    def initialize(message, status_code: nil)
      @status_code = status_code
      super(message)
    end
  end

  class RateLimitError < Error
    attr_reader :retry_after
    def initialize(message, retry_after: nil)
      @retry_after = retry_after
      super(message)
    end
  end

  API_URL = "https://api.exa.ai/search"
  CONTENTS_URL = "https://api.exa.ai/contents"
  MAX_RETRIES = 3
  BASE_DELAY = 2 # seconds
  TIMEOUT = 30 # seconds
  OPEN_TIMEOUT = 10 # seconds

  # Network errors that are transient and safe to retry
  TRANSIENT_ERRORS = [
    Errno::ECONNREFUSED, Errno::ECONNRESET, Errno::ETIMEDOUT,
    Timeout::Error, Net::OpenTimeout, Net::ReadTimeout,
    Faraday::TimeoutError, Faraday::ConnectionFailed
  ].freeze

  class << self
    # Check if the API key is configured (used for conditional tool inclusion)
    def available?
      api_key_configured?
    end

    # Fetch content for a specific URL via Exa /contents endpoint.
    # Useful as a fallback when Firecrawl is blocked by CDN (e.g. Ballotpedia 503s).
    #
    # @param url [String] the URL to fetch content from
    # @param max_characters [Integer] max content length (default 100_000 for full pages)
    # @return [Hash] { title:, url:, content: }
    def fetch_content(url, max_characters: 100_000)
      raise Error, "EXA_API_KEY not configured" unless api_key_configured?
      raise Error, "URL cannot be blank" if url.blank?

      body = {
        ids: [url],
        text: { maxCharacters: max_characters }
      }

      response = with_retry(url) do
        connection.post(CONTENTS_URL) do |req|
          req.headers["Authorization"] = "Bearer #{api_key}"
          req.headers["Content-Type"] = "application/json"
          req.body = body.to_json
        end
      end

      handle_contents_response(response, url)
    end

    # Search the web via Exa API
    #
    # @param query [String] search query
    # @param num_results [Integer] number of results (1-10, default from constants)
    # @param include_content [Boolean] whether to include full page content (default true)
    # @param category [String] optional category filter (news, company, research, github, tweet)
    # @param start_date [String, Date] optional start date for results (ISO 8601)
    # @return [Hash] { results: [...], query:, total: }
    def search(query, num_results: nil, include_content: true, category: nil, start_date: nil, include_domains: nil)
      raise Error, "EXA_API_KEY not configured" unless api_key_configured?
      raise Error, "Query cannot be blank" if query.blank?

      num_results = (num_results || default_results).clamp(1, max_results_per_query)
      start_date = start_date.to_s if start_date.is_a?(Date)

      cache_key = build_cache_key(query, num_results, category, start_date, include_domains)
      ttl = cache_ttl_for(start_date)

      Rails.cache.fetch(cache_key, expires_in: ttl) do
        execute_search(query, num_results: num_results, include_content: include_content,
                       category: category, start_date: start_date, include_domains: include_domains)
      end
    end

    private

    def execute_search(query, num_results:, include_content:, category:, start_date:, include_domains: nil)
      body = build_request_body(query, num_results: num_results, include_content: include_content,
                                category: category, start_date: start_date, include_domains: include_domains)

      response = with_retry(query) do
        connection.post(API_URL) do |req|
          req.headers["Authorization"] = "Bearer #{api_key}"
          req.headers["Content-Type"] = "application/json"
          req.body = body.to_json
        end
      end

      handle_response(response, query)
    end

    def build_request_body(query, num_results:, include_content:, category:, start_date:, include_domains: nil)
      body = {
        query: query,
        numResults: num_results,
        type: "auto"
      }

      if include_content
        body[:contents] = {
          text: { maxCharacters: max_content_chars }
        }
      end

      body[:category] = category if category.present?
      body[:startPublishedDate] = start_date if start_date.present?
      body[:includeDomains] = include_domains if include_domains.present?

      body
    end

    def handle_contents_response(response, url)
      case response.status
      when 200
        body = parse_body(response)
        results = body["results"] || []
        raise Error, "Exa /contents returned no results for #{url}" if results.empty?

        result = results.first
        content = result["text"] || result["content"]

        { title: result["title"], url: result["url"] || url, content: content }
      when 429
        retry_after = response.headers["retry-after"]&.to_i || 60
        raise RateLimitError.new("Rate limited by Exa API", retry_after: retry_after)
      when 400..499
        body = parse_body(response)
        message = body["error"] || body["message"] || "Client error"
        raise ClientError.new("Exa API error: #{message}", status_code: response.status)
      when 500..599
        raise ServerError.new("Exa API server error (#{response.status})", status_code: response.status)
      else
        raise Error, "Unexpected Exa API response: #{response.status}"
      end
    end

    def handle_response(response, query)
      case response.status
      when 200
        body = parse_body(response)
        results = (body["results"] || []).map { |r| normalize_result(r) }

        { results: results, query: query, total: results.size }
      when 429
        retry_after = response.headers["retry-after"]&.to_i || 60
        raise RateLimitError.new("Rate limited by Exa API", retry_after: retry_after)
      when 401
        raise ClientError.new("Invalid Exa API key", status_code: 401)
      when 400..499
        body = parse_body(response)
        message = body["error"] || body["message"] || "Client error"
        raise ClientError.new("Exa API error: #{message}", status_code: response.status)
      when 500..599
        raise ServerError.new("Exa API server error (#{response.status})", status_code: response.status)
      else
        raise Error, "Unexpected Exa API response: #{response.status}"
      end
    end

    def normalize_result(result)
      content = result["text"] || result["content"]
      content = content.truncate(max_content_chars) if content.present?

      {
        title: result["title"],
        url: result["url"],
        content: content,
        published_date: result["publishedDate"],
        score: result["score"]
      }
    end

    def parse_body(response)
      if response.body.is_a?(Hash)
        response.body
      elsif response.body.is_a?(String) && response.body.present?
        JSON.parse(response.body)
      else
        {}
      end
    rescue JSON::ParserError
      {}
    end

    # Retry transient errors with exponential backoff
    def with_retry(context)
      attempts = 0
      begin
        attempts += 1
        yield
      rescue *TRANSIENT_ERRORS => e
        if attempts <= MAX_RETRIES
          delay = BASE_DELAY * (2**(attempts - 1)) # 2s, 4s, 8s
          Rails.logger.warn "[WebSearchService] Transient error (attempt #{attempts}/#{MAX_RETRIES}): #{e.class}. Retrying in #{delay}s..."
          sleep delay
          retry
        end
        raise ServerError.new("Network error after #{MAX_RETRIES} retries: #{e.class} - #{e.message}", status_code: 0)
      end
    end

    def connection
      @connection ||= Faraday.new do |f|
        f.request :json
        f.response :json
        f.adapter Faraday.default_adapter
        f.options.timeout = TIMEOUT
        f.options.open_timeout = OPEN_TIMEOUT
      end
    end

    def api_key
      Rails.application.credentials.dig(:exa, :api_key) ||
        ENV["EXA_API_KEY"] ||
        raise(Error, "EXA_API_KEY not configured")
    end

    def api_key_configured?
      Rails.application.credentials.dig(:exa, :api_key).present? ||
        ENV["EXA_API_KEY"].present?
    end

    # Cache key: normalized query + params
    def build_cache_key(query, num_results, category, start_date, include_domains = nil)
      normalized = query.strip.downcase.gsub(/\s+/, " ")
      domains = include_domains&.sort&.join(",")
      "web_search/#{Digest::SHA256.hexdigest("#{normalized}:#{num_results}:#{category}:#{start_date}:#{domains}")}"
    end

    # Tiered TTL based on how recent the search is
    def cache_ttl_for(start_date)
      return 6.hours if start_date.blank?

      begin
        date = Date.parse(start_date.to_s)
        days_ago = (Date.current - date).to_i

        if days_ago <= 1
          15.minutes # Breaking news
        elsif days_ago <= 7
          1.hour # Recent news
        else
          6.hours # General
        end
      rescue ArgumentError
        6.hours
      end
    end

    # Config from constants.yml
    def default_results
      web_search_config[:default_results] || 3
    end

    def max_results_per_query
      web_search_config[:max_results_per_query] || 5
    end

    def max_content_chars
      web_search_config[:max_content_chars] || 2000
    end

    def web_search_config
      AppConstants.web_search
    end
  end
end
