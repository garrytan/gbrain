# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/fact_check_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# FactCheckApplyEvalRunner tests the apply pipeline (SafeTextPatcher + LlmTextPatcher)
# in isolation from fact-check generation. Uses pre-built fixture items from YAML.
#
# Much lighter than FactCheckEvalRunner:
#   - No Opus calls (no claim extraction or judgment)
#   - 1 Sonnet call per LLM (advisory) item via LlmTextPatcher
#   - 1 Sonnet judge call if quality_check expectation present
#   - Total: ~1-3 Sonnet calls per case vs ~4 Opus+Haiku+Sonnet for generation evals
#
# Stubbing strategy:
#   - Only LlmTextPatcher.generate_edit uses the Anthropic API (Sonnet)
#   - SafeTextPatcher is fully deterministic (no API calls)
class FactCheckApplyEvalRunner
  SUITE_NAME = "fact_check_apply"

  PROMPT_SOURCE_FILES = [
    "app/services/concerns/llm_text_patcher.rb",
    "app/services/concerns/safe_text_patcher.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/fact_check_judge.rb"
  ].freeze

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :items,
                :judge_scores, :duration, :apply_metadata

    def initialize(name:, category:, passed:, failures: [], items: nil,
                   judge_scores: nil, duration: 0, apply_metadata: nil)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @items = items
      @judge_scores = judge_scores
      @duration = duration
      @apply_metadata = apply_metadata
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        items_count: items&.size,
        judge_scores: judge_scores,
        apply_metadata: apply_metadata,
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
      base_path ||= Rails.root.join("test/evals/cases/fact_check_apply")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] ||= "apply"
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
    EvalLogger.step("Mode: apply (fixture items)")

    result = run_apply
    @judge_scores = nil

    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"] || "apply",
      passed: failures.empty?,
      failures: failures,
      items: @test_case["items"],
      judge_scores: @judge_scores,
      duration: duration,
      apply_metadata: {
        phase1_applied: result["phase1_applied"],
        llm_applied: result["llm_applied"],
        total_applied: result["total_applied"],
        original_length: result["original_body"]&.length,
        applied_length: result["applied_body"]&.length
      }
    )

    EvalLogger.step("Apply: Phase 1=#{result['phase1_applied']}, LLM=#{result['llm_applied']}")
    EvalLogger.step("Body: #{result['original_body']&.length} → #{result['applied_body']&.length} chars")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def run_apply
    items = @test_case["items"] || []
    body = @test_case["post_body"]

    # All fixture items are treated as accepted
    decisions = items.each_with_object({}) { |item, h| h[item["id"]] = "accepted" }

    # Phase 1: SafeTextPatcher (deterministic, no API calls)
    actionable_items = items.select { |i| i["type"] == "actionable" && i["proposed_text"].present? }
    patches = actionable_items.map do |item|
      replace_all = item["category"] == "broken_link"
      { original_text: item["current_text"], patched_text: item["proposed_text"], replace_all: replace_all }
    end

    phase1_result = SafeTextPatcher.apply_patches(body, patches)
    applied_body = phase1_result[:patched_body]

    # Track which actionable items Phase 1 successfully applied (patches are mutated in place)
    phase1_applied_texts = Set.new(patches.select { |p| p[:applied] }.map { |p| p[:original_text] })

    EvalLogger.step("Phase 1: #{phase1_result[:applied_count]} applied, #{phase1_result[:skipped_count]} skipped")

    # Phase 2: LlmTextPatcher for advisory items + Phase 1 failures (matches production behavior)
    phase1_failed = actionable_items.reject { |i| phase1_applied_texts.include?(i["current_text"]) }
    advisory_items = items.select { |i| i["type"] == "advisory" }
    llm_candidates = advisory_items + phase1_failed

    llm_applied = 0
    llm_candidates.each do |item|
      EvalLogger.step("LLM patch: #{item['id']}")
      result = LlmTextPatcher.apply_llm_patch(applied_body, item)
      if result[:applied]
        applied_body = result[:patched_body]
        llm_applied += 1
        EvalLogger.step("  Applied (#{result[:paragraph_length]} → #{result[:edited_length]} chars)")
      else
        EvalLogger.step("  Skipped: #{result[:error]}")
      end
    end

    {
      "items" => items,
      "original_body" => body,
      "applied_body" => applied_body,
      "phase1_applied" => phase1_result[:applied_count],
      "llm_applied" => llm_applied,
      "total_applied" => phase1_result[:applied_count] + llm_applied
    }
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
    when "body_integrity"
      evaluate_body_integrity(expectation, result)
    when "corrections_applied"
      evaluate_corrections_applied(expectation, result)
    when "quality_check"
      evaluate_quality_check(expectation, result)
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_body_integrity(expectation, result)
    original = result["original_body"]
    applied = result["applied_body"]
    return nil unless original && applied

    max_shrinkage = (expectation["max_shrinkage_pct"] || 10).to_f
    actual_shrinkage = ((1.0 - applied.length.to_f / original.length) * 100)

    if actual_shrinkage > max_shrinkage
      { type: :body_integrity,
        error: "Body shrank #{actual_shrinkage.round(1)}% (max: #{max_shrinkage}%). " \
               "Original: #{original.length} chars, Applied: #{applied.length} chars" }
    end
  end

  def evaluate_corrections_applied(expectation, result)
    min_applied = (expectation["min"] || 1).to_i
    total_applied = result["total_applied"] || 0

    if total_applied < min_applied
      { type: :corrections_applied,
        error: "Only #{total_applied} corrections applied (min: #{min_applied})" }
    end
  end

  def evaluate_quality_check(expectation, result)
    criteria = expectation["criteria"] || {}
    return nil if criteria.empty?

    EvalLogger.llm_start("FactCheckJudge", phase: "apply quality check")

    judge = FactCheckJudge.new
    judge_start = Time.current
    judge_result = judge.evaluate(@test_case, result, criteria)
    judge_duration = Time.current - judge_start

    @judge_scores = judge_result[:scores]

    EvalLogger.step("Judge scores: #{@judge_scores}")
    EvalLogger.llm_complete("FactCheckJudge", duration_s: judge_duration)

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
