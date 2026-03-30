# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/applicant_affinity_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# ApplicantAffinityEvalRunner tests the ApplicantAffinityScorer's scoring behavior
# Creates ephemeral User/Membership/ApplicantScreening objects and verifies scores
class ApplicantAffinityEvalRunner
  SUITE_NAME = "applicant_affinity"

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :score, :reasoning, :flags,
                :expected_range, :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], score: nil, reasoning: nil,
                   flags: nil, expected_range: nil, judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @score = score
      @reasoning = reasoning
      @flags = flags
      @expected_range = expected_range
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        score: score,
        reasoning: reasoning,
        flags: flags,
        expected_range: expected_range,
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
      base_path ||= Rails.root.join("test/evals/cases/applicant_affinity")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        # Skip files in _legacy directory
        next if file.include?("/_legacy/")
        # Skip disabled test files (prefixed with underscore)
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "applicant_affinity"
        cases << yaml
      end

      cases
    end
  end

  # IMPORTANT: Update this list when changing scorer prompt sources.
  PROMPT_SOURCE_FILES = [
    "app/services/applicant_affinity_scorer.rb",
    "app/services/chat_tools/score_applicant_tool.rb",
    "app/models/concerns/tool_calling_loop.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/applicant_affinity_judge.rb"
  ].freeze

  def initialize(test_case, cache_enabled: false)
    @test_case = test_case
    @cache_enabled = cache_enabled
  end

  def run
    start_time = Time.current

    # Initialize persistent file logging
    EvalLogger.start_persistent_log(@test_case["name"]) if EvalLogger.enabled?
    EvalLogger.step("Test case: #{@test_case['name']}")
    EvalLogger.step("Cache: #{@cache_enabled ? 'enabled' : 'disabled'}")

    result = get_score
    @judge_scores = nil

    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: "applicant_affinity",
      passed: failures.empty?,
      failures: failures,
      score: result[:affinity_score],
      reasoning: result[:reasoning],
      flags: result[:flags],
      expected_range: expected_score_range,
      judge_scores: @judge_scores,
      duration: duration
    )

    # Close persistent log with result summary
    EvalLogger.step("Score: #{result[:affinity_score]}")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def get_score
    cache_key = generate_cache_key

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d[:affinity_score].is_a?(Numeric) })
      EvalLogger.step("Cache hit: #{cache_key}")
      return cached
    end

    # Build ephemeral objects for the scorer
    user = User.new(
      id: 0,
      name: @test_case.dig("applicant", "name") || "Test Applicant",
      elected_official: @test_case.dig("applicant", "elected_official") || false,
      elected_official_office: @test_case.dig("applicant", "elected_official_office"),
      elected_official_jurisdiction: @test_case.dig("applicant", "elected_official_jurisdiction")
    )
    membership = Membership.new(
      user: user,
      grew_up: @test_case.dig("applicant", "essays", "grew_up"),
      civic_anger_story: @test_case.dig("applicant", "essays", "civic_anger_story"),
      most_broken: @test_case.dig("applicant", "essays", "most_broken"),
      influential_leader: @test_case.dig("applicant", "essays", "influential_leader")
    )

    # Build profile snapshot from test case
    profile_snapshot = {}

    if @test_case.dig("applicant", "x_profile")
      x_data = { "profile" => @test_case.dig("applicant", "x_profile") }
      if @test_case.dig("applicant", "tweets")
        x_data["tweets"] = @test_case.dig("applicant", "tweets").map { |t| { "text" => t } }
      end
      profile_snapshot["x"] = x_data
    end

    if @test_case.dig("applicant", "linkedin")
      profile_snapshot["linkedin"] = @test_case.dig("applicant", "linkedin")
    end

    screening = ApplicantScreening.new(
      user: user,
      profile_snapshot: profile_snapshot
    )

    # Stub user.membership to return our ephemeral membership
    user.define_singleton_method(:membership) { membership }

    EvalLogger.llm_start("ApplicantAffinityScorer", phase: "scoring")

    scorer = ApplicantAffinityScorer.new(screening)
    # Stub preprocessing — ephemeral objects can't support memory extraction or DB queries.
    # The agentic loop still runs live (LLM can call search_web during scoring).
    scorer.define_singleton_method(:preprocess_web_context) { nil }
    score_start = Time.current
    result = scorer.score
    score_duration = Time.current - score_start

    EvalLogger.llm_complete("ApplicantAffinityScorer", duration_s: score_duration)

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, result, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[ApplicantAffinityScorer])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    result
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      applicant: @test_case["applicant"],
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

  def expected_score_range
    expectations = @test_case["expectations"] || []

    score_exp = expectations.find { |e| e["type"] == "score_range" }
    if score_exp
      return { min: score_exp["min"], max: score_exp["max"] }
    end

    pos_exp = expectations.find { |e| e["type"] == "score_positive" }
    if pos_exp
      threshold = pos_exp["threshold"] || 30
      return { min: threshold, max: 100, type: "positive" }
    end

    neg_exp = expectations.find { |e| e["type"] == "score_negative" }
    if neg_exp
      threshold = neg_exp["threshold"] || -30
      return { min: -100, max: threshold, type: "negative" }
    end

    neut_exp = expectations.find { |e| e["type"] == "score_neutral" }
    if neut_exp
      range = neut_exp["range"] || 25
      return { min: -range, max: range, type: "neutral" }
    end

    nil
  end

  def evaluate_expectations(result)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, result)
      next unless failure

      # quality_check returns an array, others return a single hash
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
    when "score_range"
      evaluate_score_range(expectation, result[:affinity_score])
    when "score_positive"
      evaluate_score_positive(expectation, result[:affinity_score])
    when "score_negative"
      evaluate_score_negative(expectation, result[:affinity_score])
    when "score_neutral"
      evaluate_score_neutral(expectation, result[:affinity_score])
    when "has_flag"
      evaluate_has_flag(expectation, result[:flags])
    when "no_flag"
      evaluate_no_flag(expectation, result[:flags])
    when "recommendation"
      evaluate_recommendation(expectation, result[:recommendation])
    when "reasoning_contains"
      evaluate_reasoning_contains(expectation, result[:reasoning])
    when "quality_check"
      evaluate_quality_check(expectation, result)
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_score_range(expectation, score)
    min = expectation["min"] || -100
    max = expectation["max"] || 100
    return nil if score >= min && score <= max

    { type: "score_range", error: "Score #{score} outside expected range [#{min}, #{max}]",
      expected: { min: min, max: max }, actual: score }
  end

  def evaluate_score_positive(expectation, score)
    threshold = expectation["threshold"] || 30
    return nil if score >= threshold

    { type: "score_positive", error: "Expected positive score (>= #{threshold}), got #{score}",
      threshold: threshold, actual: score }
  end

  def evaluate_score_negative(expectation, score)
    threshold = expectation["threshold"] || -30
    return nil if score <= threshold

    { type: "score_negative", error: "Expected negative score (<= #{threshold}), got #{score}",
      threshold: threshold, actual: score }
  end

  def evaluate_score_neutral(expectation, score)
    range = expectation["range"] || 25
    return nil if score.abs <= range

    { type: "score_neutral", error: "Expected neutral score (within +/- #{range}), got #{score}",
      range: range, actual: score }
  end

  def evaluate_has_flag(expectation, flags)
    category = expectation["category"]
    found = (flags || []).any? { |f| f[:category]&.include?(category) || f["category"]&.include?(category) }
    return nil if found

    { type: "has_flag", error: "Expected flag category '#{category}' not found",
      expected: category, actual_flags: (flags || []).map { |f| f[:category] || f["category"] } }
  end

  def evaluate_no_flag(expectation, flags)
    category = expectation["category"]
    found = (flags || []).any? { |f| f[:category]&.include?(category) || f["category"]&.include?(category) }
    return nil unless found

    { type: "no_flag", error: "Unexpected flag category '#{category}' was found",
      unexpected: category }
  end

  def evaluate_recommendation(expectation, recommendation)
    expected = expectation["value"]
    return nil if recommendation == expected

    { type: "recommendation", error: "Expected recommendation '#{expected}', got '#{recommendation}'",
      expected: expected, actual: recommendation }
  end

  def evaluate_reasoning_contains(expectation, reasoning)
    patterns = expectation["patterns"] || []
    missing = patterns.reject { |p| reasoning.to_s.downcase.include?(p.downcase) }
    return nil if missing.empty?

    { type: "reasoning_contains", error: "Reasoning missing expected patterns",
      missing: missing, reasoning_preview: reasoning.to_s[0..200] }
  end

  def evaluate_quality_check(expectation, result)
    criteria = expectation["criteria"] || {}

    EvalLogger.llm_start("ApplicantAffinityJudge", phase: "quality check")

    judge = ApplicantAffinityJudge.new
    judge_start = Time.current
    judge_result = judge.evaluate(@test_case, result, criteria)
    judge_duration = Time.current - judge_start

    @judge_scores = judge_result[:scores]

    EvalLogger.step("Judge scores: #{@judge_scores}")
    EvalLogger.llm_complete("ApplicantAffinityJudge", duration_s: judge_duration)

    return nil if judge_result[:passed]

    # Convert judge failures to our format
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
