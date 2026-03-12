# Searches the web via Exa API for news articles.
# Used by NewsScanService to find articles per channel.
#
# Follows YouTubeTranscriptService pattern: Faraday, VerboseLogging, retry.
#
# Usage:
#   service = ExaService.new(verbose: true)
#   results = service.search(
#     query: "Housing & YIMBY zoning California",
#     num_results: 10,
#     category: "news",
#     start_date: 1.day.ago
#   )
#   # => [{ title:, url:, published_date:, author:, image:, summary:, text: }, ...]
#
class ExaService
  include VerboseLogging

  BASE_URL = "https://api.exa.ai"

  MAX_RETRIES = 2
  BASE_DELAY = 3  # seconds

  class Error < StandardError; end
  class RateLimitError < Error; end
  class ApiKeyMissingError < Error; end

  def initialize(verbose: false)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Search Exa for articles matching the query.
  # Returns array of result hashes with normalized keys.
  def search(query:, num_results: 10, category: "news", start_date: nil, contents: nil)
    raise ApiKeyMissingError, "Exa API key not configured" unless api_key.present?

    start_time = Time.current
    log "[ExaService].search - query=#{query.truncate(80)}, num=#{num_results}, category=#{category}"

    body = build_request_body(query, num_results, category, start_date, contents)
    raw_results = call_api_with_retry(body)

    results = normalize_results(raw_results)
    log "[ExaService].search - #{results.length} results returned"

    duration_ms = ((Time.current - start_time) * 1000).round
    ApiUsageLog.track!(service: "exa", operation: "search", duration_ms: duration_ms, status: "success",
                       correlation_id: Thread.current[:active_job_id], caller_class: "ExaService",
                       metadata: { result_count: results.length })

    results
  rescue => e
    duration_ms = ((Time.current - start_time) * 1000).round if start_time
    ApiUsageLog.track!(service: "exa", operation: "search", duration_ms: duration_ms, status: "error",
                       error_class: e.class.name, correlation_id: Thread.current[:active_job_id],
                       caller_class: "ExaService")
    raise
  end

  private

  def api_key
    @api_key ||= Rails.application.credentials.dig(:exa, :api_key) || ENV["EXA_API_KEY"]
  end

  def build_request_body(query, num_results, category, start_date, contents)
    body = {
      query: query,
      numResults: num_results,
      type: "auto"
    }
    body[:category] = category if category.present?
    body[:startPublishedDate] = start_date.iso8601 if start_date.present?
    body[:contents] = contents || {
      text: { maxCharacters: 3000 },
      summary: true
    }
    body
  end

  def call_api_with_retry(body)
    retries = 0

    begin
      response = connection.post("search", body.to_json)
      handle_response(response)
    rescue RateLimitError
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * (2**(retries - 1))
        indent do
          log "[ExaService].search - rate limited, retry #{retries}/#{MAX_RETRIES} in #{delay}s"
        end
        sleep(delay)
        retry
      else
        raise RateLimitError, "Rate limit exceeded after #{MAX_RETRIES} retries"
      end
    rescue Faraday::TimeoutError
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_DELAY * retries
        indent do
          log "[ExaService].search - timeout, retry #{retries}/#{MAX_RETRIES} in #{delay}s"
        end
        sleep(delay)
        retry
      else
        raise Error, "Timeout after #{MAX_RETRIES} retries"
      end
    end
  end

  def handle_response(response)
    case response.status
    when 200
      parsed = response.body
      parsed["results"] || []
    when 429
      raise RateLimitError, "Rate limited by Exa API"
    when 401, 403
      raise ApiKeyMissingError, "Invalid Exa API key (#{response.status})"
    else
      raise Error, "Exa API error: #{response.status} - #{response.body}"
    end
  end

  # Normalize Exa's camelCase response to Ruby-friendly snake_case hashes
  def normalize_results(raw_results)
    raw_results.map do |r|
      {
        title: r["title"],
        url: r["url"],
        published_date: parse_date(r["publishedDate"]),
        author: r["author"],
        image: r["image"],
        summary: r["summary"],
        text: r["text"]
      }
    end
  end

  def parse_date(date_string)
    return nil if date_string.blank?
    Time.parse(date_string)
  rescue ArgumentError
    nil
  end

  def connection
    @connection ||= Faraday.new(url: BASE_URL) do |f|
      f.request :json
      f.response :json
      f.adapter Faraday.default_adapter
      f.options.timeout = 30
      f.options.open_timeout = 10
      f.headers["x-api-key"] = api_key
      f.headers["Content-Type"] = "application/json"
    end
  end
end
