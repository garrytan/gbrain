class NameValidationService
  MAX_NAME_LENGTH = 200

  VALIDATE_NAME_TOOL = {
    name: "validate_name",
    description: "Classify whether a name is plausibly real for a real-names community",
    input_schema: {
      type: "object",
      properties: {
        valid: { type: "boolean", description: "true if the name is plausibly a real person's name" },
        reason: {
          type: "string",
          enum: %w[valid suspicious_name famous_name],
          description: "Why the name was flagged: 'valid' if plausibly real, 'suspicious_name' if obviously fake/placeholder, 'famous_name' if a well-known historical/political figure"
        },
        message: { type: "string", description: "A brief, friendly message explaining why the name was flagged (empty if valid)" }
      },
      required: %w[valid reason message]
    }
  }.freeze

  SYSTEM_PROMPT = <<~PROMPT.freeze
    You are a name classifier for Garry's List, a real-names community where members meet in person.

    Classify whether the given name is plausibly a real person's full name.

    Rules:
    - LEAN VALID for unusual names. People have weird names — that's OK.
    - Flag OBVIOUS FAKES: test, asdf, placeholder text, "First Last", "John Doe", "Name Surname", keyboard mashing, profanity, emoji-heavy names, all-number names.
    - Flag FAMOUS HISTORICAL/POLITICAL FIGURES: e.g. "Abraham Lincoln", "Martin Luther King Jr.", "George Washington", "Mahatma Gandhi". These warrant one confirmation — not because they're fake, but because the name is notable enough to verify.
    - Celebrity names that are ALSO COMMON NAMES should PASS: "Taylor Swift", "Elon Musk", "Donald Trump" — real people share these names.
    - Names with unusual capitalization (ALL CAPS, all lowercase, mIxEd CaSe) should PASS — just formatting, not suspicious.
    - Names with extra spaces should PASS — just formatting.
    - Single-word names and non-Latin script names are handled separately (you won't see them).

    Return valid=true with reason="valid" for plausibly real names.
    Return valid=false with reason="suspicious_name" for obvious fakes.
    Return valid=false with reason="famous_name" for famous historical/political figures.
  PROMPT

  # Check if name contains primarily non-Latin characters.
  # Used by User model callback (fast-path, no LLM) and the full validate() method.
  def self.non_latin_name?(name)
    latin_chars = name.scan(/[\p{Latin}\s\-'.]+/).join.length
    total_significant = name.gsub(/[\s\-'.]+/, "").length
    return false if total_significant == 0

    latin_chars.to_f / (total_significant + name.count(" \\-'.")) < 0.5
  end

  # Full validation: fast-path checks + LLM classification.
  # Returns { valid: bool, reason: string, message: string }
  def self.validate(name)
    cleaned = name.to_s.gsub(/[\n\r\t]+/, " ").strip.truncate(MAX_NAME_LENGTH, omission: "")

    # Fast-path: too short
    if cleaned.length < 2
      return {
        valid: false,
        reason: "too_short",
        message: "Please enter your full name (first and last)."
      }
    end

    # Fast-path: non-Latin script (check before single_name — CJK names may lack spaces)
    if non_latin_name?(cleaned)
      return {
        valid: false,
        reason: "non_latin_name",
        message: "Garry's List is a community where members meet in person. Could you share the romanized version of your name — how you'd introduce yourself in English? This helps other members greet you properly."
      }
    end

    # Fast-path: single word (no space or hyphen)
    if cleaned.split(/[\s\-]/).reject(&:blank?).size < 2
      return {
        valid: false,
        reason: "single_name",
        message: "Garry's List is a real-names community where members meet in person. Please use your full name (first and last). If you prefer pseudonymity, we recommend Reddit."
      }
    end

    # LLM classification
    llm_classify(cleaned)
  rescue Anthropic::Errors::APIError, Faraday::Error => e
    Rails.logger.error("[NameValidationService] API error: #{e.message}")
    { valid: true, reason: "valid", message: "" }
  rescue => e
    Rails.logger.error("[NameValidationService] Unexpected error: #{e.message}")
    Rails.error.report(e, context: { name: cleaned }, handled: true)
    { valid: true, reason: "valid", message: "" }
  end

  def self.llm_classify(name)
    log_eval_input(prompt_text: "Name to classify: #{name}", tools: [VALIDATE_NAME_TOOL])

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    response = llm.chat(
      messages: [{ role: :user, content: "Name to classify: #{name}" }],
      system: SYSTEM_PROMPT,
      tools: [VALIDATE_NAME_TOOL],
      tool_choice: { type: "tool", name: "validate_name" },
      max_tokens: 200,
      max_retries: 0
    )
    duration = Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time
    log_eval_output(response, duration: duration)

    tool_use = response[:tool_use]&.first
    return { valid: true, reason: "valid", message: "" } unless tool_use

    input = tool_use[:input]
    return { valid: true, reason: "valid", message: "" } unless input

    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys
    {
      valid: input[:valid],
      reason: input[:reason] || "valid",
      message: input[:message] || ""
    }
  end
  private_class_method :llm_classify

  # EvalLogger instrumentation
  def self.log_eval_input(prompt_text:, tools:)
    return unless defined?(EvalLogger)
    EvalLogger.llm_input(
      system: SYSTEM_PROMPT,
      messages: [{ role: :user, content: prompt_text }],
      tools: tools.map { |t| t[:name] }
    )
  end
  private_class_method :log_eval_input

  def self.log_eval_output(response, duration:)
    return unless defined?(EvalLogger)
    EvalLogger.llm_output(response, duration_ms: (duration * 1000).round)
  end
  private_class_method :log_eval_output
end
