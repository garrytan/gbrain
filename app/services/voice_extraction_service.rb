# frozen_string_literal: true

# Synthesizes a WritingVoice from multiple analyzed writing samples using Opus.
# Takes all analyzed sources from the voice's extraction bundle, combines their
# individual analyses, and produces a complete voice profile.
#
# Usage:
#   VoiceExtractionService.new(voice).extract!
class VoiceExtractionService
  include VerboseLogging

  class ExtractionError < StandardError; end

  SYNTHESIZE_VOICE_TOOL = {
    name: "synthesize_voice",
    description: "Synthesize a complete voice profile from multiple writing sample analyses.",
    input_schema: {
      type: "object",
      properties: {
        author_name: { type: "string", description: "The author's first name" },
        core_energy: { type: "string", description: "1-2 sentence description of the writer's core energy and approach" },
        tonal_signature: { type: "string", description: "How the writer's tone feels — direct, measured, irreverent, etc." },
        rhythm: { type: "string", description: "Sentence rhythm patterns — short punches, long runs, mixed" },
        hates: {
          type: "array", items: { type: "string" },
          description: "Things this writer clearly dislikes or avoids in writing (with examples)"
        },
        does: {
          type: "array", items: { type: "string" },
          description: "Distinctive things this writer actively does (with examples)"
        },
        signature_phrases: {
          type: "array", items: { type: "string" },
          description: "Phrases or constructions that feel distinctive to this writer"
        },
        anti_patterns: {
          type: "array", items: { type: "string" },
          description: "Things this writer would never say or do"
        },
        voice_guide: {
          type: "string",
          description: "Detailed guide for writing in this voice (2-3 paragraphs with examples)"
        },
        vocabulary_rules: {
          type: "string",
          description: "Specific vocabulary preferences, avoidances, and rules"
        },
        edge_case_guidance: {
          type: "string",
          description: "How to handle edge cases — weak sources, no obvious hook, etc."
        },
        banned_phrases: {
          type: "array", items: { type: "string" },
          description: "Phrases that should never appear in this writer's content"
        },
        banned_vocabulary: {
          type: "array", items: { type: "string" },
          description: "Individual words that should never appear"
        },
        email_voice: {
          type: "string",
          description: "How this writer sounds in emails — more casual, specific email patterns"
        },
        chat_voice: {
          type: "string",
          description: "How this writer sounds in chat — even more casual, quick responses"
        },
        x_thread_voice: {
          type: "string",
          description: "How this writer sounds in X/Twitter threads — punchy, opinionated, founder energy"
        }
      },
      required: %w[author_name core_energy tonal_signature rhythm hates does
                   signature_phrases anti_patterns]
    }
  }.freeze

  REQUIRED_KEYS = %w[author_name core_energy tonal_signature rhythm hates does
                     signature_phrases anti_patterns].freeze

  def initialize(voice, verbose: false)
    @voice = voice
    @verbose = verbose
    self.verbose_logging = verbose
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
  end

  def extract!
    analyses = gather_analyses
    raise ExtractionError, "No analyzed writing samples found" if analyses.empty?

    log "[VoiceExtraction] Synthesizing from #{analyses.length} analyzed samples"

    prompt = build_prompt(analyses)
    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      tools: [SYNTHESIZE_VOICE_TOOL],
      tool_choice: { type: "tool", name: "synthesize_voice" },
      max_tokens: 8000
    )

    tool_use = response[:tool_use]&.first
    raise ExtractionError, "No synthesis response from LLM" unless tool_use

    result = tool_use[:input]
    result = result.is_a?(Hash) ? result.stringify_keys : result.to_h.stringify_keys
    validate_extraction_result!(result)

    apply_to_voice!(result)
    log "[VoiceExtraction] Voice profile populated for #{result['author_name']}"

    result
  end

  private

  def gather_analyses
    bundle = @voice.extraction_bundle
    return [] unless bundle

    bundle.content_bundle_items
      .where(included: true)
      .includes(:content_source)
      .map(&:content_source)
      .compact
      .filter_map { |s| s.metadata&.dig("voice_analysis") }
  end

  def build_prompt(analyses)
    reference = Object.new.extend(GarryVoiceConcern)

    prompt = <<~PROMPT
      You are synthesizing a complete voice profile from #{analyses.length} writing sample analyses.
      Your goal is to create a voice DNA that captures what makes this writer DISTINCTIVE.

      Here is a reference example of a well-constructed voice profile (for a different writer):

      #{reference.default_voice_dna}

      Now here are the analyses from the writing samples:

      #{analyses.each_with_index.map { |a, i| "### Sample #{i + 1}\n#{a.to_json}" }.join("\n\n")}

      Synthesize these into a single, cohesive voice profile. Focus on patterns that appear
      across multiple samples. Be specific — quote actual phrases, describe actual sentence
      structures. The voice profile should be detailed enough that someone could write
      convincingly in this voice.
    PROMPT

    if @voice.synthesis_instructions.present?
      prompt += "\n\nSpecial instructions from the admin:\n#{@voice.synthesis_instructions}"
    end

    prompt
  end

  # LLMs sometimes return array fields as JSON-encoded strings — parse them.
  # Also handles Array.wrap wrapping a JSON string into a single-element array.
  def coerce_array(value)
    return [] if value.blank?
    # Unwrap single-element arrays containing a JSON string
    if value.is_a?(Array) && value.length == 1 && value.first.is_a?(String) && value.first.strip.start_with?("[")
      value = value.first
    end
    return value if value.is_a?(Array)
    return Array.wrap(value) unless value.is_a?(String) && value.strip.start_with?("[")

    # Try strict JSON parse first
    parsed = JSON.parse(value) rescue nil
    return parsed if parsed.is_a?(Array)

    # Fallback: lenient split for malformed JSON arrays (unescaped quotes)
    inner = value.strip.sub(/\A\[/, "").sub(/\]\z/, "")
    inner.split('", "').map { |s| s.gsub(/\A"|"\z/, "").strip }.reject(&:blank?)
  end

  def validate_extraction_result!(result)
    missing = REQUIRED_KEYS - result.keys
    raise ExtractionError, "Missing extraction keys: #{missing.join(', ')}" if missing.any?
  end

  def apply_to_voice!(result)
    @voice.update!(
      voice_dna: {
        "author_name" => result["author_name"],
        "core_energy" => result["core_energy"],
        "tonal_signature" => result["tonal_signature"],
        "rhythm" => result["rhythm"],
        "hates" => coerce_array(result["hates"]),
        "does" => coerce_array(result["does"]),
        "signature_phrases" => coerce_array(result["signature_phrases"]),
        "anti_patterns" => coerce_array(result["anti_patterns"]),
        "writing_guide" => result["voice_guide"]
      }.compact,
      channel_voices: {
        "email" => result["email_voice"],
        "chat" => result["chat_voice"],
        "x_thread" => result["x_thread_voice"]
      }.compact,
      vocabulary_rules: result["vocabulary_rules"] || "",
      edge_case_guidance: result["edge_case_guidance"] || "",
      banned_phrases: coerce_array(result["banned_phrases"]),
      banned_vocabulary: coerce_array(result["banned_vocabulary"]),
      status: "draft"
    )
  end
end
