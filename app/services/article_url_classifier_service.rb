# frozen_string_literal: true

# Classifies URLs as articles vs non-articles using Groq Llama 3.3 70B.
# Also identifies a writer's publishing venues via Groq Maverick (venue
# identification is a simpler task that works fine with the smaller model).
#
# Graceful degradation: any failure returns unfiltered results / empty venues.
# This ensures discovery always works even if the API is down.
#
# Pipeline position:
#   WriterArticleDiscoveryService
#     │
#     ▼
#   ArticleUrlClassifierService#filter_articles(results)
#     │ Llama 3.3 70B classifies each URL using snippet content
#     ▼
#   Filtered results (articles only) + reason per article
#
#   ArticleUrlClassifierService#identify_venues(results, writer_name:)
#     │ Groq Maverick identifies publishing venues
#     ▼
#   Array of venue URLs (e.g. ["https://paulgraham.com", "https://techcrunch.com"])
#
class ArticleUrlClassifierService
  include GroqApiClient

  CLASSIFY_MODEL = "llama-3.3-70b-versatile"
  VENUE_MODEL = "meta-llama/llama-4-maverick-17b-128e-instruct"
  MAX_TOKENS = 4096
  TIMEOUT = 10 # seconds

  CLASSIFY_TOOLS = [{
    type: "function",
    function: {
      name: "classify_urls",
      description: "Classify each URL as article or non-article",
      parameters: {
        type: "object",
        properties: {
          classifications: {
            type: "array",
            items: {
              type: "object",
              properties: {
                index: { type: "integer", description: "The URL number from the list" },
                is_article: { type: "boolean", description: "true if this is an individual article/essay/blog post" },
                reason: { type: "string", description: "1-sentence description of what this page is" }
              },
              required: %w[index is_article reason]
            }
          }
        },
        required: ["classifications"]
      }
    }
  }].freeze

  # Classify URLs and return only those that are individual articles.
  # Each returned result gets a :classification_reason field.
  #
  # @param results [Array<Hash>] discovery results with :url, :title, :snippet keys
  # @return [Array<Hash>] filtered results (articles only), with :classification_reason added
  def filter_articles(results)
    return results if results.empty? || results.size <= 1

    url_list = results.map.with_index(1) do |r, i|
      parts = ["#{i}. #{r[:url]} — #{r[:title] || 'No title'}"]
      parts << "   Snippet: #{r[:snippet].to_s.truncate(200)}" if r[:snippet].present?
      parts.join("\n")
    end.join("\n")

    prompt = <<~PROMPT
      Classify each URL as either "article" or "non_article".

      An "article" is an individual piece of writing that can be read start to finish — an essay,
      blog post, opinion piece, or news article with substantive prose content.

      A "non_article" is anything else:
      - Index/listing pages (a page of links to other articles, even if titled "Essays" or "Writing")
      - Homepages, about pages, contact pages
      - Author profiles, tag/category pages, search results
      - Pages that are primarily a list of links rather than a single readable piece
      - Rankings, catalogs, or curated collections of other articles

      CRITICAL: Look at the snippet content. If the snippet is a list of essay/article titles
      (like "How to Do Great Work Having Kids How to Lose Time and Money The Shape of the Essay Field"),
      that's an INDEX PAGE listing links to other articles — classify as non_article.
      Real articles have prose: sentences with subjects and verbs forming coherent paragraphs.

      URLs to classify:
      #{url_list}

      Use the classify_urls tool to return your classifications.
    PROMPT

    classifications = classify_via_groq(prompt)
    return results unless classifications

    # Build index → classification map
    class_map = {}
    classifications.each do |c|
      c = c.symbolize_keys if c.respond_to?(:symbolize_keys)
      idx = (c[:index] || c["index"]).to_i
      class_map[idx] = c if idx > 0
    end

    # Filter to articles only, attach reason
    filtered = []
    results.each_with_index do |result, i|
      c = class_map[i + 1]
      is_article = c.nil? || (c[:is_article] || c["is_article"])
      if is_article
        result[:classification_reason] = (c&.dig(:reason) || c&.dig("reason"))&.to_s
        filtered << result
      else
        Rails.logger.debug "[ArticleUrlClassifierService] Filtered out: #{result[:url]} — #{c[:reason] || c['reason']}"
      end
    end

    # Safety: if everything was classified as non-article, return original
    return results if filtered.empty?

    Rails.logger.info "[ArticleUrlClassifierService] Kept #{filtered.size}/#{results.size} articles"
    filtered
  rescue => e
    Rails.logger.warn "[ArticleUrlClassifierService] filter_articles failed: #{e.class}: #{e.message}"
    results
  end

  # Identify publishing venues (personal blog, column page) from discovered URLs.
  # Uses Groq Maverick — venue identification is a simpler task.
  #
  # @param results [Array<Hash>] discovery results with :url keys
  # @param writer_name [String] the writer's name
  # @return [Array<String>] venue root URLs (e.g. ["https://paulgraham.com"])
  def identify_venues(results, writer_name:)
    return [] if results.empty? || writer_name.blank?
    return [] unless groq_api_key.present?

    urls = results.map { |r| r[:url] }.compact.uniq
    return [] if urls.empty?

    prompt = <<~PROMPT
      Given these URLs from articles by #{writer_name}, identify the writer's primary publishing
      venues (personal blog, column at a publication, Substack, Medium, etc.).

      URLs:
      #{urls.join("\n")}

      Return only venues where #{writer_name} regularly publishes their own writing.
      Do NOT include one-off interview sites, news sites that merely mention them, or social media profiles.
      Return the root URL of each venue (e.g. "https://paulgraham.com" not "https://paulgraham.com/ds.html").

      Use the identify_venues function to return the venues.
    PROMPT

    tools = [{
      type: "function",
      function: {
        name: "identify_venues",
        description: "Identify a writer's publishing venues",
        parameters: {
          type: "object",
          properties: {
            venues: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  url: { type: "string", description: "Root URL of the venue" },
                  name: { type: "string", description: "Name of the venue (e.g. 'Paul Graham Essays')" }
                },
                required: %w[url name]
              }
            }
          },
          required: ["venues"]
        }
      }
    }]

    body = {
      model: VENUE_MODEL,
      max_tokens: MAX_TOKENS,
      messages: [{ role: "user", content: prompt }],
      tools: tools,
      tool_choice: { type: "function", function: { name: "identify_venues" } }
    }

    response = groq_post(body, timeout: TIMEOUT)
    venues = parse_groq_tool_call(response, "identify_venues", "venues")
    return [] unless venues

    venues.filter_map { |v| v["url"] }.uniq
  rescue GroqApiClient::Error, GroqApiClient::ParseError, GroqApiClient::RateLimitError => e
    Rails.logger.warn "[ArticleUrlClassifierService] identify_venues failed: #{e.class}: #{e.message}"
    []
  rescue *TRANSIENT_ERRORS => e
    Rails.logger.warn "[ArticleUrlClassifierService] identify_venues network error: #{e.class}"
    []
  end

  # Override point for testing. Set this to skip the Groq API call.
  def test_classifications=(value)
    @test_classifications_set = true
    @test_classifications = value
  end

  # Call Groq Llama 3.3 70B for URL classification.
  def classify_via_groq(prompt)
    if @test_classifications_set
      return @test_classifications
    end
    return nil unless groq_api_key.present?

    body = {
      model: CLASSIFY_MODEL,
      max_tokens: MAX_TOKENS,
      messages: [{ role: "user", content: prompt }],
      tools: CLASSIFY_TOOLS,
      tool_choice: { type: "function", function: { name: "classify_urls" } }
    }

    response = groq_post(body, timeout: TIMEOUT)
    parse_groq_tool_call(response, "classify_urls", "classifications")
  end

  private

  # Parse a Groq tool_call response.
  def parse_groq_tool_call(response, function_name, key)
    choices = response["choices"]
    return nil unless choices.is_a?(Array) && choices.any?

    tool_calls = choices[0].dig("message", "tool_calls")
    return nil unless tool_calls.is_a?(Array) && tool_calls.any?

    function = tool_calls[0]["function"]
    return nil unless function&.dig("name") == function_name

    arguments = JSON.parse(function["arguments"])
    result = arguments[key]
    return nil unless result.is_a?(Array)

    result
  rescue JSON::ParserError
    nil
  end
end
