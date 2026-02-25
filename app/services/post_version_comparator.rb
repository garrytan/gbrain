# Compares 2+ post versions to produce synthesis instructions for a final generation.
#
# Data flow:
#   ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
#   │ PostVersion 1 │  │ PostVersion 2 │  │ Current Post │
#   │  .title       │  │  .title       │  │  .title      │
#   │  .tldr        │  │  .tldr        │  │  .tldr       │
#   │  .body        │  │  .body        │  │  .body       │
#   └──────┬───────┘  └──────┬───────┘  └──────┬───────┘
#          │                 │                  │
#          └─────────────────┴──────────────────┘
#                            │
#                            ▼
#              ┌──────────────────────────┐
#              │ Opus 4.6 thinking+effort:high│
#              │ compare_versions tool     │
#              │ ~3-5 min                  │
#              └────────────┬─────────────┘
#                           │
#                           ▼
#              post.synthesis_context = {
#                compared_at, version_ids_compared,
#                overall_assessment, per_version[],
#                synthesis_instructions
#              }
#
class PostVersionComparator
  MAX_WORDS_PER_VERSION = 8_000

  def initialize(post, version_ids: [], include_current: true, processing_run: nil)
    @post = post
    @version_ids = version_ids
    @include_current = include_current
    @processing_run = processing_run
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
  end

  def compare!
    versions_data = gather_versions
    raise "Need at least 2 versions to compare" if versions_data.length < 2

    prompt = build_comparison_prompt(versions_data)
    comparison = call_llm(prompt, versions_data)

    # Persist to post
    @post.update_column(:synthesis_context, comparison)

    # Also store in processing_run metadata for debugging
    if @processing_run
      metadata = @processing_run.metadata || {}
      metadata["comparison"] = comparison
      @processing_run.update_column(:metadata, metadata)
    end

    comparison
  end

  private

  def gather_versions
    versions = []

    # Gather specific versions by ID, or auto-pick most recent
    if @version_ids.any?
      PostVersion.where(id: @version_ids, post_id: @post.id).chronological.each do |pv|
        versions << version_data_from_snapshot(pv)
      end
    else
      # Auto-pick: most recent non-manual version
      recent = @post.post_versions.where.not(snapshot_trigger: "manual").ordered.first
      if recent
        versions << version_data_from_snapshot(recent)
      end
    end

    # Include current post state
    if @include_current
      versions << version_data_from_post
    end

    versions
  end

  def version_data_from_snapshot(pv)
    {
      label: "Version #{pv.version_number} (#{pv.snapshot_trigger}, #{pv.created_at.strftime('%Y-%m-%d %H:%M')})",
      version_id: pv.id,
      version_number: pv.version_number,
      source: "version",
      title: pv.title || "",
      subtitle: pv.content_snapshot["subtitle"] || "",
      tldr: pv.tldr || "",
      body: truncate_body(pv.body || ""),
      confidence: pv.confidence,
      user_prompt: pv.content_snapshot["user_prompt"]
    }
  end

  def version_data_from_post
    {
      label: "Current Post (#{@post.generation_status}, #{@post.updated_at.strftime('%Y-%m-%d %H:%M')})",
      version_id: nil,
      version_number: nil,
      source: "current",
      title: @post.title || "",
      subtitle: @post.subtitle || "",
      tldr: @post.structured_content&.dig("tldr") || "",
      body: truncate_body(@post.structured_content&.dig("body") || ""),
      confidence: @post.structured_content&.dig("meta", "confidence"),
      user_prompt: @post.user_prompt
    }
  end

  def truncate_body(body)
    words = body.split
    return body if words.length <= MAX_WORDS_PER_VERSION
    words.first(MAX_WORDS_PER_VERSION).join(" ") + "\n\n[Truncated at #{MAX_WORDS_PER_VERSION} words — #{words.length} total]"
  end

  def build_comparison_prompt(versions_data)
    sections = versions_data.map.with_index do |v, i|
      letter = ("A".ord + i).chr
      parts = ["## Version #{letter}: #{v[:title]}"]
      parts << "- Label: #{v[:label]}"
      parts << "- Confidence: #{v[:confidence]}" if v[:confidence]
      parts << "- Revision instructions: #{v[:user_prompt]}" if v[:user_prompt].present?
      parts << ""
      parts << "### Subtitle"
      parts << v[:subtitle]
      parts << ""
      parts << "### TL;DR"
      parts << v[:tldr]
      parts << ""
      parts << "### Full Body"
      parts << v[:body]
      parts.join("\n")
    end

    <<~PROMPT
      You are comparing multiple versions of the same blog post for Garry's List, a civic engagement platform.
      Your job is NOT to write the final post — it's to produce a detailed critique and synthesis
      plan that another AI will use to write the best possible version.

      #{sections.join("\n\n---\n\n")}

      ## Your Task

      Analyze each version carefully. Be SPECIFIC — use quoted excerpts, not vague descriptions.

      1. **Strengths and weaknesses of each version.** What works, what doesn't, and why.
         - Voice: Which version sounds more like a confident pundit vs a cautious staffer?
         - Data: Which version uses numbers more effectively?
         - Structure: Which has better flow, pacing, section breaks?
         - Headlines: Which title is punchier, more specific, more attention-grabbing?
         - Closing: Which ending is stronger — calls to action, emotional crescendo, etc.?

      2. **Best excerpts from each version.** Quote the actual text that should be preserved.
         Don't say "Version A has a better opening." Say "Version A's opening ('The math is
         brutally simple: California lost $340 billion...') is stronger because it leads with
         a concrete number."

      3. **Synthesis instructions.** Detailed prose telling a writer exactly what to take from
         each version and how to combine them. Be directive: "Use Version A's headline. Open
         with Version B's hook paragraph. The homelessness data section from Version A is the
         strongest section in either piece — preserve it nearly verbatim."

      4. **Gaps ALL versions missed.** What research or angles are absent from every version?

      Call the compare_versions tool with your analysis.
    PROMPT
  end

  def call_llm(prompt, versions_data)
    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      tools: [comparison_tool],
      tool_choice: { type: "auto" },
      thinking: { type: "adaptive" },
      effort: "high",
      max_tokens: 16384
    )

    tool_use = response[:tool_use]&.find { |t| t[:name] == "compare_versions" }

    # Retry with forced tool_choice if model didn't use the tool
    unless tool_use
      Rails.logger.warn "[PostVersionComparator] Model did not call compare_versions, retrying with forced tool_choice"
      response = @llm.chat(
        messages: [{ role: :user, content: prompt }],
        tools: [comparison_tool],
        tool_choice: { type: "tool", name: "compare_versions" },
        effort: "high",
        max_tokens: 16384
      )
      tool_use = response[:tool_use]&.first
    end

    raise "No tool response from comparator LLM" unless tool_use

    input = tool_use[:input]
    result = input.is_a?(Hash) ? input.deep_stringify_keys : input.to_h.deep_stringify_keys

    # Add metadata
    result["compared_at"] = Time.current.iso8601
    result["version_ids_compared"] = versions_data.map { |v| v[:version_id] }.compact
    result["include_current_post"] = versions_data.any? { |v| v[:source] == "current" }

    result
  end

  def comparison_tool
    {
      name: "compare_versions",
      description: "Submit your comparison analysis of the post versions",
      input_schema: {
        type: "object",
        properties: {
          overall_assessment: {
            type: "string",
            description: "2-3 paragraph comparative analysis. Which version is better overall and why? What are the key differences in voice, structure, and evidence?"
          },
          per_version: {
            type: "array",
            items: {
              type: "object",
              properties: {
                version_label: { type: "string", description: "Label identifying which version (e.g., 'Version A: $76.5B in Fraud')" },
                strengths: {
                  type: "array",
                  items: { type: "string" },
                  description: "Specific strengths with quoted evidence"
                },
                weaknesses: {
                  type: "array",
                  items: { type: "string" },
                  description: "Specific weaknesses with examples"
                },
                best_excerpts: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      section: { type: "string", description: "Section name or topic area" },
                      excerpt: { type: "string", description: "Exact quoted text from this version" },
                      why: { type: "string", description: "Why this excerpt should be preserved" }
                    },
                    required: %w[section excerpt why]
                  },
                  description: "Specific excerpts worth preserving, with quoted text"
                }
              },
              required: %w[version_label strengths weaknesses best_excerpts]
            },
            description: "Per-version analysis with strengths, weaknesses, and best excerpts"
          },
          synthesis_instructions: {
            type: "string",
            description: "Detailed prose instructions for the final generation. Be directive: which headline to use, which opening, which sections to preserve verbatim, which to rewrite, which data points to include from each version. This is the most important field — it directly guides the final writer."
          },
          gaps_all_versions_missed: {
            type: "array",
            items: { type: "string" },
            description: "Research gaps or angles that ALL versions failed to cover"
          }
        },
        required: %w[overall_assessment per_version synthesis_instructions]
      }
    }
  end
end
