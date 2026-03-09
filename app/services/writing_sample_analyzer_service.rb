# frozen_string_literal: true

# Analyzes a writing sample using Sonnet to extract voice characteristics.
# Stores analysis results in the ContentSource metadata as "voice_analysis".
#
# Usage:
#   WritingSampleAnalyzerService.new(source).analyze!
class WritingSampleAnalyzerService
  include VerboseLogging

  class AnalysisError < StandardError; end

  ANALYZE_WRITING_SAMPLE_TOOL = {
    name: "analyze_writing_sample",
    description: "Analyze a writing sample to extract voice characteristics, patterns, and style markers.",
    input_schema: {
      type: "object",
      properties: {
        sentence_patterns: {
          type: "string",
          description: "How sentences are constructed — length variation, fragments, rhythm patterns"
        },
        vocabulary_register: {
          type: "string",
          description: "Formality level, jargon usage, word sophistication"
        },
        emotional_tone: {
          type: "string",
          description: "Dominant emotional register — passionate, measured, irreverent, etc."
        },
        rhetorical_devices: {
          type: "array",
          items: { type: "string" },
          description: "Specific rhetorical techniques used (anaphora, juxtaposition, etc.)"
        },
        opening_patterns: {
          type: "string",
          description: "How the writer begins pieces — bold claim, question, anecdote, etc."
        },
        closing_patterns: {
          type: "string",
          description: "How the writer ends pieces — call to action, vision statement, etc."
        },
        specifics_usage: {
          type: "string",
          description: "How the writer uses names, numbers, data, quotes"
        },
        signature_phrases: {
          type: "array",
          items: { type: "string" },
          description: "Phrases or constructions that feel distinctive to this writer"
        },
        anti_patterns: {
          type: "array",
          items: { type: "string" },
          description: "Things this writer clearly avoids or would never say"
        },
        overall_energy: {
          type: "string",
          description: "One-sentence summary of the writer's overall energy and feel"
        }
      },
      required: %w[sentence_patterns vocabulary_register emotional_tone overall_energy]
    }
  }.freeze

  REQUIRED_KEYS = %w[sentence_patterns vocabulary_register emotional_tone overall_energy].freeze

  def initialize(source, verbose: false)
    @source = source
    @verbose = verbose
    self.verbose_logging = verbose
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
  end

  def analyze!
    # Idempotent — skip if already analyzed
    return if @source.metadata&.dig("voice_analysis").present?

    raise AnalysisError, "No content to analyze" if @source.raw_content.blank?

    log "[WritingSampleAnalyzer] Analyzing source ##{@source.id} (#{@source.raw_content.length} chars)"

    prompt = build_prompt
    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      tools: [ANALYZE_WRITING_SAMPLE_TOOL],
      tool_choice: { type: "tool", name: "analyze_writing_sample" },
      max_tokens: 3000
    )

    tool_use = response[:tool_use]&.first
    raise AnalysisError, "No analysis response from LLM" unless tool_use

    result = tool_use[:input]
    result = result.is_a?(Hash) ? result.stringify_keys : result.to_h.stringify_keys
    validate_analysis_result!(result)

    @source.update!(
      metadata: (@source.metadata || {}).merge("voice_analysis" => result)
    )

    log "[WritingSampleAnalyzer] Analysis complete: #{result.keys.join(', ')}"
    result
  end

  private

  def build_prompt
    <<~PROMPT
      Analyze this writing sample to extract the author's distinctive voice characteristics.
      Focus on what makes this writer UNIQUE — not generic writing observations.
      Look for patterns in sentence structure, vocabulary choices, emotional register,
      and rhetorical techniques that would help recreate this writer's voice.

      === WRITING SAMPLE ===
      #{@source.raw_content.truncate(15_000)}
      === END SAMPLE ===
    PROMPT
  end

  def validate_analysis_result!(result)
    missing = REQUIRED_KEYS - result.keys
    raise AnalysisError, "Missing analysis keys: #{missing.join(', ')}" if missing.any?
  end
end
