# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/fact_check_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# FactCheckEvalRunner tests FactCheckService's LLM prompt quality.
# Operates on ephemeral data from YAML (no DB records needed) — post_body
# and known_issues from YAML files. Tests claim extraction + judgment prompts.
#
# Stubbing strategy:
#   - WebSearchService.available? → false (no real search)
#   - CaptainService.available? → false (no real search)
#   - FactCheckService::SEMAPHORE → stubbed to prevent deadlock with 8 workers
#   - LinkValidatorService → optionally stubbed with controlled data for broken_links case
#
# This means evals test the LLM quality of claim extraction (Opus Call 1)
# and judgment (Opus Call 2) in isolation from search integration.
class FactCheckEvalRunner
  SUITE_NAME = "fact_check"

  PROMPT_SOURCE_FILES = [
    "app/services/fact_check_service.rb",
    "config/constants.yml"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/fact_check_judge.rb"
  ].freeze

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :items, :summary,
                :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], items: nil,
                   summary: nil, judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @items = items
      @summary = summary
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        items_count: items&.size,
        summary: summary,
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
      base_path ||= Rails.root.join("test/evals/cases/fact_check")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] ||= "fact_check"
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
    EvalLogger.step("Mode: #{@test_case['mode'] || 'editor'}")
    EvalLogger.step("Cache: #{@cache_enabled ? 'enabled' : 'disabled'}")

    result = run_fact_check
    @judge_scores = nil

    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"] || "fact_check",
      passed: failures.empty?,
      failures: failures,
      items: result["items"],
      summary: result["summary"],
      judge_scores: @judge_scores,
      duration: duration
    )

    EvalLogger.step("Items: #{result['items']&.size}")
    EvalLogger.step("Summary: #{result['summary']}")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def run_fact_check
    cache_key = generate_cache_key

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d[:items].is_a?(Array) || d["items"].is_a?(Array) })
      EvalLogger.step("Cache hit: #{cache_key}")
      # Deep-normalize keys to strings — EvalCache.read uses symbolize_names: true
      # which converts ALL keys (including nested item hashes) to symbols, but
      # evaluate_has_severity/evaluate_has_type check string keys like i["severity"]
      return cached.deep_stringify_keys
    end

    # Stub external services — we're testing LLM prompt quality, not search integration
    WebSearchService.stubs(:available?).returns(false)
    CaptainService.stubs(:available?).returns(false)

    # Stub semaphore to prevent deadlock (8 workers, 3 permits, 30s timeout)
    FactCheckService::SEMAPHORE.stubs(:try_acquire).returns(true)
    FactCheckService::SEMAPHORE.stubs(:release)

    # For broken_links case: stub LinkValidatorService with controlled broken-link data
    # Symbolize inner keys to match production format (service accesses :reachable, :status)
    if @test_case["link_validator_stubs"]
      stubs = @test_case["link_validator_stubs"].transform_keys(&:to_s).transform_values do |v|
        v.is_a?(Hash) ? v.symbolize_keys : v
      end
      LinkValidatorService.stubs(:validate).returns(stubs)
    end

    mode = (@test_case["mode"] || "editor").to_sym
    existing_urls = @test_case["existing_urls"] || []

    result = FactCheckService.new(
      body: @test_case["post_body"],
      mode: mode,
      existing_urls: existing_urls
    ).check

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, result, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[FactCheckService])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    result
  end

  # --- Cache ---

  def generate_cache_key
    input = {
      name: @test_case["name"],
      post_body: @test_case["post_body"],
      mode: @test_case["mode"] || "editor",
      existing_urls: @test_case["existing_urls"],
      prompt_sha: prompt_sha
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
    when "item_count_range"
      evaluate_item_count_range(expectation, result)
    when "has_severity"
      evaluate_has_severity(expectation, result)
    when "has_type"
      evaluate_has_type(expectation, result)
    when "no_false_positives"
      evaluate_no_false_positives(expectation, result)
    when "contains_category"
      evaluate_contains_category(expectation, result)
    when "proposed_text_present"
      evaluate_proposed_text_present(result)
    when "current_text_in_body"
      evaluate_current_text_in_body(result)
    when "has_confidence"
      evaluate_has_confidence(result)
    when "quality_check"
      evaluate_quality_check(expectation, result)
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_item_count_range(expectation, result)
    items = result["items"] || []
    count = items.size
    min = expectation["min"]
    max = expectation["max"]

    if min && count < min
      return { type: :item_count_range, error: "Got #{count} items (min: #{min})" }
    end

    if max && count > max
      return { type: :item_count_range, error: "Got #{count} items (max: #{max})" }
    end

    nil
  end

  def evaluate_has_severity(expectation, result)
    items = result["items"] || []
    severity = expectation["severity"]
    min = expectation["min"] || 1

    matching = items.count { |i| i["severity"] == severity }

    if matching < min
      { type: :has_severity, error: "Expected #{min}+ #{severity} items, got #{matching}" }
    end
  end

  def evaluate_has_type(expectation, result)
    items = result["items"] || []
    type = expectation["type_value"] || expectation["item_type"]
    min = expectation["min"] || 1

    matching = items.count { |i| i["type"] == type }

    if matching < min
      { type: :has_type, error: "Expected #{min}+ #{type} items, got #{matching}" }
    end
  end

  def evaluate_no_false_positives(expectation, result)
    items = result["items"] || []
    max_actionable = expectation["max_actionable"] || 1

    actionable_count = items.count { |i| i["type"] == "actionable" }

    if actionable_count > max_actionable
      { type: :no_false_positives, error: "Got #{actionable_count} actionable items (max: #{max_actionable})" }
    end
  end

  def evaluate_contains_category(expectation, result)
    items = result["items"] || []
    category = expectation["category"]
    alternatives = expectation["alternatives"] || []
    valid_categories = [category] + alternatives

    unless items.any? { |i| valid_categories.include?(i["category"]) }
      { type: :contains_category, error: "No items with category '#{category}'#{alternatives.any? ? " or #{alternatives.join(', ')}" : ""}" }
    end
  end

  # All actionable items must have non-blank proposed_text and current_text
  def evaluate_proposed_text_present(result)
    items = result["items"] || []
    actionable = items.select { |i| i["type"] == "actionable" }

    missing = actionable.select { |i| i["proposed_text"].blank? || i["current_text"].blank? }

    if missing.any?
      ids = missing.map { |i| i["id"] }.join(", ")
      { type: :proposed_text_present, error: "Actionable items missing proposed_text/current_text: #{ids}" }
    end
  end

  # Every current_text must be a substring of the post body.
  # Normalizes whitespace (collapse \n, \t, multiple spaces → single space) because
  # LLMs often normalize line breaks when extracting substrings.
  def evaluate_current_text_in_body(result)
    items = result["items"] || []
    body = @test_case["post_body"] || ""
    normalized_body = body.gsub(/\s+/, " ")

    items_with_text = items.select { |i| i["current_text"].present? }

    not_found = items_with_text.reject do |i|
      text = i["current_text"]
      body.include?(text) || normalized_body.include?(text.gsub(/\s+/, " "))
    end

    if not_found.any?
      details = not_found.map { |i| "#{i['id']}: \"#{i['current_text'].truncate(60)}\"" }.join("; ")
      { type: :current_text_in_body, error: "current_text not found as substring in post body: #{details}" }
    end
  end

  # All items should have a confidence field with a value > 0.0
  def evaluate_has_confidence(result)
    items = result["items"] || []
    return nil if items.empty?

    missing = items.select { |i| i["confidence"].nil? || i["confidence"].to_f == 0.0 }

    if missing.any?
      ids = missing.map { |i| i["id"] }.join(", ")
      { type: :has_confidence, error: "Items missing confidence scores: #{ids}" }
    end
  end

  def evaluate_quality_check(expectation, result)
    criteria = expectation["criteria"] || {}
    return nil if criteria.empty?

    EvalLogger.llm_start("FactCheckJudge", phase: "quality check")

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
