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
  def parse_search_results(response)
    return [] unless response.is_a?(Hash)

    output = response["output"] || []
    results = []

    output.each do |block|
      next unless block["type"] == "message"

      content = block["content"] || []
      content.each do |item|
        next unless item["type"] == "output_text"
        text = item["text"] || ""

        # Parse tweet-like patterns from the response text
        # Grok typically formats results with @handle, tweet text, and URLs
        text.scan(/@(\w+).*?(?:said|tweeted|posted)?:?\s*[""]?(.+?)[""]?\s*(https?:\/\/x\.com\/\w+\/status\/\d+)/mi).each do |handle, tweet_text, url|
          results << {
            author: handle,
            text: tweet_text.strip,
            url: url
          }
        end
      end
    end

    # If structured parsing failed, try to extract any x.com URLs and surrounding text
    if results.empty? && output.any?
      all_text = output.flat_map { |b| (b["content"] || []).filter_map { |c| c["text"] if c["type"] == "output_text" } }.join("\n")

      all_text.scan(/(https?:\/\/x\.com\/(\w+)\/status\/\d+)/).each do |url, handle|
        results << {
          author: handle,
          text: "(see tweet)",
          url: url
        }
      end
    end

    results.uniq { |r| r[:url] }.first(10)
  end
end
