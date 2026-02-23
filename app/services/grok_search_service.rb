# Wraps the Grok API x_search tool for real-time X/Twitter search.
#
# Uses the xAI Responses API (OpenAI-compatible) at https://api.x.ai/v1/responses
# with the x_search built-in tool.
#
# Cap: 10 searches per instance to control costs (~$0.005/search).
#
class GrokSearchService
  include VerboseLogging

  MAX_SEARCHES = 10
  MODEL = "grok-4-1-fast-reasoning"
  API_URL = "https://api.x.ai/v1/responses"

  class SearchLimitReached < StandardError; end

  attr_reader :search_count

  def initialize
    @api_key = Rails.application.credentials.dig(:xai, :api_key)
    @search_count = 0
  end

  # Search X/Twitter via Grok's x_search tool.
  #
  # @param query [String] Search query
  # @param handles [Array<String>, nil] Filter to specific handles
  # @param from_date [String, nil] Start date (YYYY-MM-DD)
  # @param to_date [String, nil] End date (YYYY-MM-DD)
  # @return [Array<Hash>] Array of { text:, author:, url: }
  def x_search(query:, handles: nil, from_date: nil, to_date: nil)
    if @search_count >= MAX_SEARCHES
      log "[GrokSearchService].x_search - search limit reached (#{MAX_SEARCHES})"
      return []
    end

    @search_count += 1

    # Build the user prompt for Grok to trigger x_search
    search_prompt = build_search_prompt(query, handles: handles, from_date: from_date, to_date: to_date)

    log "[GrokSearchService].x_search - query=#{query.truncate(80)} (search #{@search_count}/#{MAX_SEARCHES})"

    response = call_grok_api(search_prompt)
    parse_search_results(response)
  rescue => e
    log "[GrokSearchService].x_search - error: #{e.class}: #{e.message}"
    []
  end

  def searches_remaining
    MAX_SEARCHES - @search_count
  end

  private

  def build_search_prompt(query, handles: nil, from_date: nil, to_date: nil)
    parts = ["Search X/Twitter for: #{query}"]
    parts << "From accounts: #{Array(handles).join(', ')}" if handles.present?
    parts << "Date range: #{from_date} to #{to_date}" if from_date || to_date
    parts << "\nReturn the most relevant and highest engagement tweets. For each tweet include the full text, author handle, and tweet URL."
    parts.join("\n")
  end

  def call_grok_api(prompt)
    uri = URI(API_URL)
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.read_timeout = 30

    request = Net::HTTP::Post.new(uri)
    request["Content-Type"] = "application/json"
    request["Authorization"] = "Bearer #{@api_key}"

    body = {
      model: MODEL,
      tools: [{ type: "x_search" }],
      input: prompt
    }

    request.body = body.to_json
    response = http.request(request)

    unless response.is_a?(Net::HTTPSuccess)
      log "[GrokSearchService].call_grok_api - HTTP #{response.code}: #{response.body.to_s.truncate(300)}"
      return {}
    end

    JSON.parse(response.body)
  end

  # Parse Grok response to extract tweet data.
  # The response format includes output array with text blocks containing search results.
  #
  # Tries three strategies in order:
  #   1. Structured regex - @handle...text...URL on same line
  #   2. Line-by-line - finds x.com URLs and extracts context from surrounding lines
  #   3. URL-only fallback - extracts bare x.com URLs with no tweet text
  def parse_search_results(response)
    return [] unless response.is_a?(Hash)

    all_text = extract_output_text(response)
    return [] if all_text.blank?

    # Strategy 1: Structured regex — @handle + text + URL on same line
    results = parse_structured(all_text)

    # Strategy 2: Line-by-line — find URLs, gather surrounding context
    results = parse_line_by_line(all_text) if results.empty?

    # Strategy 3: URL-only fallback — bare x.com URLs
    results = parse_urls_only(all_text) if results.empty?

    results.uniq { |r| r[:url] }.first(10)
  end

  # Extract all output_text content from the Grok response structure.
  def extract_output_text(response)
    output = response["output"] || []
    output.flat_map { |b|
      next [] unless b["type"] == "message"
      (b["content"] || []).filter_map { |c| c["text"] if c["type"] == "output_text" }
    }.join("\n")
  end

  # Strategy 1: Structured regex.
  # Matches patterns like: @handle said: "tweet text" https://x.com/handle/status/123
  # Handles both smart quotes and straight quotes.
  def parse_structured(text)
    results = []
    # Normalize smart quotes to straight quotes for matching
    normalized = text.gsub(/[\u201C\u201D]/, '"').gsub(/[\u2018\u2019]/, "'")

    normalized.scan(/@(\w+).*?(?:said|tweeted|posted|wrote)?:?\s*"?(.+?)"?\s*(https?:\/\/x\.com\/\w+\/status\/\d+)/mi).each do |handle, tweet_text, url|
      cleaned = tweet_text.strip.gsub(/\A["']+|["']+\z/, "").strip
      next if cleaned.blank?
      results << { author: handle, text: cleaned, url: url }
    end
    results
  end

  # Strategy 2: Line-by-line URL + context extraction.
  # Splits text into lines, finds x.com URLs, and gathers 2-3 lines of context
  # above the URL as tweet text. Extracts @handle from context or URL path.
  def parse_line_by_line(text)
    results = []
    lines = text.split("\n").map(&:strip).reject(&:blank?)
    url_pattern = %r{https?://x\.com/(\w+)/status/\d+}

    lines.each_with_index do |line, idx|
      line.scan(url_pattern).each do |handle_match|
        url_handle = handle_match[0]
        url = line[url_pattern]
        next unless url

        # Gather up to 3 lines of context before this line
        context_start = [0, idx - 3].max
        context_lines = lines[context_start...idx]

        # Look for an @handle in the context lines
        context_handle = nil
        tweet_text_parts = []

        context_lines.each do |ctx_line|
          if ctx_line.match?(/@\w+/)
            # Extract handle from this line
            ctx_handle = ctx_line[/@(\w+)/, 1]
            context_handle = ctx_handle if ctx_handle
          end
          # Collect non-URL text as tweet context (strip markdown bullets, numbers)
          cleaned = ctx_line.gsub(url_pattern, "").gsub(/\A[\d.\-*]+\s*/, "").strip
          tweet_text_parts << cleaned if cleaned.present? && cleaned.length > 3
        end

        # Also grab text from the URL line itself (before the URL)
        line_text = line.gsub(url_pattern, "").gsub(/\A[\d.\-*]+\s*/, "").strip
        tweet_text_parts << line_text if line_text.present? && line_text.length > 3

        author = context_handle || url_handle
        tweet_text = tweet_text_parts.join(" ").strip
        tweet_text = "(see tweet)" if tweet_text.blank?

        results << { author: author, text: tweet_text, url: url }
      end
    end
    results
  end

  # Strategy 3: URL-only fallback.
  # Extracts bare x.com URLs and uses handle from URL path.
  def parse_urls_only(text)
    results = []
    text.scan(/(https?:\/\/x\.com\/(\w+)\/status\/\d+)/).each do |url, handle|
      results << { author: handle, text: "(see tweet)", url: url }
    end
    results
  end
end
