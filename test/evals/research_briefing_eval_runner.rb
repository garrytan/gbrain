# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "fixtures/bundle_fixture_loader"
require_relative "judges/research_briefing_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# ResearchBriefingEvalRunner tests ResearchBriefingService output quality.
# Loads YAML cases with bundle fixtures + mock research/outline data,
# generates a research briefing via real LLM call, and evaluates it
# against quality criteria using ResearchBriefingJudge.
class ResearchBriefingEvalRunner
  SUITE_NAME = "research_briefing"

  PROMPT_SOURCE_FILES = [
    "app/services/research_briefing_service.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/research_briefing_judge.rb"
  ].freeze

  class TestDataNotFound < StandardError; end

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :briefing, :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], briefing: nil, judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @briefing = briefing
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        briefing_section_count: briefing&.dig("sections")&.size,
        briefing_keys: briefing&.keys,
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
      base_path ||= Rails.root.join("test/evals/cases/research_briefing")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "research_briefing"
        cases << yaml
      end

      cases
    end

    def load_case(file_path)
      yaml = YAML.safe_load(File.read(file_path), permitted_classes: [Symbol])
      yaml["file_path"] = file_path
      yaml["category"] = "research_briefing"
      yaml
    end
  end

  def initialize(test_case, cache_enabled: false)
    @test_case = test_case
    @cache_enabled = cache_enabled
  end

  def run
    start_time = Time.current

    EvalLogger.start_persistent_log(@test_case["name"]) if EvalLogger.enabled?
    EvalLogger.step("Case: #{@test_case['name']}") if EvalLogger.enabled?
    EvalLogger.step("Cache: #{@cache_enabled ? 'enabled' : 'disabled'}") if EvalLogger.enabled?

    # Load bundle from fixture
    fixture_name = @test_case["fixture_name"]
    raise TestDataNotFound, "No fixture_name in test case #{@test_case['name']}" if fixture_name.blank?

    bundle = BundleFixtureLoader.load(fixture_name)
    raise TestDataNotFound, "Bundle not found for fixture #{fixture_name}" unless bundle

    # Build research + outline from test case data
    research = build_research_hash
    outline = build_outline_hash

    # Generate briefing (real API call or cached)
    briefing = generate_briefing(bundle, research, outline)

    EvalLogger.step("Generated briefing with #{briefing&.dig('sections')&.size || 0} sections") if EvalLogger.enabled?

    # Evaluate expectations
    failures = evaluate_expectations(briefing)

    duration = Time.current - start_time

    EvalResult.new(
      name: @test_case["name"],
      category: "research_briefing",
      passed: failures.empty?,
      failures: failures,
      briefing: briefing,
      judge_scores: @last_judge_scores,
      duration: duration
    ).tap do |result|
      EvalLogger.close_persistent_log(passed: result.passed, failures: result.failures)
    end
  end

  private

  def build_research_hash
    data = @test_case["research"] || {}
    {
      evidence_inventory: (data["evidence_inventory"] || []).map { |e| e.is_a?(Hash) ? e.symbolize_keys : { fact: e, type: "fact", source: "unknown" } },
      key_facts: data["key_facts"] || [],
      prior_takes: (data["prior_takes"] || []).map { |t| t.is_a?(Hash) ? t.symbolize_keys : { topic: "general", position: t } },
      related_context: (data["related_context"] || []).map { |c| c.is_a?(Hash) ? c.symbolize_keys : { topic: "context", summary: c } },
      source_density: data["source_density"] || "medium",
      weakest_point: data["weakest_point"]
    }
  end

  def build_outline_hash
    data = @test_case["outline"] || {}
    {
      article_type: data["article_type"] || "commentary",
      sections: (data["sections"] || []).map { |s| s.is_a?(Hash) ? s.symbolize_keys : { title: s, theme: s } },
      hook: data["hook"]
    }
  end

  def generate_briefing(bundle, research, outline)
    cache_key = briefing_cache_key(bundle.id)

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d.is_a?(Hash) && d.key?("topic_summary") })
      EvalLogger.step("Using cached briefing") if EvalLogger.enabled?
      return cached
    end

    EvalLogger.llm_start("ResearchBriefingService", phase: "briefing_generation") if EvalLogger.enabled?
    start = Time.current

    # Unstub Anthropic for real API calls
    AnthropicAdapter.any_instance.unstub(:chat)

    service = ResearchBriefingService.new(bundle, research: research, outline: outline)
    briefing = service.generate!

    if EvalLogger.enabled?
      EvalLogger.llm_complete("ResearchBriefingService", duration_s: (Time.current - start).round(1))
    end

    if @cache_enabled && briefing.present?
      EvalCache.write(SUITE_NAME, cache_key, briefing, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[ResearchBriefingService])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    briefing
  end

  def evaluate_expectations(briefing)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, briefing)
      next unless failure

      if failure.is_a?(Array)
        failures.concat(failure)
      else
        failures << failure
      end
    end

    failures
  end

  def evaluate_expectation(expectation, briefing)
    case expectation["type"]
    when "quality_check"
      evaluate_quality_check(expectation, briefing)
    when "has_sections"
      evaluate_has_sections(expectation, briefing)
    when "min_sections"
      evaluate_min_sections(expectation, briefing)
    when "has_fields"
      evaluate_has_fields(expectation, briefing)
    else
      { type: :unknown, error: "Unknown expectation: #{expectation['type']}" }
    end
  end

  def evaluate_quality_check(expectation, briefing)
    criteria = (expectation["criteria"] || {}).transform_keys(&:to_sym).transform_values(&:to_f)

    # Unstub for judge call too
    AnthropicAdapter.any_instance.unstub(:chat)

    judge = ResearchBriefingJudge.new
    result = judge.evaluate(@test_case, briefing, criteria)
    @last_judge_scores = result[:scores]

    if EvalLogger.enabled? && result[:failures]&.any?
      result[:failures].each do |f|
        EvalLogger.step("  [#{f[:criterion]}] scored #{f[:score]} (threshold: #{f[:threshold]})")
      end
    end

    return nil if result[:passed]

    result[:failures].map do |f|
      {
        type: :quality_check,
        criterion: f[:criterion],
        score: f[:score],
        threshold: f[:threshold],
        description: f[:description]
      }
    end
  end

  def evaluate_has_sections(expectation, briefing)
    sections = briefing&.dig("sections") || []
    return nil if sections.any?

    { type: :has_sections, error: "Briefing has no sections" }
  end

  def evaluate_min_sections(expectation, briefing)
    min = expectation["count"] || 2
    actual = briefing&.dig("sections")&.size || 0
    return nil if actual >= min

    { type: :min_sections, error: "Expected at least #{min} sections, got #{actual}" }
  end

  def evaluate_has_fields(expectation, briefing)
    required = expectation["fields"] || []
    missing = required.reject { |f| briefing&.key?(f) }
    return nil if missing.empty?

    { type: :has_fields, error: "Missing fields: #{missing.join(', ')}" }
  end

  # ─── Cache helpers ───

  def briefing_cache_key(bundle_id)
    input = {
      bundle_id: bundle_id,
      research: @test_case["research"],
      outline: @test_case["outline"],
      prompt_sha: EvalCache.files_sha(PROMPT_SOURCE_FILES)
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end
end
