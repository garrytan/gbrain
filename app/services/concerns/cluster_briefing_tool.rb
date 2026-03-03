# Shared LLM tool schema + calling mechanics for clustering articles into
# scored story pitches. Used by services that need the same produce_briefing
# tool but differ in prompt construction and persistence.
#
#   ┌──────────────────────────────────┐
#   │      ClusterBriefingTool         │
#   │                                  │
#   │  BRIEFING_TOOL_SCHEMA            │  ← tool definition constant
#   │  call_clustering_llm(prompt:)    │  ← LLM call + response parsing
#   │  parse_briefing_response(resp)   │  ← extract clusters from tool_use
#   └──────────────┬───────────────────┘
#                  │ included by
#          ┌───────┴────────┐
#          │                │
#   NewsScanClustering    PostSourceFinder
#   Service               Service
#          │                │
#   build_prompt()        build_prompt()     ← each builds own prompt
#   format_articles()     format_articles()  ← field names differ per article type
#   persist_clusters()    (no persistence)   ← only NewsScan persists
#
# Including class must:
#   - Have @llm (LlmClient instance) set in initialize
#   - Include VerboseLogging for the log() method
#
module ClusterBriefingTool
  extend ActiveSupport::Concern

  BRIEFING_TOOL_SCHEMA = {
    name: "produce_briefing",
    description: "Produce editorial briefing with scored story clusters",
    input_schema: {
      type: "object",
      properties: {
        clusters: {
          type: "array",
          items: {
            type: "object",
            properties: {
              headline: {
                type: "string",
                description: "Sharp, specific headline for this story angle"
              },
              angle: {
                type: "string",
                description: "Story angle (e.g., 'policy impact', 'community reaction', 'follow the money')"
              },
              why_interesting: {
                type: "string",
                description: "1-2 sentences: why an admin should care about this right now"
              },
              worthiness_score: {
                type: "integer",
                description: "0-100 worthiness score. 80+ = must cover, 50-79 = interesting, 40-49 = marginal, <40 = skip"
              },
              article_ids: {
                type: "array",
                items: { type: "integer" },
                description: "IDs of articles in this cluster"
              },
              evidence_preview: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    title: { type: "string" },
                    url: { type: "string" },
                    date: { type: "string" },
                    key_quote: { type: "string", description: "Most telling quote from this article" },
                    source: { type: "string", description: "Source type: 'exa' or 'captain'" }
                  },
                  required: %w[title url]
                },
                description: "Key evidence from articles for quick admin scanning"
              },
              editorial_brief: {
                type: "string",
                description: "Full editorial suggestion: factual core, angle, which sources to emphasize, what to dig deeper on"
              }
            },
            required: %w[headline worthiness_score article_ids]
          }
        }
      },
      required: ["clusters"]
    }
  }.freeze

  # Sends the prompt as a user message with the produce_briefing tool forced.
  # Returns Array<Hash> of cluster data, or nil if LLM returns no valid response.
  #
  # The prompt must be a complete string containing all context (channel/post info,
  # formatted articles, instructions). This method handles only the LLM mechanics.
  def call_clustering_llm(prompt:, max_tokens: 16384)
    response = Timeout.timeout(120, Timeout::Error, "LLM clustering call timed out after 120s") do
      @llm.chat(
        messages: [{ role: :user, content: prompt }],
        tools: [BRIEFING_TOOL_SCHEMA],
        tool_choice: { type: "tool", name: "produce_briefing" },
        max_tokens: max_tokens
      )
    end

    parse_briefing_response(response)
  rescue Timeout::Error => e
    Rails.logger.warn("[ClusterBriefingTool] #{e.message}")
    nil
  end

  # Extracts the clusters array from an LLM tool_use response.
  # Returns Array<Hash> or nil.
  def parse_briefing_response(response)
    tool_use = response[:tool_use]&.first
    unless tool_use
      log "[ClusterBriefingTool].parse_briefing_response - no tool response"
      return nil
    end

    input = tool_use[:input]
    clusters = input.is_a?(Hash) ? input["clusters"] || input[:clusters] : nil

    unless clusters.is_a?(Array)
      log "[ClusterBriefingTool].parse_briefing_response - invalid response format"
      return nil
    end

    log "[ClusterBriefingTool].parse_briefing_response - #{clusters.length} clusters returned"
    clusters
  end
end
