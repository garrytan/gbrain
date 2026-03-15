# Phase 1.5: Enhance an existing outline with editorial feedback + targeted gap-filling research.
#
# Uses ToolCallingLoop (proven pattern from ChatResponderService, PostResearchService)
# with search tools + a terminal `complete_outline` tool.
#
#   ┌──────────────────────────────────────────────────┐
#   │ INPUTS                                           │
#   │  ├─ existing outline (from Quick Phase 1)        │
#   │  ├─ editorial feedback                           │
#   │  └─ existing research context                    │
#   └───────────────────┬──────────────────────────────┘
#                       │
#                       ▼
#   ┌──────────────────────────────────────────────────┐
#   │ TOOL LOOP (max 3 iterations)                     │
#   │  ├─ Opus extended thinking reasons about feedback │
#   │  ├─ Optional: search_knowledge / search_web      │
#   │  │   (only when feedback implies missing info)   │
#   │  └─ complete_outline (terminal tool — returns    │
#   │     enhanced outline preserving structure)       │
#   └───────────────────┬──────────────────────────────┘
#                       │
#                       ▼
#   ┌──────────────────────────────────────────────────┐
#   │ OUTPUT                                           │
#   │  ├─ enhanced_outline (same structure, refined)   │
#   │  ├─ research_additions (tool call log)           │
#   │  ├─ prompt (system prompt used)                  │
#   │  └─ response (final LLM text)                    │
#   └──────────────────────────────────────────────────┘
#
# Designed as a standalone service (not mixed into PostReviseService)
# so it can cleanly become a 2.0 agent tool wrapper.
#
class PostOutlineEnhancerService
  include ToolCallingLoop

  MAX_ITERATIONS = 3

  def initialize(post, llm: nil)
    @post = post
    @bundle = post.content_bundle
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
  end

  # Enhance an outline with editorial feedback and optional targeted research.
  #
  # @param outline [Hash] Existing outline (symbolized keys)
  # @param feedback [String] Editorial feedback / revision instructions
  # @param research_context [Hash] Existing research context from Phase 1
  # @return [Hash] { enhanced_outline:, research_additions:, prompt:, response: }
  def enhance!(outline:, feedback:, research_context: {})
    @outline = outline
    @feedback = feedback
    @research_context = research_context

    messages = [{ role: :user, content: build_user_message }]
    result = run_tool_loop(messages)

    # Extract enhanced outline from terminal tool (complete_outline)
    terminal_call = result[:tool_call_log]&.find { |t| t[:name] == "complete_outline" }

    enhanced = if terminal_call
      input = terminal_call[:input]
      (input.is_a?(Hash) ? input : JSON.parse(input.to_json)).deep_symbolize_keys
    else
      # Fallback: retry with forced tool_choice (same pattern as PostVersionComparator)
      Rails.logger.warn "[PostOutlineEnhancer] complete_outline not called, retrying with forced tool_choice"
      retry_result = @llm.chat(
        messages: @_last_loop_messages || messages,
        system: loop_system_prompt,
        tools: tool_definitions,
        tool_choice: { type: "tool", name: "complete_outline" },
        max_tokens: 16384
      )
      tool_use = retry_result[:tool_use]&.find { |t| t[:name] == "complete_outline" }
      if tool_use
        (tool_use[:input].is_a?(Hash) ? tool_use[:input] : JSON.parse(tool_use[:input].to_json)).deep_symbolize_keys
      else
        Rails.logger.error "[PostOutlineEnhancer] complete_outline still not called after retry, using original outline"
        outline
      end
    end

    {
      enhanced_outline: enhanced,
      research_additions: result[:tool_call_log]&.select { |t| t[:name] != "complete_outline" } || [],
      prompt: loop_system_prompt,
      response: result[:content]
    }
  end

  # ── ToolCallingLoop interface ──────────────────────

  def tool_classes
    [SearchKnowledgeTool, SearchWebTool, CompleteOutlineTool]
  end

  def loop_system_prompt
    <<~PROMPT
      You are a senior editor enhancing a blog post outline for Garry's List, a civic engagement platform.

      You have an existing outline (from a prior Quick generation) and editorial feedback from the editor.
      Your job is to REFINE the outline — not rewrite it from scratch.

      ## What you can do:
      - Refine section themes and key_points to address the editorial feedback
      - Add evidence notes where the feedback identifies gaps
      - Search for specific facts only when the feedback implies missing info
        (e.g., "clarify where X came from" → search for attribution)
      - Adjust section emphasis or ordering if feedback explicitly requests it

      ## What you must preserve:
      - The overall section structure (same number of sections, same general topics)
      - All existing source references and evidence
      - The article_type classification
      - Featured media selections (featured_media_id, tweet_embeds)

      ## Rules:
      - Do 0-2 searches MAX. Only search when feedback implies a specific factual gap.
      - Most editorial feedback (tone, tightening, emphasis) needs NO research — just refine the outline notes.
      - When done, call complete_outline with the enhanced outline.
    PROMPT
  end

  def loop_llm_client = @llm
  def loop_user = nil
  def loop_max_iterations = MAX_ITERATIONS
  def loop_max_tokens = 16384  # Must be > thinking budget_tokens
  def loop_thinking_config = { type: "enabled", budget_tokens: 8192 }
  def loop_output_config = { effort: "high" }

  private

  def build_user_message
    sections_summary = (@outline[:sections] || []).map.with_index do |s, i|
      "  #{i}. #{s[:header] || s[:theme]}"
    end.join("\n")

    <<~MSG
      ## Editorial Feedback
      #{@feedback}

      ## Current Outline
      Article type: #{@outline[:article_type]}
      Sections:
      #{sections_summary}

      Full outline JSON:
      ```json
      #{JSON.pretty_generate(@outline)}
      ```

      ## Existing Research Context (Key Facts)
      #{(@research_context&.dig("key_facts") || []).map { |f| "- #{f}" }.join("\n")}

      Enhance this outline to address the editorial feedback. Search only if the feedback
      implies a specific factual gap. Then call complete_outline with the result.
    MSG
  end

  def tool_definitions
    tool_classes.map(&:to_tool_definition)
  end

  # ── Inline tool classes ────────────────────────────
  # Lightweight wrappers reusing existing search infrastructure.
  # These don't need chat-specific citation tracking.

  class SearchKnowledgeTool
    def self.name = "search_knowledge"
    def self.description
      "Search the Garry's List knowledge base for specific facts, prior coverage, or source material. " \
      "Use when editorial feedback implies a factual gap that existing research might cover."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query — specific names, claims, or topics" },
          limit: { type: "integer", description: "Max results (default 5)" }
        },
        required: ["query"]
      }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(user: nil) = nil

    def call(input)
      limit = (input["limit"] || 5).to_i.clamp(1, 10)
      results = HybridSearchService.search(input["query"], limit: limit)

      if results.empty?
        "No results found for: #{input['query']}"
      else
        results.map do |r|
          source = r[:source]
          "**#{source.title}** (#{source.source_type}, #{source.url})\n#{source.summary&.truncate(300)}"
        end.join("\n\n---\n\n")
      end
    rescue => e
      "Search error: #{e.message}"
    end
  end

  class SearchWebTool
    def self.name = "search_web"
    def self.description
      "Search the public web for specific information not in the knowledge base. " \
      "Use sparingly — only when editorial feedback requests a specific attribution or fact."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          num_results: { type: "integer", description: "Number of results (1-3, default 3)" }
        },
        required: ["query"]
      }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(user: nil) = nil

    def call(input)
      num = (input["num_results"] || 3).to_i.clamp(1, 5)
      results = WebSearchService.search(input["query"], num_results: num)

      if results.blank?
        "No web results found for: #{input['query']}"
      else
        results.map do |r|
          "**#{r[:title]}** (#{r[:url]})\n#{r[:content]&.truncate(400)}"
        end.join("\n\n---\n\n")
      end
    rescue => e
      "Web search error: #{e.message}"
    end
  end

  class CompleteOutlineTool
    def self.name = "complete_outline"
    def self.description
      "Submit the enhanced outline. Call this when you're done refining. " \
      "The outline must preserve the same structure as the original."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          article_type: { type: "string", description: "Article type classification (preserve from original)" },
          hook: { type: "string", description: "Opening hook concept" },
          closing: { type: "string", description: "Closing concept" },
          sections: {
            type: "array",
            items: {
              type: "object",
              properties: {
                header: { type: "string", description: "Section header" },
                theme: { type: "string", description: "Section theme/focus" },
                key_points: { type: "array", items: { type: "string" }, description: "Key points to cover" },
                sources: { type: "array", items: { type: "string" }, description: "Source URLs for this section" },
                evidence: { type: "array", items: { type: "string" }, description: "Evidence and facts" },
                editorial_notes: { type: "string", description: "Notes from editorial feedback about this section" }
              }
            },
            description: "Outline sections (preserve count and order from original unless feedback says otherwise)"
          },
          featured_media_id: { type: "integer", description: "Featured media ID (preserve from original)" },
          featured_media_caption: { type: "string", description: "Featured media caption" },
          tweet_embeds: {
            type: "array",
            items: {
              type: "object",
              properties: {
                url: { type: "string" },
                mode: { type: "string", enum: %w[expand compact] }
              }
            },
            description: "Tweet embeds (preserve from original)"
          },
          screenshottable_lines: {
            type: "array",
            items: { type: "string" },
            description: "Potential pull-quote candidates"
          },
          sounds_like_garry: {
            type: "array",
            items: { type: "string" },
            description: "Phrases that capture Garry's voice"
          }
        },
        required: %w[article_type sections]
      }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(user: nil) = nil

    def call(input)
      # Terminal tool — just acknowledge. The service extracts the input from tool_call_log.
      "Outline enhancement complete."
    end
  end
end
