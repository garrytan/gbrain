# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/membership_gate_judge"
require_relative "support/eval_logger"

# MembershipGateEvalRunner tests MembershipApplicationEvaluator.evaluate_step()
# Pure class method taking strings — no DB, no fixtures, no ActiveRecord.
class MembershipGateEvalRunner
  class EvalResult
    attr_reader :name, :category, :passed, :failures, :pass_result, :question, :comment,
                :expected_pass, :expected_comment_type, :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], pass_result: nil, question: nil,
                   comment: nil, expected_pass: nil, expected_comment_type: nil,
                   judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @pass_result = pass_result
      @question = question
      @comment = comment
      @expected_pass = expected_pass
      @expected_comment_type = expected_comment_type
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        pass_result: pass_result,
        question: question,
        comment: comment,
        expected_pass: expected_pass,
        expected_comment_type: expected_comment_type,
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
      base_path ||= Rails.root.join("test/evals/cases/membership_gate")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        # Skip files in _legacy directory
        next if file.include?("/_legacy/")
        # Skip disabled test files (prefixed with underscore)
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "membership_gate"
        cases << yaml
      end

      cases
    end
  end

  def initialize(test_case, cache_enabled: false)
    @test_case = test_case
    @cache_enabled = cache_enabled
    @cache_dir = Rails.root.join("test/evals/cache/membership_gate")
  end

  def run
    start_time = Time.current

    # Initialize persistent file logging
    EvalLogger.start_persistent_log(@test_case["name"]) if EvalLogger.enabled?
    EvalLogger.step("Test case: #{@test_case['name']}")
    EvalLogger.step("Cache: #{@cache_enabled ? 'enabled' : 'disabled'}")

    result = get_result
    @judge_scores = nil

    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: "membership_gate",
      passed: failures.empty?,
      failures: failures,
      pass_result: result[:pass],
      question: result[:question],
      comment: result[:comment],
      expected_pass: @test_case["expected_pass"],
      expected_comment_type: @test_case["expected_comment_type"],
      judge_scores: @judge_scores,
      duration: duration
    )

    # Close persistent log with result summary
    EvalLogger.step("Pass: #{result[:pass]}, Question: #{result[:question]}, Comment: #{result[:comment]}")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def get_result
    cache_key = generate_cache_key

    if @cache_enabled && (cached = read_cache(cache_key))
      EvalLogger.step("Cache hit: #{cache_key}")
      return cached
    end

    step = @test_case["step"]
    content = @test_case["content"]
    selections = @test_case["selections"]
    prior_exchanges = @test_case["prior_exchanges"] || []

    EvalLogger.llm_start("MembershipApplicationEvaluator", phase: "evaluate_step(#{step})")

    eval_start = Time.current
    result = MembershipApplicationEvaluator.evaluate_step(
      step, content, selections, prior_exchanges: prior_exchanges
    )
    eval_duration = Time.current - eval_start

    EvalLogger.llm_complete("MembershipApplicationEvaluator", duration_s: eval_duration)

    write_cache(cache_key, result) if @cache_enabled

    result
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      step: @test_case["step"],
      content: @test_case["content"],
      selections: @test_case["selections"],
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    step_prompt = MembershipApplicationEvaluator::STEP_PROMPTS[@test_case["step"]] || ""
    combined = MembershipApplicationEvaluator::GL_VALUES +
               MembershipApplicationEvaluator::VOICE_GUIDANCE +
               step_prompt
    Digest::SHA256.hexdigest(combined)[0..7]
  end

  def read_cache(key)
    FileUtils.mkdir_p(@cache_dir)
    cache_file = @cache_dir.join("#{key}.json")
    return nil unless File.exist?(cache_file)

    JSON.parse(File.read(cache_file), symbolize_names: true)
  end

  def write_cache(key, data)
    FileUtils.mkdir_p(@cache_dir)
    cache_file = @cache_dir.join("#{key}.json")
    File.write(cache_file, JSON.pretty_generate(data))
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
    when "expected_pass"
      evaluate_expected_pass(expectation, result)
    when "expected_comment_type"
      # Just record for the judge — no direct assertion
      nil
    when "quality_check"
      evaluate_quality_check(expectation, result)
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_expected_pass(expectation, result)
    expected = expectation["value"]
    actual = result[:pass]
    return nil if actual == expected

    { type: "expected_pass",
      error: "Expected pass=#{expected}, got pass=#{actual}",
      expected: expected, actual: actual }
  end

  def evaluate_quality_check(expectation, result)
    criteria = expectation["criteria"] || {}

    EvalLogger.llm_start("MembershipGateJudge", phase: "quality check")

    judge = MembershipGateJudge.new
    judge_start = Time.current
    judge_result = judge.evaluate(@test_case, result, criteria)
    judge_duration = Time.current - judge_start

    @judge_scores = judge_result[:scores]

    EvalLogger.step("Judge scores: #{@judge_scores}")
    EvalLogger.llm_complete("MembershipGateJudge", duration_s: judge_duration)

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
