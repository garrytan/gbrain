class CaptainService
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

  BASE_URL = "https://api.runcaptain.com"
  MAX_RETRIES = 3

  DATASETS = {
    "washingtonpost.com" => "washpost",
    "nytimes.com" => "nytimes",
    "sfstandard.com" => "sfstandard",
    "newyorker.com" => "newyorker",
    "theatlantic.com" => "theatlantic",
    "latimes.com" => "latimes",
    "sacbee.com" => "sacbee",
    "sfchronicle.com" => "sfchronicle",
    "mercurynews.com" => "sjmercury"
  }.freeze

  DATASET_GROUPS = {
    national: %w[washpost nytimes newyorker theatlantic],
    california: %w[latimes sacbee],
    bay_area: %w[sfstandard sfchronicle sjmercury]
  }.freeze

  # Human-readable short labels for datasets (used in admin UI and badges)
  DATASET_LABELS = {
    "washpost" => "WaPo",
    "nytimes" => "NYT",
    "sfstandard" => "SF Std",
    "newyorker" => "New Yorker",
    "theatlantic" => "Atlantic",
    "latimes" => "LA Times",
    "sacbee" => "Sac Bee",
    "sfchronicle" => "SF Chron",
    "sjmercury" => "Mercury",
    "batch" => "Batch"
  }.freeze

  # Full names for LLM-facing descriptions (tool definitions, system prompts).
  # DATASET_LABELS are too abbreviated for LLMs to match user queries like
  # "find SJ Mercury News coverage" against "Mercury".
  DATASET_FULL_NAMES = {
    "washpost" => "Washington Post",
    "nytimes" => "NY Times",
    "sfstandard" => "SF Standard",
    "newyorker" => "New Yorker",
    "theatlantic" => "The Atlantic",
    "latimes" => "LA Times",
    "sacbee" => "Sacramento Bee",
    "sfchronicle" => "SF Chronicle",
    "sjmercury" => "SJ Mercury News"
  }.freeze

  TRANSIENT_ERRORS = [
    Errno::ECONNREFUSED, Errno::ECONNRESET, Errno::ETIMEDOUT,
    Timeout::Error, Net::OpenTimeout, Net::ReadTimeout,
    Faraday::TimeoutError, Faraday::ConnectionFailed
  ].freeze

  class << self
    def available?
      api_key.present? && org_id.present?
    rescue StandardError
      false
    end

    def supported_url?(url)
      dataset_for_url(url).present?
    end

    def dataset_for_url(url)
      host = URI.parse(url).host&.downcase
      return nil unless host
      DATASETS.find { |domain, _| host == domain || host.end_with?(".#{domain}") }&.last
    rescue URI::InvalidURIError
      nil
    end

    # Returns dataset names for a group (e.g. :national, :california, :bay_area).
    def datasets_for_group(group)
      DATASET_GROUPS.fetch(group.to_sym)
    end

    # Check if we're within the daily API call limit.
    # Delegates to CaptainApiLog with deploy-safe fallback.
    def within_daily_limit?
      CaptainApiLog.within_daily_limit?
    end

    # Fetch a specific article by URL.
    # Returns: { title:, author:, date:, content:, chars:, url:, dataset: }
    def fetch_article(url, caller_name:, caller_context: nil)
      dataset = dataset_for_url(url)
      raise ClientError.new("Unsupported URL domain: #{url}", status_code: 400) unless dataset

      # Check cache first
      cache_key = fetch_cache_key(url)
      cached = Rails.cache.read(cache_key)
      if cached
        log_api_call(endpoint: "fetch_article", dataset: dataset, url: url,
                     caller_name: caller_name, caller_context: caller_context,
                     result_count: 1, response_time_ms: 0, cache_hit: true)
        return cached
      end

      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      encoded_url = ERB::Util.url_encode(url)
      response = with_retry { connection.get("v2/datasets/#{dataset}/#{encoded_url}") }
      handle_errors(response)
      elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      body = response.body
      result = {
        title: body["title"],
        author: body["author"],
        date: body["date"],
        content: body["content"],
        chars: body["chars"],
        url: body["url"],
        dataset: body["dataset"]
      }

      # Cache the result
      cache_ttl = AppConstants.captain[:cache_ttl_fetch] || 86_400
      Rails.cache.write(cache_key, result, expires_in: cache_ttl.seconds)

      log_api_call(endpoint: "fetch_article", dataset: dataset, url: url,
                   caller_name: caller_name, caller_context: caller_context,
                   result_count: 1, response_time_ms: elapsed_ms, cache_hit: false)
      result
    rescue Error => e
      elapsed_ms ||= 0
      log_api_call(endpoint: "fetch_article", dataset: dataset || "unknown", url: url,
                   caller_name: caller_name, caller_context: caller_context,
                   response_time_ms: elapsed_ms, cache_hit: false,
                   error: true, error_message: e.message)
      raise
    end

    # Search a dataset by query.
    # Returns: { results: [{ title:, url:, snippet:, date:, source:, author: }], total_results:, query: }
    def search(dataset, query, limit: 10, author: nil, caller_name:, caller_context: nil, metadata: {})
      unless DATASETS.values.include?(dataset)
        raise ClientError.new("Unknown dataset: #{dataset}", status_code: 400)
      end

      # Check cache first
      cache_key = search_cache_key(dataset, query, limit, author)
      cached = Rails.cache.read(cache_key)
      if cached
        log_api_call(endpoint: "search", dataset: dataset, query: query,
                     caller_name: caller_name, caller_context: caller_context,
                     result_count: cached[:results]&.size || 0, response_time_ms: 0, cache_hit: true,
                     metadata: metadata)
        return cached
      end

      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      params = { q: query, limit: limit, author: author }.compact
      response = with_retry { connection.get("v2/datasets/#{dataset}/search", params) }
      handle_errors(response)
      elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      body = response.body
      results = (body["results"] || []).map do |r|
        {
          title: r["title"],
          url: r["url"],
          snippet: r["snippet"],
          date: r["date"],
          source: r["source"],
          author: r["author"]
        }
      end
      result = {
        results: results,
        total_results: body["total_results"],
        query: body["query"]
      }

      # Cache the result
      cache_ttl = AppConstants.captain[:cache_ttl_search] || 3600
      Rails.cache.write(cache_key, result, expires_in: cache_ttl.seconds)

      log_api_call(endpoint: "search", dataset: dataset, query: query,
                   caller_name: caller_name, caller_context: caller_context,
                   result_count: results.size, response_time_ms: elapsed_ms, cache_hit: false,
                   metadata: metadata)
      result
    rescue Error => e
      elapsed_ms ||= 0
      log_api_call(endpoint: "search", dataset: dataset || "unknown", query: query,
                   caller_name: caller_name, caller_context: caller_context,
                   response_time_ms: elapsed_ms, cache_hit: false,
                   error: true, error_message: e.message, metadata: metadata)
      raise
    end

    # Search specified datasets (or all) via batch API.
    # datasets: Array of dataset names, defaults to all DATASETS.values
    # Returns combined results across all publishers.
    def search_all(query, limit_per_dataset: 5, datasets: nil, author: nil, caller_name:, caller_context: nil, metadata: {})
      target_datasets = datasets || DATASETS.values
      total_limit = [limit_per_dataset * target_datasets.size, 100].min

      cache_key = batch_search_cache_key(query, target_datasets, total_limit, author)
      cached = Rails.cache.read(cache_key)
      if cached
        log_api_call(endpoint: "batch_search", dataset: "batch",
                     query: query, caller_name: caller_name, caller_context: caller_context,
                     result_count: cached[:results]&.size || 0, response_time_ms: 0, cache_hit: true,
                     metadata: metadata)
        return cached
      end

      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      body = { q: query, datasets: target_datasets, limit: total_limit, author: author }.compact
      response = with_retry do
        connection.post("v2/datasets/batch-search", body.to_json) do |req|
          req.headers["Content-Type"] = "application/json"
        end
      end
      handle_errors(response)
      elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      data = response.body
      results = (data["results"] || []).map do |r|
        { title: r["title"], url: r["url"], snippet: r["snippet"], date: r["date"], source: r["source"], author: r["author"] }
      end
      errors = (data["errors"] || {}).map { |ds, msg| "#{ds}: #{msg}" }

      result = { results: results, errors: errors }

      cache_ttl = AppConstants.captain[:cache_ttl_search] || 3600
      Rails.cache.write(cache_key, result, expires_in: cache_ttl.seconds)

      log_api_call(endpoint: "batch_search", dataset: "batch",
                   query: query, caller_name: caller_name, caller_context: caller_context,
                   result_count: results.size, response_time_ms: elapsed_ms, cache_hit: false,
                   metadata: metadata)

      if results.empty? && errors.any?
        raise Error, "All datasets failed: #{errors.join('; ')}"
      end

      result
    rescue Error => e
      elapsed_ms ||= 0
      log_api_call(endpoint: "batch_search", dataset: "batch",
                   query: query, caller_name: caller_name, caller_context: caller_context,
                   response_time_ms: elapsed_ms, cache_hit: false,
                   error: true, error_message: e.message, metadata: metadata)
      raise
    end

    private

    def api_key
      Rails.application.credentials.dig(:captain, :api_key) ||
        ENV["CAPTAIN_API_KEY"] ||
        raise(Error, "Captain API key not configured")
    end

    def org_id
      Rails.application.credentials.dig(:captain, :org_id) ||
        ENV["CAPTAIN_ORG_ID"] ||
        raise(Error, "Captain org ID not configured")
    end

    # Fresh connection each call — avoids caching stale credentials
    def connection
      Faraday.new(url: BASE_URL) do |f|
        f.response :json
        f.adapter Faraday.default_adapter
        f.options.timeout = 30
        f.options.open_timeout = 10
        f.headers["Authorization"] = "Bearer #{api_key}"
        f.headers["X-Organization-ID"] = org_id
      end
    end

    def with_retry
      attempts = 0
      begin
        attempts += 1
        yield
      rescue *TRANSIENT_ERRORS => e
        if attempts < MAX_RETRIES
          delay = 2**attempts
          Rails.logger.warn("[CaptainService] Transient error (attempt #{attempts}/#{MAX_RETRIES}): #{e.class}. Retrying in #{delay}s...")
          sleep delay
          retry
        end
        raise ServerError.new("Network error after #{MAX_RETRIES} attempts: #{e.class} - #{e.message}", status_code: 0)
      rescue JSON::ParserError => e
        raise ServerError.new("Malformed JSON response: #{e.message}", status_code: 0)
      end
    end

    # Shared error handling for all API responses.
    # Raises on non-200 status or 200 with error field. Returns nil on success.
    def handle_errors(response)
      case response.status
      when 200
        if response.body["error"].present?
          raise Error, "Captain API error: #{response.body["error"]}"
        end
      when 400
        raise ClientError.new("Bad request: #{response.body}", status_code: 400)
      when 401
        raise ClientError.new("Unauthorized — invalid API key", status_code: 401)
      when 403
        raise ClientError.new("Forbidden — API key doesn't match organization", status_code: 403)
      when 503
        raise ServerError.new("Dataset service unavailable", status_code: 503)
      else
        raise Error, "Captain API error (#{response.status}): #{response.body}"
      end
    end

    # Log an API call to CaptainApiLog. Never raises — logging failures are silent.
    def log_api_call(endpoint:, dataset:, caller_name:, caller_context: nil,
                     query: nil, url: nil, result_count: nil, response_time_ms: nil,
                     cache_hit: false, error: false, error_message: nil, metadata: {})
      CaptainApiLog.create!(
        endpoint: endpoint,
        dataset: dataset,
        query: query,
        url: url,
        caller_name: caller_name,
        caller_context: caller_context,
        result_count: result_count,
        response_time_ms: response_time_ms,
        cache_hit: cache_hit,
        error: error,
        error_message: error_message,
        metadata: metadata
      )
    rescue => e
      Rails.logger.error("[CaptainService] Failed to log API call: #{e.message}")
    end

    def search_cache_key(dataset, query, limit, author = nil)
      key_input = author ? "#{query}|#{limit}|author:#{author}" : "#{query}|#{limit}"
      digest = Digest::SHA256.hexdigest(key_input)
      "captain/search/#{dataset}/#{digest}"
    end

    def fetch_cache_key(url)
      normalized = url.to_s.strip.sub(%r{/\z}, "").downcase
      "captain/fetch/#{Digest::SHA256.hexdigest(normalized)}"
    end

    def batch_search_cache_key(query, datasets, limit, author = nil)
      key_input = "#{query}|#{datasets.sort.join(',')}|#{limit}"
      key_input += "|author:#{author}" if author
      digest = Digest::SHA256.hexdigest(key_input)
      "captain/batch_search/#{digest}"
    end
  end
end
