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
    "sfstandard.com" => "sfstandard"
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

    # Fetch a specific article by URL.
    # Returns: { title:, author:, date:, content:, chars:, url:, dataset: }
    def fetch_article(url)
      dataset = dataset_for_url(url)
      raise ClientError.new("Unsupported URL domain: #{url}", status_code: 400) unless dataset

      encoded_url = ERB::Util.url_encode(url)
      response = with_retry { connection.get("v2/datasets/#{dataset}/#{encoded_url}") }
      handle_errors(response)
      body = response.body
      {
        title: body["title"],
        author: body["author"],
        date: body["date"],
        content: body["content"],
        chars: body["chars"],
        url: body["url"],
        dataset: body["dataset"]
      }
    end

    # Search a dataset by query.
    # dataset: "washpost", "nytimes", or "sfstandard"
    # Returns: { results: [{ title:, url:, snippet:, date:, source: }], total_results:, query: }
    def search(dataset, query, limit: 10)
      unless DATASETS.values.include?(dataset)
        raise ClientError.new("Unknown dataset: #{dataset}", status_code: 400)
      end

      response = with_retry { connection.get("v2/datasets/#{dataset}/search", { q: query, limit: limit }) }
      handle_errors(response)
      body = response.body
      results = (body["results"] || []).map do |r|
        {
          title: r["title"],
          url: r["url"],
          snippet: r["snippet"],
          date: r["date"],
          source: r["source"]
        }
      end
      {
        results: results,
        total_results: body["total_results"],
        query: body["query"]
      }
    end

    # Search all supported datasets for a query in parallel.
    # Makes 3 parallel HTTP calls (one per dataset). Wall-clock time ≈ slowest single call.
    # Returns combined results across all publishers.
    def search_all(query, limit_per_dataset: 5)
      futures = DATASETS.each_value.map do |dataset|
        Concurrent::Promises.future do
          { dataset: dataset, result: search(dataset, query, limit: limit_per_dataset) }
        rescue Error => e
          Rails.logger.warn("[CaptainService] search_all error for #{dataset}: #{e.message}")
          { dataset: dataset, error: "#{dataset}: #{e.message}" }
        end
      end

      results = []
      errors = []
      futures.each do |future|
        outcome = future.value(30) # 30s timeout per dataset
        if outcome.nil?
          errors << "timeout waiting for Captain dataset"
        elsif outcome[:error]
          errors << outcome[:error]
        else
          results.concat(outcome[:result][:results])
        end
      end

      # If all datasets failed, raise so caller shows "unavailable" not "no results"
      if results.empty? && errors.any?
        raise Error, "All datasets failed: #{errors.join('; ')}"
      end

      { results: results, errors: errors }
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
  end
end
