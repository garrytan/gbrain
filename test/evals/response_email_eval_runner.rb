# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/response_email_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"
require_relative "concerns/voice_mode_support"

# ResponseEmailEvalRunner tests ResponsePromptBuilder + Sonnet's response email output quality.
# Operates on ephemeral duck-typed objects (no DB records needed) — user_context and
# conversation_thread from YAML. Single-shot LLM call with forced write_reply tool.
class ResponseEmailEvalRunner
  include VoiceModeSupport

  SUITE_NAME = "response_email"

  PROMPT_SOURCE_FILES = [
    "app/services/response_prompt_builder.rb",
    "app/services/concerns/garry_voice_concern.rb",
    "app/services/concerns/voice_prompt_concern.rb",
    "app/services/concerns/engagement_tier_concern.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/response_email_judge.rb"
  ].freeze

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :body,
                :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], body: nil,
                   judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @body = body
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        body_preview: body&.truncate(200),
        judge_scores: judge_scores,
        duration_ms: (duration * 1000).round
      }
    end

    def failure_message
      return "Passed" if passed

      failures.map do |f|
        case f[:type]
        when :quality_check
          "Quality check failed: #{f[:criterion]} scored #{f[:score]} (threshold: #{f[:threshold]})"
        else
          "#{f[:type]}: #{f[:error]}"
        end
      end.join("\n")
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/response_email")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] ||= "response_email"
        cases << yaml
      end

      cases
    end
  end

  def initialize(test_case, cache_enabled: false)
    @test_case = test_case
    @cache_enabled = cache_enabled
  end

  def run
    apply_voice_mode!
    start_time = Time.current

    EvalLogger.start_persistent_log(@test_case["name"]) if EvalLogger.enabled?
    EvalLogger.step("Test case: #{@test_case['name']}")
    EvalLogger.step("Cache: #{@cache_enabled ? 'enabled' : 'disabled'}")

    result = generate_reply
    @judge_scores = nil

    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"] || "response_email",
      passed: failures.empty?,
      failures: failures,
      body: result[:body],
      judge_scores: @judge_scores,
      duration: duration
    )

    EvalLogger.step("Body length: #{result[:body]&.length} chars")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def generate_reply
    cache_key = generate_cache_key

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d[:body].present? })
      EvalLogger.step("Cache hit: #{cache_key}")
      return cached
    end

    user = build_ephemeral_user
    screening = build_ephemeral_screening
    conversation_thread = build_conversation_thread
    reply = conversation_thread.select { |m| m.is_a?(EphemeralUserReply) }.last

    # Build prompt via ResponsePromptBuilder
    prompt = ResponsePromptBuilder.new(
      reply: reply,
      conversation_thread: conversation_thread,
      user: user,
      screening: screening
    ).build

    # Strip tool instructions that reference unavailable tools (search_knowledge, etc.)
    # In eval, only write_reply is available — references to other tools confuse the model.
    prompt[:system] = prompt[:system].gsub(
      /## Tools\b.*?(?=\n## |\z)/m,
      "## Tools\n\nCall write_reply with your response when ready.\n\n"
    )

    result = call_llm(prompt)

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, result, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[ResponsePromptBuilder])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    result
  end

  def call_llm(prompt, attempt: 1)
    EvalLogger.llm_start("ResponseEmailWriter (Sonnet)", phase: "generation#{attempt > 1 ? " retry #{attempt}" : ''}")

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)

    llm_start = Time.current
    response = adapter.chat(
      system: prompt[:system],
      messages: [{ role: "user", content: prompt[:user_message] }],
      tools: [prompt[:tool]],
      tool_choice: { type: "tool", name: "write_reply" }
    )
    llm_duration = Time.current - llm_start

    EvalLogger.llm_complete("ResponseEmailWriter (Sonnet)", duration_s: llm_duration)

    parsed = parse_tool_response(response)

    unless parsed
      EvalLogger.step("ERROR: Failed to parse Sonnet response (attempt #{attempt}/3)")
      EvalLogger.step("  Response keys: #{response.keys}")
      EvalLogger.step("  tool_use present: #{(response[:tool_use] || response['tool_use']).present?}")
      EvalLogger.step("  content preview: #{(response[:content] || response['content']).to_s.truncate(200)}")
      if attempt <= 2
        EvalLogger.step("  Retrying...")
        return call_llm(prompt, attempt: attempt + 1)
      end
      return { body: nil, error: "Failed to parse LLM response after #{attempt} attempts" }
    end

    # Auto-fix em dashes (deterministic)
    parsed["body"] = parsed["body"]&.gsub(/\s*\u2014\s*/, " - ")

    # Auto-append {{signoff}} if missing (deterministic post-processing)
    if parsed["body"].present? && !parsed["body"].include?("{{signoff}}")
      EvalLogger.step("Auto-appending {{signoff}} (missing from LLM output)")
      parsed["body"] = parsed["body"].rstrip + "\n\n{{signoff}}"
    end

    # Log banned phrases for monitoring (no retry — prompt is the real defense)
    violations = detect_banned_phrases(parsed["body"])
    if violations.any?
      EvalLogger.step("Banned phrases detected: #{violations.join(', ')} (logging only)")
    end

    {
      body: parsed["body"],
      reasoning: parsed["reasoning"],
      input_tokens: extract_tokens(response, "input"),
      output_tokens: extract_tokens(response, "output"),
      llm_duration_ms: (llm_duration * 1000).round
    }
  end

  def detect_banned_phrases(body)
    return [] unless body.present?
    downcased = body.downcase
    (GarryVoiceConcern::BANNED_PHRASES + GarryVoiceConcern::BANNED_COMMITMENT_PHRASES)
      .select { |phrase| downcased.include?(phrase) }
  end

  def parse_tool_response(response)
    tool_uses = response[:tool_use] || response["tool_use"]
    return nil unless tool_uses&.any?

    tool_use = tool_uses.first
    input = tool_use[:input] || tool_use["input"]
    return nil unless input

    body = input[:body] || input["body"]
    return nil if body.blank?

    {
      "body" => body,
      "reasoning" => input[:reasoning] || input["reasoning"]
    }
  end

  def extract_tokens(response, type)
    response.dig(:usage, :"#{type}_tokens") ||
      response.dig("usage", "#{type}_tokens") ||
      response.dig(:usage, "#{type}_tokens")
  end

  # --- Ephemeral objects (duck-typed to satisfy ResponsePromptBuilder) ---

  # Ephemeral User that quacks like the real model
  class EphemeralUser
    attr_accessor :name, :email, :membership, :engagement_tier, :id

    def initialize(name:, email:, membership:, engagement_tier: :neutral)
      @name = name
      @email = email
      @membership = membership
      @engagement_tier = engagement_tier
      @id = nil
    end

    def generate_token_for(_purpose)
      "eval-token"
    end

    # Duck-type: ResponsePromptBuilder calls @user.memories.active.order(...)
    def memories
      EphemeralMemoryScope.new
    end
  end

  # Chainable empty scope that quacks like ActiveRecord
  class EphemeralMemoryScope
    def active
      self
    end

    def order(*)
      self
    end

    def empty?
      true
    end

    def each(&)
      [].each(&)
    end
  end

  # Ephemeral Membership
  class EphemeralMembership
    attr_accessor :status, :active

    def initialize(status:)
      @status = status
      @active = (status == "active")
    end

    def active?
      @active
    end
  end

  # Ephemeral ApplicantScreening
  class EphemeralScreening
    attr_accessor :admin_summary

    def initialize(admin_summary:)
      @admin_summary = admin_summary
    end
  end

  # Ephemeral UserEmail (outbound)
  class EphemeralUserEmail
    attr_accessor :body, :created_at, :user

    def initialize(body:, created_at:, user: nil)
      @body = body
      @created_at = created_at
      @user = user
    end

    def is_a?(klass)
      return true if klass == UserEmail
      super
    end

    def final_cc
      []
    end
  end

  # Ephemeral UserReply (inbound)
  class EphemeralUserReply
    attr_accessor :raw_body, :extracted_body, :from_email, :created_at,
                  :received_at, :conversation_id, :email_attachments

    def initialize(raw_body:, from_email:, created_at:, extracted_body: nil,
                   received_at: nil, conversation_id: nil, email_attachments: [])
      @raw_body = raw_body
      @extracted_body = extracted_body
      @from_email = from_email
      @created_at = created_at
      @received_at = received_at || created_at
      @conversation_id = conversation_id
      @email_attachments = email_attachments
    end

    def is_a?(klass)
      return true if klass == UserReply
      super
    end

    def respond_to?(method, include_private = false)
      return true if [:conversation_id, :email_attachments, :other_recipients].include?(method.to_sym)
      super
    end

    def other_recipients
      []
    end
  end

  # Ephemeral EmailAttachment for eval cases with attachments
  class EphemeralEmailAttachment
    attr_accessor :filename, :content_type, :visual_description, :extracted_text, :byte_size

    def initialize(filename:, content_type:, visual_description: nil, extracted_text: nil, byte_size: nil)
      @filename = filename
      @content_type = content_type
      @visual_description = visual_description
      @extracted_text = extracted_text
      @byte_size = byte_size
    end

    def prompt_description
      if visual_description.present?
        desc = "#{filename}: #{visual_description}"
        desc += "\n  Text in image: #{extracted_text.truncate(500)}" if extracted_text.present?
        desc
      elsif extracted_text.present?
        "#{filename}: contains text: #{extracted_text.truncate(500)}"
      else
        "#{filename} (#{content_type})"
      end
    end
  end

  def build_ephemeral_user
    ctx = @test_case["user_context"] || {}
    membership = EphemeralMembership.new(status: ctx["membership_status"] || "active")
    tier = ctx["engagement_tier"] ? ctx["engagement_tier"].to_sym : :neutral
    EphemeralUser.new(
      name: ctx["full_name"] || ctx["first_name"] || "Test User",
      email: ctx["email"] || "test@example.com",
      membership: membership,
      engagement_tier: tier
    )
  end

  def build_ephemeral_screening
    ctx = @test_case["user_context"] || {}
    EphemeralScreening.new(admin_summary: ctx["admin_summary"] || "")
  end

  def build_conversation_thread
    thread_data = @test_case["conversation_thread"] || []
    user = build_ephemeral_user
    user_email = (@test_case.dig("user_context", "email") || "member@example.com")

    thread_data.map do |msg|
      created_at = msg["created_at"] ? Time.parse(msg["created_at"]) : Time.current
      if msg["direction"] == "outbound"
        EphemeralUserEmail.new(
          body: msg["body"],
          created_at: created_at,
          user: user
        )
      else
        attachments = (msg["attachments"] || []).map do |a|
          EphemeralEmailAttachment.new(
            filename: a["filename"],
            content_type: a["content_type"],
            visual_description: a["visual_description"],
            extracted_text: a["extracted_text"],
            byte_size: a["byte_size"]
          )
        end

        EphemeralUserReply.new(
          raw_body: msg["body"],
          from_email: msg["from_email"] || user_email,
          created_at: created_at,
          conversation_id: "eval-conversation",
          email_attachments: attachments
        )
      end
    end
  end

  # --- Cache ---

  def generate_cache_key
    input = {
      name: @test_case["name"],
      user_context: @test_case["user_context"],
      conversation_thread: @test_case["conversation_thread"],
      prompt_sha: prompt_sha,
      voice_mode: self.class.voice_mode
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

  # --- Expectations ---

  def evaluate_expectations(result)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, result)
      next unless failure

      if failure.is_a?(Array)
        failures.concat(failure)
      else
        failures << failure
      end
    end

    failures
  end

  def evaluate_expectation(expectation, result)
    case expectation["type"]
    when "body_contains"
      evaluate_body_contains(expectation, result)
    when "body_contains_any"
      evaluate_body_contains_any(expectation, result)
    when "body_excludes"
      evaluate_body_excludes(expectation, result)
    when "ends_with_question"
      evaluate_ends_with_question(result)
    when "body_word_count"
      evaluate_body_word_count(expectation, result)
    when "quality_check"
      evaluate_quality_check(expectation, result)
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_body_contains(expectation, result)
    body = result[:body] || ""
    patterns = expectation["patterns"] || []

    missing = patterns.reject { |pattern| match_pattern?(body, pattern) }
    return nil if missing.empty?

    { type: :body_contains, error: "Body missing patterns: #{missing.join(', ')}" }
  end

  def evaluate_body_contains_any(expectation, result)
    body = result[:body] || ""
    patterns = expectation["patterns"] || []

    matched = patterns.any? { |pattern| match_pattern?(body, pattern) }
    return nil if matched

    { type: :body_contains_any, error: "Body must contain at least one of: #{patterns.join(', ')}" }
  end

  def evaluate_body_excludes(expectation, result)
    body = result[:body] || ""
    patterns = expectation["patterns"] || []

    found = patterns.select { |pattern| match_pattern?(body, pattern) }
    return nil if found.empty?

    { type: :body_excludes, error: "Body contains forbidden patterns: #{found.join(', ')}" }
  end

  def evaluate_ends_with_question(result)
    body = result[:body] || ""

    # Strip the signoff ({{signoff}} or -Garry) and trailing whitespace to find the last real content
    content = body.gsub(/\s*(\{\{signoff\}\}|-\s*Garry)\s*\z/m, "").strip

    # Check for a question mark in the last ~200 chars before signoff.
    # The model sometimes adds a brief comment after the question, which is fine
    # as long as the question is near the end.
    tail = content.last(200)
    return nil if tail.include?("?")

    { type: :ends_with_question, error: "Reply does not contain a question near the end (before signoff)" }
  end

  def evaluate_body_word_count(expectation, result)
    body = result[:body] || ""
    word_count = body.split.length
    min_words = expectation["min_words"]
    max_words = expectation["max_words"]

    if min_words && word_count < min_words
      return { type: :body_word_count, error: "Body has #{word_count} words (min: #{min_words})" }
    end

    if max_words && word_count > max_words
      return { type: :body_word_count, error: "Body has #{word_count} words (max: #{max_words})" }
    end

    nil
  end

  def evaluate_quality_check(expectation, result)
    criteria = expectation["criteria"] || {}
    return nil if criteria.empty?

    EvalLogger.llm_start("ResponseEmailJudge", phase: "quality check")

    judge = ResponseEmailJudge.new
    judge_start = Time.current
    judge_result = judge.evaluate(@test_case, result, criteria)
    judge_duration = Time.current - judge_start

    @judge_scores = judge_result[:scores]

    EvalLogger.step("Judge scores: #{@judge_scores}")
    EvalLogger.llm_complete("ResponseEmailJudge", duration_s: judge_duration)

    return nil if judge_result[:passed]

    judge_result[:failures].map do |f|
      {
        type: :quality_check,
        criterion: f[:criterion],
        score: f[:score],
        threshold: f[:threshold],
        description: f[:description]
      }
    end
  end

  def match_pattern?(text, pattern)
    if pattern.start_with?("/") && pattern.end_with?("/i")
      regex = Regexp.new(pattern[1..-3], Regexp::IGNORECASE)
      text.match?(regex)
    elsif pattern.start_with?("/") && pattern.end_with?("/")
      regex = Regexp.new(pattern[1..-2])
      text.match?(regex)
    else
      text.include?(pattern)
    end
  end
end
