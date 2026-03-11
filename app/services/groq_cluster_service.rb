# frozen_string_literal: true

# Fast editorial clustering using Groq (Llama 3.3 70B, ~1.2s).
#
# Takes a query + array of articles, returns scored story-angle clusters
# matching ClusterBriefingTool's produce_briefing schema.
#
# Uses GroqApiClient concern for HTTP, error classification, and retry.
# Returns nil on any failure — caller must handle fallback to unclustered results.
#
# Pipeline position:
#   PostSourceFinderService → [this service] → clustered result
#   (also usable by NewsScanClusteringService as a faster alternative to Sonnet)
#
#   Articles (from Perplexity, Exa, Captain)
#     │
#     ▼
#   GroqClusterService#cluster!
#     │ builds prompt + OpenAI function_call schema
#     ▼
#   Groq API (Llama 3.3 70B, ~1.2s)  [via GroqApiClient]
#     │ returns produce_briefing tool_call
#     ▼
#   Parse → Array<Hash> (ClusterBriefingTool format)
#     or nil on failure
#
class GroqClusterService
  include GroqApiClient

  MODEL = "llama-3.3-70b-versatile"
  TIMEOUT = 5           # seconds per attempt (×2 worst case = 10s)
  MAX_RETRIES = 1       # retry once on transient errors
  MAX_TOKENS = 4096

  def initialize(verbose: false)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Cluster articles into scored editorial story angles.
  #
  # @param query [String] the search query / article idea
  # @param articles [Array<Hash>] articles with :title, :url, :snippet, :score, :date
  # @return [Array<Hash>, nil] clusters matching ClusterBriefingTool schema, or nil on failure
  def cluster!(query:, articles:)
    return nil if articles.empty?

    unless groq_api_key.present?
      log "[GroqClusterService] API key not configured, skipping clustering"
      return nil
    end

    log "[GroqClusterService] clustering #{articles.size} articles for query=#{query.to_s.truncate(60)}"

    prompt = build_clustering_prompt(query, articles)

    body = {
      model: MODEL,
      max_tokens: MAX_TOKENS,
      messages: [{ role: "user", content: prompt }],
      tools: [build_openai_tool_schema],
      tool_choice: { type: "function", function: { name: "produce_briefing" } }
    }

    start_time = Time.current
    response = groq_request_with_retry(body, timeout: TIMEOUT, max_retries: MAX_RETRIES)
    duration = Time.current - start_time

    return nil unless response

    clusters = parse_response(response, articles)

    log "[GroqClusterService] #{clusters&.size || 0} clusters in #{(duration * 1000).round}ms"
    clusters
  end

  private

  def build_clustering_prompt(query, articles)
    articles_text = articles.map.with_index(1) do |a, i|
      lines = ["[Article #{i}]"]
      lines << "Title: #{a[:title]}" if a[:title].present?
      lines << "URL: #{a[:url]}" if a[:url].present?
      lines << "Published: #{a[:date]}" if a[:date].present?
      lines << "Relevance: #{a[:score]}" if a[:score].present?
      lines << "Snippet: #{a[:snippet].to_s.truncate(500)}" if a[:snippet].present?
      lines.join("\n")
    end.join("\n\n")

    <<~PROMPT
      You are an editorial intelligence analyst for Garry's List, a civic
      engagement platform. Your job is to identify newsworthy story angles
      from search results and produce actionable editorial briefs.

      ## Query (Article Idea)
      #{query}

      ## Search Results
      #{articles_text}

      ## Instructions

      Cluster these articles into story angles. For each cluster:
      1. Write a sharp, specific headline that captures the angle
      2. Score worthiness 0-100:
         - 80+ = must cover, highly relevant to the query
         - 50-79 = interesting angle worth exploring
         - 30-49 = marginal, tangential to the main story
         - <30 = not worth admin time
      3. Write "why_interesting" — 1-2 sentences explaining why an admin should care
      4. Write "editorial_brief" — your suggested editorial direction:
         - What the story is about (factual core)
         - Which sources to lead with and why
         - What angle makes this Garry's List material
      5. Extract evidence_preview with key quotes for quick scanning
      6. Include article_ids (1-indexed from the list above)

      Group articles that genuinely belong together by topic/angle.
      Do NOT force unrelated articles into the same cluster.
      Score ruthlessly — only truly relevant angles deserve 80+.

      Use the produce_briefing tool to return your clusters.
    PROMPT
  end

  def build_openai_tool_schema
    # Translate ClusterBriefingTool's Anthropic format to OpenAI function_call format
    anthropic_schema = ClusterBriefingTool::BRIEFING_TOOL_SCHEMA

    {
      type: "function",
      function: {
        name: anthropic_schema[:name],
        description: anthropic_schema[:description],
        parameters: anthropic_schema[:input_schema]
      }
    }
  end

  def parse_response(response, articles)
    choices = response["choices"]
    unless choices.is_a?(Array) && choices.any?
      log "[GroqClusterService] no choices in response"
      return nil
    end

    message = choices[0]["message"]
    finish_reason = choices[0]["finish_reason"]

    # "tool_calls" is normal when tool_choice forces a function call
    unless %w[stop tool_calls].include?(finish_reason)
      log "[GroqClusterService] unexpected finish_reason: #{finish_reason}"
      return nil if finish_reason == "content_filter"
    end

    tool_calls = message&.dig("tool_calls")
    unless tool_calls.is_a?(Array) && tool_calls.any?
      log "[GroqClusterService] no tool_calls in response"
      return nil
    end

    tool_call = tool_calls[0]
    function = tool_call["function"]

    unless function&.dig("name") == "produce_briefing"
      log "[GroqClusterService] unexpected function name: #{function&.dig('name')}"
      return nil
    end

    arguments = JSON.parse(function["arguments"])
    clusters = arguments["clusters"]

    unless clusters.is_a?(Array)
      log "[GroqClusterService] clusters not an array in response"
      return nil
    end

    return nil if clusters.empty?

    # Validate article_ids reference real articles
    valid_ids = (1..articles.size).to_set
    clusters.each do |cluster|
      if cluster["article_ids"].is_a?(Array)
        cluster["article_ids"] = cluster["article_ids"].select { |id| valid_ids.include?(id.to_i) }
      end
    end

    clusters
  rescue JSON::ParserError => e
    log "[GroqClusterService] failed to parse tool_call arguments: #{e.message}"
    nil
  end
end
