# Shared LLM call/parse/retry logic for all email writer services.
# Extracted from DigestWriterService to avoid duplicating the pattern
# across DigestWriterService, WelcomeEmailGenerator, and ResponseGenerationService.
#
# Including class should also include GarryVoiceConcern for banned phrase detection.
# MAX_RETRIES defaults to 2 if not defined by the including class.
#
# Usage:
#   result = call_email_llm(prompt, tool_name: "write_digest_email",
#                           expected_fields: [:subject, :body])
#
module LlmEmailWriter
  extend ActiveSupport::Concern

  included do
    const_set(:MAX_RETRIES, 2) unless const_defined?(:MAX_RETRIES)
  end

  private

  # Call the LLM with a structured prompt and forced tool use.
  # Returns a hash with parsed fields + metadata, or { error: "..." }.
  #
  # prompt: { system:, user_message:, tool: }
  # tool_name: the tool_choice name to force
  # expected_fields: array of field names to extract from tool response
  # channel: which channel config to use for model selection (default: :digest)
  def call_email_llm(prompt, tool_name:, expected_fields:, channel: :digest, attempt: 1)
    adapter = AnthropicAdapter.for_channel(channel)

    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    full_prompt = prompt[:system] + "\n\n" + prompt[:user_message]

    log_eval_input(system: prompt[:system], messages: prompt[:user_message], tool_name: tool_name) if respond_to?(:log_eval_input, true)

    response = adapter.chat(
      system: prompt[:system],
      messages: [{ role: "user", content: prompt[:user_message] }],
      tools: [prompt[:tool]],
      tool_choice: { type: "tool", name: tool_name }
    )

    elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)

    parsed = parse_tool_response(response, fields: expected_fields)
    return { error: "Failed to parse LLM response" } unless parsed

    # Auto-fix em dashes in subject (deterministic, no retry needed)
    parsed["subject"] = parsed["subject"]&.gsub(/\s*\u2014\s*/, " - ")

    # Check for banned AI phrases in both body and subject, retry if found
    violations = detect_banned_phrases(parsed["body"]) + detect_banned_phrases(parsed["subject"])
    max_retries = self.class.const_get(:MAX_RETRIES)
    if violations.any? && attempt <= max_retries
      log "[#{self.class.name}].call_email_llm - banned phrases detected: #{violations.join(', ')} (attempt #{attempt}/#{max_retries + 1}, retrying)" if respond_to?(:log, true)
      return call_email_llm(prompt, tool_name: tool_name, expected_fields: expected_fields, channel: channel, attempt: attempt + 1)
    end

    result = {}
    expected_fields.each { |f| result[f.to_s] = parsed[f.to_s] }
    result.merge(
      "llm_prompt" => full_prompt,
      "llm_response" => response.to_json,
      "llm_model" => adapter.model,
      "input_tokens" => extract_tokens(response, "input"),
      "output_tokens" => extract_tokens(response, "output"),
      "llm_duration_ms" => elapsed_ms
    )
  rescue StandardError => e
    log "[#{self.class.name}].call_email_llm - LLM error: #{e.class} #{e.message}" if respond_to?(:log, true)
    { error: "#{e.class}: #{e.message}" }
  end

  # Parse a forced tool_use response, extracting named fields.
  # Handles both symbol and string keys in the response.
  def parse_tool_response(response, fields:)
    tool_uses = response[:tool_use] || response["tool_use"]
    return nil unless tool_uses&.any?

    tool_use = tool_uses.first
    input = tool_use[:input] || tool_use["input"]
    return nil unless input

    result = {}
    fields.each do |field|
      val = input[field.to_sym] || input[field.to_s]
      result[field.to_s] = val
    end

    # Require at least subject or body to be present
    required = fields.map(&:to_s) & %w[subject body]
    return nil if required.any? && required.all? { |f| result[f].blank? }

    result
  end

  # Robust token extraction from Anthropic response
  def extract_tokens(response, type)
    response.dig(:usage, :"#{type}_tokens") ||
      response.dig("usage", "#{type}_tokens") ||
      response.dig(:usage, "#{type}_tokens")
  end

  # Detect banned AI writing phrases in text.
  # Accepts optional banned_list: to override the default BANNED_PHRASES.
  # V1: callers use the default; per-voice banned phrases threaded in future.
  def detect_banned_phrases(text, banned_list: nil)
    return [] unless text.present?
    downcased = text.downcase
    banned = banned_list || default_banned_phrases
    banned.select { |phrase| downcased.include?(phrase) }
  end

  private

  def default_banned_phrases
    if defined?(GarryVoiceConcern::BANNED_PHRASES)
      GarryVoiceConcern::BANNED_PHRASES
    elsif self.class.const_defined?(:BANNED_PHRASES)
      self.class.const_get(:BANNED_PHRASES)
    else
      []
    end
  end
end
