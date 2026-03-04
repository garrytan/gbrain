# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# NameValidationEvalRunner tests NameValidationService.validate()
# Pure class method taking a string — no DB, no fixtures, no ActiveRecord.
class NameValidationEvalRunner
  SUITE_NAME = "name_validation"

  PROMPT_SOURCE_FILES = [
    "app/services/name_validation_service.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [].freeze

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :valid_result, :reason_result,
                :expected_valid, :expected_reason, :duration

    def initialize(name:, category:, passed:, failures: [], valid_result: nil, reason_result: nil,
                   expected_valid: nil, expected_reason: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @valid_result = valid_result
      @reason_result = reason_result
      @expected_valid = expected_valid
      @expected_reason = expected_reason
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        valid_result: valid_result,
        reason_result: reason_result,
        expected_valid: expected_valid,
        expected_reason: expected_reason,
        duration_ms: (duration * 1000).round
      }
    end

    def failure_message
      return "Passed" if passed
      failures.map { |f| "#{f[:type]}: #{f[:error]}" }.join("\n")
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/name_validation")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = File.basename(File.dirname(file))
        yaml["category"] = "name_validation" if yaml["category"] == "cases"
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
    start_time = Time.current

    EvalLogger.start_persistent_log(@test_case["name"]) if EvalLogger.enabled?
    EvalLogger.step("Test case: #{@test_case['name']}")

    result = get_result
    failures = evaluate_expectations(result)
    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"] || "name_validation",
      passed: failures.empty?,
      failures: failures,
      valid_result: result[:valid],
      reason_result: result[:reason],
      expected_valid: @test_case["expected_valid"],
      expected_reason: @test_case["expected_reason"],
      duration: duration
    )

    EvalLogger.step("Valid: #{result[:valid]}, Reason: #{result[:reason]}, Message: #{result[:message]}")
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def get_result
    cache_key = generate_cache_key

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d.key?(:valid) })
      EvalLogger.step("Cache hit: #{cache_key}")
      return cached
    end

    name = @test_case["name_input"]

    EvalLogger.llm_start("NameValidationService", phase: "validate(#{name})")

    eval_start = Time.current
    result = NameValidationService.validate(name)
    eval_duration = Time.current - eval_start

    EvalLogger.llm_complete("NameValidationService", duration_s: eval_duration)

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, result, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[NameValidationService])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    result
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      name_input: @test_case["name_input"],
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

  def evaluate_expectations(result)
    failures = []

    # Check valid classification
    expected_valid = @test_case["expected_valid"]
    unless expected_valid.nil?
      if result[:valid] != expected_valid
        failures << {
          type: "classification",
          error: "Expected valid=#{expected_valid}, got valid=#{result[:valid]} (reason: #{result[:reason]})"
        }
      end
    end

    # Check reason (only when invalid)
    expected_reason = @test_case["expected_reason"]
    if expected_reason && !result[:valid]
      if result[:reason] != expected_reason
        failures << {
          type: "reason",
          error: "Expected reason='#{expected_reason}', got reason='#{result[:reason]}'"
        }
      end
    end

    failures
  end
end
