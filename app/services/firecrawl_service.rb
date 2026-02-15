class FirecrawlService
  class Error < StandardError; end

  # HTTP 4xx errors (permanent, don't retry)
  class ClientError < Error
    attr_reader :status_code
    def initialize(message, status_code: nil)
      @status_code = status_code
      super(message)
    end
  end

  # HTTP 5xx errors (transient, retry with backoff)
  class ServerError < Error
    attr_reader :status_code
    def initialize(message, status_code: nil)
      @status_code = status_code
      super(message)
    end
  end

  # HTTP 429 errors (rate limited, wait for Retry-After)
  class RateLimitError < Error
    attr_reader :retry_after
    def initialize(message, retry_after: nil)
      @retry_after = retry_after  # seconds until retry is safe
      super(message)
    end
  end

  class << self
    SCRAPE_TIMEOUT = 60  # seconds per scrape request
    MAP_TIMEOUT = 90     # seconds for URL discovery (can be slow for large sites)
    OPEN_TIMEOUT = 15    # seconds to establish connection

    # Discover all URLs on a site using Map endpoint (1 credit total)
    def discover_urls(root_url, limit: 1000, url_filter: nil)
      request = Firecrawl::MapRequest.new(api_key: api_key)
      response = request.submit(root_url, { limit: limit }) do |req|
        req.options.timeout = MAP_TIMEOUT
        req.options.open_timeout = OPEN_TIMEOUT
      end

      unless response.success? && response.result.success?
        error_msg = response.result.respond_to?(:error_description) ? response.result.error_description : "Unknown error"
        raise Error, "Firecrawl map failed: #{error_msg}"
      end

      # Extract URLs from links (links can be strings or objects with .url)
      urls = response.result.links.map do |link|
        link.respond_to?(:url) ? link.url : link.to_s
      end

      # Apply URL filter if provided (e.g., only /news/ URLs)
      if url_filter.present?
        urls = urls.select { |url| url.to_s.include?(url_filter) }
      end

      urls
    end

    # Filter out URLs that already exist in ContentSource
    def filter_new_urls(urls)
      return [] if urls.empty?
      existing_urls = ContentSource.where(source_url: urls).pluck(:source_url).to_set
      urls.reject { |url| existing_urls.include?(url) }
    end

    # Scrape a single URL (1 credit)
    # Raises specific error types for different failure modes
    def scrape(url)
      request = Firecrawl::ScrapeRequest.new(api_key: api_key)

      options = Firecrawl::ScrapeOptions.build do
        formats [ :markdown ]
        only_main_content true
      end

      response = request.submit(url, options) do |req|
        req.options.timeout = SCRAPE_TIMEOUT
        req.options.open_timeout = OPEN_TIMEOUT
      end

      unless response.success? && response.result.success?
        error_msg = response.result.respond_to?(:error_description) ? response.result.error_description : "Unknown error"
        raise_appropriate_error(url, error_msg, response)
      end

      normalize_result(response.result, url)
    end

    # Classify error and raise appropriate exception type
    def raise_appropriate_error(url, error_msg, response = nil)
      # Extract status code if available (from error message or response)
      status_code = extract_status_code(error_msg, response)

      case status_code
      when 429
        # Rate limit - extract Retry-After if available
        retry_after = extract_retry_after(response)
        raise RateLimitError.new("Rate limited for #{url}: #{error_msg}", retry_after: retry_after)
      when 400..499
        # Client error - permanent, don't retry
        raise ClientError.new("Client error for #{url}: #{error_msg}", status_code: status_code)
      when 500..599
        # Server error - transient, retry with backoff
        raise ServerError.new("Server error for #{url}: #{error_msg}", status_code: status_code)
      else
        # Unknown error - treat as transient
        raise Error, "Firecrawl scrape failed for #{url}: #{error_msg}"
      end
    end

    def extract_status_code(error_msg, response)
      # Try to get from response object first
      if response.respond_to?(:status_code)
        return response.status_code
      end
      if response.respond_to?(:code)
        return response.code.to_i
      end

      # Parse from error message (common patterns)
      case error_msg
      when /429|rate.?limit|too.?many.?requests/i
        429
      when /403|forbidden/i
        403
      when /404|not.?found/i
        404
      when /401|unauthorized/i
        401
      when /400|bad.?request/i
        400
      when /5\d{2}|server.?error|internal.?error|gateway/i
        500
      else
        nil
      end
    end

    def extract_retry_after(response)
      # Try to get Retry-After header value
      return nil unless response

      if response.respond_to?(:headers)
        retry_after = response.headers&.dig("Retry-After") || response.headers&.dig("retry-after")
        return retry_after.to_i if retry_after
      end

      # Default to 60 seconds for rate limits
      60
    end

    # Batch scrape multiple URLs
    # Note: For now, we'll scrape individually since batch requires polling
    # Yields each successful result. Pass on_error: proc to handle failures.
    def batch_scrape(urls, on_error: nil, &block)
      return [] if urls.empty?

      all_results = []
      urls.each_with_index do |url, index|
        begin
          result = scrape(url)
          all_results << result
          yield(result) if block_given?
        rescue Error => e
          Rails.logger.error "[FirecrawlService] Failed to scrape #{url}: #{e.message}"
          on_error&.call(url, e)
        end

        # Small delay between requests to be nice to the API
        sleep 0.3 if index < urls.count - 1
      end

      all_results
    end

    private

    def api_key
      Rails.application.credentials.dig(:firecrawl, :api_key) ||
        ENV["FIRECRAWL_API_KEY"] ||
        raise(Error, "FIRECRAWL_API_KEY not set in credentials or ENV")
    end

    def normalize_result(result, fallback_url = nil)
      metadata = result.metadata || {}

      {
        url: metadata["source_url"] || metadata["url"] || metadata["sourceURL"] || fallback_url,
        title: metadata["title"],
        author: metadata["author"],
        content: result.markdown,
        published_at: parse_date(metadata["published_time"] || metadata["publishedTime"]),
        metadata: metadata
      }
    end

    def parse_date(date_string)
      return nil unless date_string.present?
      Date.parse(date_string)
    rescue ArgumentError
      nil
    end
  end
end
