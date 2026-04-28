# Revise an existing research briefing based on editorial feedback.
#
# Uses ToolCallingLoop (same pattern as PostOutlineEnhancerService) with
# search tools + a terminal `complete_research_briefing` tool.
#
#   ┌──────────────────────────────────────────────────────────────┐
#   │ INPUTS                                                       │
#   │  ├─ existing research briefing (from Phase 1b)               │
#   │  ├─ editorial feedback                                       │
#   │  └─ current outline (for context alignment)                  │
#   └───────────────────┬──────────────────────────────────────────┘
#                       │
#                       ▼
#   ┌──────────────────────────────────────────────────────────────┐
#   │ TOOL LOOP (max 3 iterations)                                 │
#   │  ├─ Opus extended thinking reasons about feedback            │
#   │  ├─ Optional: search_knowledge / search_web                  │
#   │  │   (only when feedback implies missing info)               │
#   │  └─ complete_research_briefing (terminal tool — returns      │
#   │     revised briefing preserving structure)                   │
#   └───────────────────┬──────────────────────────────────────────┘
#                       │
#                       ▼
#   ┌──────────────────────────────────────────────────────────────┐
#   │ OUTPUT                                                       │
#   │  ├─ revised_briefing (same JSONB structure, updated)         │
#   │  ├─ research_additions (tool call log)                       │
#   │  ├─ prompt (system prompt used)                              │
#   │  └─ response (final LLM text)                                │
#   └──────────────────────────────────────────────────────────────┘
#
class ResearchBriefingReviserService
  include ToolCallingLoop
  include ResearchBriefingNormalizable

  MAX_ITERATIONS = 3

  def initialize(post, llm: nil)
    @post = post
    @bundle = post.content_bundle
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
  end

  # Revise a research briefing with editorial feedback and optional targeted research.
  #
  # @param briefing [Hash] Existing briefing (symbolized keys)
  # @param feedback [String] Editorial feedback / revision instructions
  # @param outline [Hash] Current outline for context alignment
  # @return [Hash] { revised_briefing:, research_additions:, prompt:, response: }
  def revise!(briefing:, feedback:, outline: {})
    @briefing = briefing
    @feedback = feedback
    @outline = outline

    messages = [{ role: :user, content: build_user_message }]
    result = run_tool_loop(messages)

    # Extract revised briefing from terminal tool
    terminal_call = result[:tool_call_log]&.find { |t| t[:name] == "complete_research_briefing" }

    revised = if terminal_call
      input = terminal_call[:input]
      (input.is_a?(Hash) ? input : JSON.parse(input.to_json)).with_indifferent_access
    else
      # Retry with forced tool_choice
      Rails.logger.warn "[ResearchBriefingReviser] complete_research_briefing not called, retrying with forced tool_choice"
      retry_result = @llm.chat(
        messages: @_last_loop_messages || messages,
        system: loop_system_prompt,
        tools: tool_definitions,
        tool_choice: { type: "tool", name: "complete_research_briefing" },
        max_tokens: 16384
      )
      tool_use = retry_result[:tool_use]&.find { |t| t[:name] == "complete_research_briefing" }
      if tool_use
        (tool_use[:input].is_a?(Hash) ? tool_use[:input] : JSON.parse(tool_use[:input].to_json)).with_indifferent_access
      else
        Rails.logger.error "[ResearchBriefingReviser] complete_research_briefing still not called after retry, using original briefing"
        @briefing
      end
    end

    {
      revised_briefing: normalize_briefing_output(revised),
      research_additions: result[:tool_call_log]&.select { |t| t[:name] != "complete_research_briefing" } || [],
      prompt: loop_system_prompt,
      response: result[:content]
    }
  end

  # ── ToolCallingLoop interface ──────────────────────

  def tool_classes
    [SearchKnowledgeTool, SearchWebTool, CompleteResearchBriefingTool]
  end

  def loop_system_prompt
    <<~PROMPT
      You are a senior research analyst revising an existing research briefing for a Garry's List blog post.

      You have an existing briefing and editorial feedback from the editor.
      Your job is to REVISE the briefing — not rewrite it from scratch.

      ## What you can do:
      - Update the topic summary to reflect editorial direction
      - Add, remove, or modify items within sections based on feedback
      - Add new sections if the feedback identifies missing topic areas
      - Update key figures with new information
      - Add or resolve open questions
      - Adjust narrative thread strength ratings based on new evidence
      - Search for specific facts only when the feedback implies missing information

      ## What you must preserve:
      - The overall thematic organization (sections organized by topic)
      - All existing source attributions and URLs
      - Item type classifications (statistic, quote, story, event, policy)
      - Source labels and attribution accuracy

      ## Rules:
      - Do 0-2 searches MAX. Only search when feedback implies a specific factual gap.
      - Most editorial feedback needs NO research — just refine the briefing content.
      - When done, call complete_research_briefing with the revised briefing.
    PROMPT
  end

  def loop_llm_client = @llm
  def loop_user = nil
  def loop_max_iterations = MAX_ITERATIONS
  def loop_max_tokens = 16384
  def loop_thinking_config = { type: "enabled", budget_tokens: 8192 }
  def loop_output_config = { effort: "high" }

  # Override ToolCallingLoop's tool factory so SearchKnowledgeTool gets the
  # post's newsroom. Without this the tool's hybrid_search runs unscoped and
  # returns chunks from every newsroom's corpus into the briefing prompt.
  def build_tool_instance(tool_class)
    if tool_class == SearchKnowledgeTool
      tool_class.new(user: loop_user, newsroom: @post.newsroom)
    else
      super
    end
  end

  private

  def build_user_message
    sections_summary = (@briefing[:sections] || []).map.with_index do |s, i|
      s = s.is_a?(Hash) ? s.with_indifferent_access : s
      "  #{i + 1}. #{s[:title]} (#{(s[:items] || []).length} items)"
    end.join("\n")

    outline_summary = if @outline.present? && @outline[:sections].present?
      (@outline[:sections] || []).map.with_index do |s, i|
        s = s.is_a?(Hash) ? s.with_indifferent_access : s
        "  #{i}. #{s[:header] || s[:theme]}"
      end.join("\n")
    end

    <<~MSG
      ## Editorial Feedback
      #{@feedback}

      ## Current Research Briefing
      Topic: #{@briefing[:topic_summary]}
      Sections:
      #{sections_summary}

      Full briefing JSON:
      ```json
      #{JSON.pretty_generate(@briefing)}
      ```

      #{outline_summary ? "## Current Outline\n#{outline_summary}\n" : ""}
      Revise this briefing to address the editorial feedback. Search only if the feedback
      implies a specific factual gap. Then call complete_research_briefing with the result.
    MSG
  end

  def tool_definitions
    tool_classes.map(&:to_tool_definition)
  end

  # ── Inline tool classes ────────────────────────────

  class SearchKnowledgeTool
    def self.name = "search_knowledge"
    def self.description
      "Search this newsroom's knowledge base for specific facts, prior coverage, or source material."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          limit: { type: "integer", description: "Max results (default 5)" }
        },
        required: ["query"]
      }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(user: nil, newsroom: nil)
      @newsroom = newsroom
    end

    def call(input)
      limit = (input["limit"] || 5).to_i.clamp(1, 10)
      chunks = ContentChunk.hybrid_search(input["query"], limit: limit, newsroom: @newsroom)

      if chunks.empty?
        "No results found for: #{input['query']}"
      else
        chunks.map do |chunk|
          source = chunk.content_source
          "**#{source.title}** (#{source.source_type}, #{source.source_url})\n#{source.summary&.truncate(300)}"
        end.join("\n\n---\n\n")
      end
    rescue => e
      "Search error: #{e.message}"
    end
  end

  class SearchWebTool
    def self.name = "search_web"
    def self.description
      "Search the public web for specific information not in the knowledge base."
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

  class CompleteResearchBriefingTool
    def self.name = "complete_research_briefing"
    def self.description
      "Submit the revised research briefing. Call this when you're done revising."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          topic_summary: {
            type: "string",
            description: "1-paragraph overview of the research landscape."
          },
          sections: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            description: "Thematic sections grouping related evidence.",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "Section theme name" },
                summary: { type: "string", description: "2-3 sentence synthesis" },
                items: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "object",
                    properties: {
                      type: { type: "string", enum: %w[statistic quote story event policy] },
                      content: { type: "string" },
                      source_url: { type: "string" },
                      source_label: { type: "string" },
                      speaker: { type: "string" },
                      context: { type: "string" }
                    },
                    required: %w[type content source_label]
                  }
                },
                media: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      media_id: { type: "integer" },
                      description: { type: "string" }
                    },
                    required: %w[media_id description]
                  }
                },
                sources: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      url: { type: "string" },
                      title: { type: "string" },
                      domain: { type: "string" }
                    },
                    required: %w[url domain]
                  }
                }
              },
              required: %w[title summary items]
            }
          },
          key_figures: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                role: { type: "string" },
                key_facts: { type: "array", items: { type: "string" } },
                key_quotes: { type: "array", items: { type: "string" } },
                source_urls: { type: "array", items: { type: "string" } }
              },
              required: %w[name role key_facts source_urls]
            }
          },
          open_questions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                question: { type: "string" },
                context: { type: "string" }
              },
              required: %w[question context]
            }
          },
          narrative_threads: {
            type: "array",
            items: {
              type: "object",
              properties: {
                angle: { type: "string" },
                supporting_evidence: { type: "array", items: { type: "string" } },
                potential_strength: { type: "string", enum: %w[strong moderate speculative] }
              },
              required: %w[angle supporting_evidence potential_strength]
            }
          }
        },
        required: %w[topic_summary sections]
      }
    end

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(user: nil) = nil

    def call(input)
      "Research briefing revision complete."
    end
  end
end
