# Encapsulates LLM thinking configuration for post generation.
#
# Three presets:
#   quick    — Opus, no thinking, forced tool_choice (eval iteration)
#   standard — Opus, adaptive thinking, auto tool_choice (default for production)
#   deep     — Opus, enabled thinking with 32K budget (auto-detected for complex content)
#
# Auto-detection runs between Phase 1 (research) and Phase 2 (writing),
# examining research output to determine if deep thinking is warranted.
#
#   ThinkingStrategy.from_research(research:, outline:, synthesis_context:)
#
# Triggers for deep thinking:
#   1. Synthesis context present (multi-version comparison)
#   2. Sensitive article types (community_defense, expose_accountability)
#   3. Creative article types (satire_creative)
#   4. Long-form (6+ sections)
#   5. Contradictory sources (5+ evidence items with speculative threads)
#
class ThinkingStrategy
  attr_reader :thinking, :max_tokens_research, :max_tokens_write, :effort,
              :label, :tool_choice_mode, :reason

  PRESETS = {
    quick: {
      thinking: nil,
      max_tokens_research: 16384,
      max_tokens_write: 65536,
      effort: "max",
      label: "quick",
      tool_choice_mode: :forced
    },
    standard: {
      thinking: { type: "adaptive" },
      max_tokens_research: 32768,
      max_tokens_write: 65536,
      effort: "max",
      label: "lfg",
      tool_choice_mode: :auto
    },
    deep: {
      thinking: { type: "enabled", budget_tokens: 32768 },
      max_tokens_research: 32768,
      max_tokens_write: 65536,
      effort: "max",
      label: "lfg",
      tool_choice_mode: :auto
    }
  }.freeze

  def initialize(thinking:, max_tokens_research:, max_tokens_write:, effort:, label:, tool_choice_mode:, reason: nil)
    @thinking = thinking
    @max_tokens_research = max_tokens_research
    @max_tokens_write = max_tokens_write
    @effort = effort
    @label = label
    @tool_choice_mode = tool_choice_mode
    @reason = reason
  end

  def self.quick    = new(**PRESETS[:quick])
  def self.standard = new(**PRESETS[:standard])
  def self.deep     = new(**PRESETS[:deep])

  # Auto-detect thinking depth from Phase 1 research output.
  def self.from_research(research:, outline:, synthesis_context: nil)
    research = (research || {}).deep_symbolize_keys
    outline = (outline || {}).deep_symbolize_keys

    reason = deep_thinking_reason(research, outline, synthesis_context)
    reason ? new(**PRESETS[:deep], reason: reason) : standard
  end

  def deep?
    thinking.is_a?(Hash) && (thinking[:type] == "enabled" || thinking["type"] == "enabled")
  end

  def tool_choice
    if tool_choice_mode == :forced
      { type: "tool", name: "create_post" }
    else
      { type: "auto" }
    end
  end

  def to_metadata
    meta = { "thinking_strategy" => label, "deep_thinking" => deep? }
    meta["deep_thinking_reason"] = reason if reason
    meta
  end

  private_class_method def self.deep_thinking_reason(research, outline, synthesis_context)
    return "synthesis" if synthesis_context.present?

    article_type = outline.dig(:article_type)
    return "sensitive_article_type:#{article_type}" if article_type.in?(%w[community_defense expose_accountability])
    return "creative_article_type:#{article_type}" if article_type == "satire_creative"

    sections = outline.dig(:sections) || []
    return "long_form:#{sections.length}_sections" if sections.length >= 6

    evidence = research.dig(:evidence_inventory) || []
    if evidence.length >= 5
      threads = research.dig(:narrative_threads) || []
      return "contradictory_sources:#{evidence.length}_evidence_with_speculative_threads" if threads.any? { |t| t[:potential_strength] == "SPECULATIVE" }
    end

    nil
  end
end
