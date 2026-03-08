# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/welcome_email_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"
require_relative "concerns/voice_mode_support"

# WelcomeEmailEvalRunner tests the WelcomeEmailGenerator's output quality.
# Creates ephemeral User/Membership/ApplicantScreening objects and verifies email quality.
class WelcomeEmailEvalRunner
  include VoiceModeSupport

  SUITE_NAME = "welcome_email"

  PROMPT_SOURCE_FILES = [
    "app/services/welcome_prompt_builder.rb",
    "app/services/concerns/garry_voice_concern.rb",
    "app/services/concerns/voice_prompt_concern.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/welcome_email_judge.rb"
  ].freeze
  class EvalResult
    attr_reader :name, :category, :passed, :failures, :subject, :body, :word_count,
                :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], subject: nil, body: nil,
                   word_count: nil, judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @subject = subject
      @body = body
      @word_count = word_count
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
        body: body,
        word_count: word_count,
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
      base_path ||= Rails.root.join("test/evals/cases/welcome_email")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "welcome_email"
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
      category: "welcome_email",
      passed: failures.empty?,
      failures: failures,
      subject: result[:subject],
      body: result[:body],
      word_count: result[:word_count],
      judge_scores: @judge_scores,
      duration: duration
    )

    EvalLogger.step("Subject: #{result[:subject]}")
    EvalLogger.step("Word count: #{result[:word_count]}")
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

    applicant = @test_case["applicant"] || {}
    essays = applicant["essays"] || {}
    has_membership = @test_case.fetch("has_membership", true)
    membership_status = applicant["membership_status"] || "applied"

    # Build ephemeral objects
    user = User.new(
      id: 0,
      name: applicant["name"] || "Test User",
      email_address: applicant["email"] || "test@example.com"
    )
    user.define_singleton_method(:first_name) { name.to_s.split.first }

    membership = nil
    screening = nil

    if has_membership
      membership = Membership.new(
        user: user,
        status: membership_status,
        why_join: essays["why_join"],
        civic_issues: essays["civic_issues"],
        grew_up: essays["grew_up"],
        civic_anger_story: essays["civic_anger_story"],
        most_broken: essays["most_broken"],
        influential_leader: essays["influential_leader"]
      )
      membership.define_singleton_method(:location) { "#{applicant['city']}, #{applicant['state']}" }

      # Support applied_at for delay testing
      if applicant["applied_days_ago"]
        applied_at = applicant["applied_days_ago"].days.ago
        membership.define_singleton_method(:applied_at) { applied_at }
      end

      screening = ApplicantScreening.new(
        user: user,
        affinity_score: applicant["affinity_score"] || 50,
        affinity_reasoning: applicant["affinity_reasoning"] || "Strong alignment",
        admin_summary: applicant["admin_summary"]
      )
    end

    # Wire up associations
    user.define_singleton_method(:membership) { membership }
    user.define_singleton_method(:applicant_screening) { screening }
    user.define_singleton_method(:welcome_emails) { UserEmail.none }

    # Articles from YAML (structured hashes, deterministic)
    articles = (@test_case["articles"] || []).map { |a| a.transform_keys(&:to_sym) }

    # Build prompt directly
    prompt = WelcomePromptBuilder.new(
      user: user,
      screening: screening,
      articles: articles
    ).build

    EvalLogger.llm_start("WelcomeEmailGenerator", phase: "generation")

    # Use LlmEmailWriter concern directly for the LLM call
    adapter = AnthropicAdapter.for_channel(:welcome)
    llm = LlmClient.new(adapter: adapter)

    messages = [{ role: "user", content: prompt[:user_message] }]
    tools = [prompt[:tool]]

    gen_start = Time.current
    response = llm.chat(
      messages: messages,
      system: prompt[:system],
      tools: tools,
      tool_choice: { type: "tool", name: "write_welcome_email" }
    )
    gen_duration = Time.current - gen_start

    EvalLogger.llm_complete("WelcomeEmailGenerator", duration_s: gen_duration)

    # Extract tool response
    tool_use = response[:tool_use]
    if tool_use.is_a?(Array)
      tool_use = tool_use.find { |t| t[:name] == "write_welcome_email" }
    end

    subject = tool_use&.dig(:input, "subject") || tool_use&.dig(:input, :subject) || ""
    body = tool_use&.dig(:input, "body") || tool_use&.dig(:input, :body) || ""

    result = {
      subject: subject,
      body: body,
      word_count: body.split.size
    }

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, result, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[WelcomePromptBuilder])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    result
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      applicant: @test_case["applicant"],
      articles: @test_case["articles"],
      has_membership: @test_case.fetch("has_membership", true),
      prompt_sha: prompt_sha,
      voice_mode: self.class.voice_mode
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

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
    when "word_count_range"
      evaluate_word_count(expectation, result[:word_count])
    when "subject_contains"
      evaluate_subject_contains(expectation, result[:subject])
    when "body_contains"
      evaluate_body_contains(expectation, result[:body])
    when "body_not_contains"
      evaluate_body_not_contains(expectation, result[:body])
    when "has_signoff"
      evaluate_has_signoff(result[:body])
    when "quality_check"
      evaluate_quality_check(expectation, result)
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_word_count(expectation, word_count)
    min = expectation["min"] || 100
    max = expectation["max"] || 500
    return nil if word_count >= min && word_count <= max

    { type: "word_count_range", error: "Word count #{word_count} outside range [#{min}, #{max}]",
      expected: { min: min, max: max }, actual: word_count }
  end

  def evaluate_subject_contains(expectation, subject)
    pattern = expectation["pattern"]
    return nil if subject.to_s.downcase.include?(pattern.downcase)

    { type: "subject_contains", error: "Subject '#{subject}' doesn't contain '#{pattern}'",
      expected: pattern, actual: subject }
  end

  def evaluate_body_contains(expectation, body)
    patterns = expectation["patterns"] || [expectation["pattern"]].compact
    missing = patterns.reject { |p| body.to_s.downcase.include?(p.downcase) }
    return nil if missing.empty?

    { type: "body_contains", error: "Body missing expected patterns",
      missing: missing, body_preview: body.to_s[0..200] }
  end

  def evaluate_body_not_contains(expectation, body)
    patterns = expectation["patterns"] || [expectation["pattern"]].compact
    found = patterns.select { |p| body.to_s.downcase.include?(p.downcase) }
    return nil if found.empty?

    { type: "body_not_contains", error: "Body contains banned patterns",
      found: found }
  end

  def evaluate_has_signoff(body)
    failures = []
    text = body.to_s

    unless text.include?("-Garry") || text.include?("- Garry")
      failures << "Missing '-Garry' sign-off"
    end

    unless text.include?("Founder, garryslist.org") || text.include?("Founder, Garry's List")
      failures << "Missing 'Founder, garryslist.org' line after sign-off"
    end

    unless text.include?("garryslist.org/account") || text.include?("change how often")
      failures << "Missing email preferences link (garryslist.org/account)"
    end

    return nil if failures.empty?

    { type: "has_signoff", error: failures.join("; ") }
  end

  def evaluate_quality_check(expectation, result)
    criteria = expectation["criteria"] || {}

    EvalLogger.llm_start("WelcomeEmailJudge", phase: "quality check")

    judge = WelcomeEmailJudge.new
    judge_start = Time.current
    judge_result = judge.evaluate(@test_case, result, criteria)
    judge_duration = Time.current - judge_start

    @judge_scores = judge_result[:scores]

    EvalLogger.step("Judge scores: #{@judge_scores}")
    EvalLogger.llm_complete("WelcomeEmailJudge", duration_s: judge_duration)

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
end
