# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/digest_email_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"
require_relative "concerns/voice_mode_support"

# DigestEmailEvalRunner tests DigestPromptBuilder + Haiku's digest email output quality
# Operates on plain data hashes (no DB records needed) — user_context and posts from YAML
class DigestEmailEvalRunner
  include VoiceModeSupport

  SUITE_NAME = "digest_email"

  PROMPT_SOURCE_FILES = [
    "app/services/digest_prompt_builder.rb",
    "app/services/concerns/garry_voice_concern.rb",
    "app/services/concerns/voice_prompt_concern.rb",
    "app/services/concerns/engagement_tier_concern.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/digest_email_judge.rb"
  ].freeze
  class EvalResult
    attr_reader :name, :category, :passed, :failures, :subject, :body,
                :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], subject: nil, body: nil,
                   judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @subject = subject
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
        subject: subject,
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
      base_path ||= Rails.root.join("test/evals/cases/digest_email")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] ||= "digest_email"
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

    result = generate_email
    @judge_scores = nil

    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"] || "digest_email",
      passed: failures.empty?,
      failures: failures,
      subject: result[:subject],
      body: result[:body],
      judge_scores: @judge_scores,
      duration: duration
    )

    EvalLogger.step("Subject: #{result[:subject]}")
    EvalLogger.step("Body length: #{result[:body]&.length} chars")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def generate_email
    cache_key = generate_cache_key

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d[:subject].present? && d[:body].present? })
      EvalLogger.step("Cache hit: #{cache_key}")
      return cached
    end

    user_context = symbolize_user_context(@test_case["user_context"] || {})
    posts = (@test_case["posts"] || []).map { |p| p.symbolize_keys }
    special_instructions = @test_case["special_instructions"]
    preferences_url = @test_case["preferences_url"] || "https://garryslist.org/account"
    apply_url = @test_case["apply_url"]

    # Build prompt via DigestPromptBuilder
    prompt = DigestPromptBuilder.new(
      user_context: user_context,
      posts: posts,
      special_instructions: special_instructions,
      preferences_url: preferences_url,
      apply_url: apply_url
    ).build

    result = call_llm(prompt)

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, result, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[DigestPromptBuilder])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    result
  end

  def call_llm(prompt, attempt: 1)
    EvalLogger.llm_start("DigestEmailWriter (Haiku)", phase: "generation#{attempt > 1 ? " retry #{attempt}" : ''}")

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    llm_start = Time.current
    response = adapter.chat(
      system: prompt[:system],
      messages: [{ role: "user", content: prompt[:user_message] }],
      tools: [prompt[:tool]],
      tool_choice: { type: "tool", name: "write_digest_email" }
    )
    llm_duration = Time.current - llm_start

    EvalLogger.llm_complete("DigestEmailWriter (Haiku)", duration_s: llm_duration)

    parsed = parse_tool_response(response)

    unless parsed
      EvalLogger.step("ERROR: Failed to parse Haiku response")
      return { subject: nil, body: nil, error: "Failed to parse LLM response" }
    end

    # Auto-fix em dashes (deterministic) — mirrors DigestWriterService
    parsed["body"] = parsed["body"]&.gsub(/\s*\u2014\s*/, " - ")
    parsed["subject"] = parsed["subject"]&.gsub(/\s*\u2014\s*/, " - ")

    # Retry if banned AI phrases detected (mirrors DigestWriterService)
    violations = detect_banned_phrases(parsed["body"]) + detect_banned_phrases(parsed["subject"])
    if violations.any? && attempt <= DigestWriterService::MAX_RETRIES
      EvalLogger.step("Banned phrases detected: #{violations.join(', ')} (attempt #{attempt}/#{DigestWriterService::MAX_RETRIES + 1}, retrying)")
      return call_llm(prompt, attempt: attempt + 1)
    end

    result = {
      subject: parsed["subject"],
      body: parsed["body"],
      input_tokens: extract_tokens(response, "input"),
      output_tokens: extract_tokens(response, "output"),
      llm_duration_ms: (llm_duration * 1000).round
    }
    result[:article_selections] = parsed["article_selections"] if parsed["article_selections"]
    result
  end

  def detect_banned_phrases(body)
    return [] unless body.present?
    downcased = body.downcase
    GarryVoiceConcern::BANNED_PHRASES.select { |phrase| downcased.include?(phrase) }
  end

  def parse_tool_response(response)
    tool_uses = response[:tool_use] || response["tool_use"]
    return nil unless tool_uses&.any?

    tool_use = tool_uses.first
    input = tool_use[:input] || tool_use["input"]
    return nil unless input

    subject = input[:subject] || input["subject"]
    body = input[:body] || input["body"]
    return nil if subject.blank? || body.blank?

    result = { "subject" => subject, "body" => body }

    # Extract article_selections if present
    article_selections = input[:article_selections] || input["article_selections"]
    result["article_selections"] = article_selections if article_selections

    result
  end

  def extract_tokens(response, type)
    response.dig(:usage, :"#{type}_tokens") ||
      response.dig("usage", "#{type}_tokens") ||
      response.dig(:usage, "#{type}_tokens")
  end

  def symbolize_user_context(ctx)
    result = ctx.symbolize_keys

    # Symbolize nested arrays of hashes
    [:issue_positions, :admired_politicians, :disliked_politicians,
     :supported_channels, :opposed_channels, :recent_reads, :recent_replies,
     :personalization_history].each do |key|
      if result[key].is_a?(Array)
        result[key] = result[key].map { |item| item.is_a?(Hash) ? item.symbolize_keys : item }
      end
    end

    # Symbolize essays hash
    result[:essays] = result[:essays].symbolize_keys if result[:essays].is_a?(Hash)

    result
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      user_context: @test_case["user_context"],
      posts: @test_case["posts"],
      special_instructions: @test_case["special_instructions"],
      prompt_sha: prompt_sha,
      voice_mode: self.class.voice_mode
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

  # Evaluate all expectations from the YAML test case
  def evaluate_expectations(result)
    failures = []

    # Auto-check banned phrases on every email (single source of truth, not YAML-dependent)
    banned_failure = evaluate_banned_phrases(result)
    failures << banned_failure if banned_failure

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
    when "subject_not_empty"
      evaluate_subject_not_empty(result)
    when "has_links"
      evaluate_has_links(expectation, result)
    when "has_media_embeds"
      evaluate_has_media_embeds(expectation, result)
    when "body_word_count"
      evaluate_body_word_count(expectation, result)
    when "quality_check"
      evaluate_quality_check(expectation, result)
    when "lead_story_url"
      evaluate_lead_story_url(expectation, result)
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

  def evaluate_subject_not_empty(result)
    return nil if result[:subject].present?

    { type: :subject_not_empty, error: "Subject is blank" }
  end

  def evaluate_has_links(expectation, result)
    body = result[:body] || ""
    links = body.scan(/\[[^\]]+\]\([^)]+\)/)
    min_count = expectation["min_count"] || 1

    return nil if links.length >= min_count

    { type: :has_links, error: "Body has #{links.length} links (min: #{min_count})" }
  end

  def evaluate_has_media_embeds(expectation, result)
    body = result[:body] || ""
    pattern = expectation["pattern"] || '\\{\\{media:\\d+\\}\\}'
    embeds = body.scan(Regexp.new(pattern))

    min_count = expectation["min_count"] || 0
    max_count = expectation["max_count"]

    if embeds.length < min_count
      return { type: :has_media_embeds, error: "Body has #{embeds.length} media embeds (min: #{min_count})" }
    end

    if max_count && embeds.length > max_count
      return { type: :has_media_embeds, error: "Body has #{embeds.length} media embeds (max: #{max_count})" }
    end

    nil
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

    EvalLogger.llm_start("DigestEmailJudge", phase: "quality check")

    judge = DigestEmailJudge.new
    judge_start = Time.current
    judge_result = judge.evaluate(@test_case, result, criteria)
    judge_duration = Time.current - judge_start

    @judge_scores = judge_result[:scores]

    EvalLogger.step("Judge scores: #{@judge_scores}")
    EvalLogger.llm_complete("DigestEmailJudge", duration_s: judge_duration)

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

  def evaluate_lead_story_url(expectation, result)
    body = result[:body] || ""
    urls = expectation["urls"] || []

    # Find content before "everything else" sections (grouped by topic)
    lead_section = body.split(/^__On /i).first || body

    matched = urls.any? { |url| lead_section.include?(url) }
    return nil if matched

    { type: :lead_story_url, error: "Expected lead story URL (#{urls.join(' or ')}) not found in top section" }
  end

  # Auto-check for banned AI phrases in body and subject.
  # Single source of truth — runs on every email regardless of YAML expectations.
  def evaluate_banned_phrases(result)
    body = result[:body] || ""
    subject = result[:subject] || ""
    combined = "#{body}\n#{subject}".downcase
    violations = GarryVoiceConcern::BANNED_PHRASES.select { |p| combined.include?(p) }
    return nil if violations.empty?

    { type: :banned_phrases, error: "Banned AI phrases found: #{violations.join(', ')}" }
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
