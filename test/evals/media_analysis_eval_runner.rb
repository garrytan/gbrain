# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/media_analysis_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# MediaAnalysisEvalRunner tests MediaAnalysisService's LLM prompt quality.
# Creates ephemeral ContentMedia/ContentSource from YAML transcript data,
# runs analysis, and evaluates structural expectations + judge quality scores.
#
# Stubbing strategy:
#   - Creates real DB records in the test lane (ContentSource + ContentMedia)
#   - AnthropicAdapter is unstubbed for real LLM calls
#   - No external fetching (transcript is provided in YAML)
class MediaAnalysisEvalRunner
  SUITE_NAME = "media_analysis"

  PROMPT_SOURCE_FILES = [
    "app/services/media_analysis_service.rb",
    "app/services/media_analysis_prompt_builder.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/media_analysis_judge.rb"
  ].freeze

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :analysis,
                :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], analysis: nil,
                   judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @analysis = analysis
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        analysis_keys: analysis&.keys,
        judge_scores: judge_scores,
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/media_analysis")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] ||= "media_analysis"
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
    EvalLogger.step("Media type: #{@test_case['media_type']}")
    EvalLogger.step("Cache: #{@cache_enabled ? 'enabled' : 'disabled'}")

    analysis = run_analysis
    @judge_scores = nil

    failures = evaluate_expectations(analysis)

    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"] || "media_analysis",
      passed: failures.empty?,
      failures: failures,
      analysis: analysis,
      judge_scores: @judge_scores,
      duration: duration
    )

    EvalLogger.step("Analysis keys: #{analysis&.keys&.join(', ')}")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def run_analysis
    cache_key = generate_cache_key

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d.is_a?(Hash) && (d[:summary].present? || d["summary"].present?) })
      EvalLogger.step("Cache hit: #{cache_key}")
      return cached.deep_stringify_keys
    end

    # Create ephemeral DB records for the analysis service
    source = ContentSource.create!(
      source_type: detect_source_type,
      source_url: @test_case["source_url"] || "eval://#{@test_case['name']}",
      title: @test_case["title"] || "Eval: #{@test_case['name']}",
      crawl_status: :crawl_complete,
      metadata: @test_case["metadata"] || {}
    )

    media = source.content_media.create!(
      media_type: @test_case["media_type"] || :youtube,
      processing_status: :complete,
      extracted_text: @test_case["transcript"],
      research_instructions: @test_case["research_instructions"],
      visual_description: @test_case["visual_description"]
    )

    # Run the actual analysis service (real LLM call)
    result = MediaAnalysisService.analyze!(media)

    # Clean up ephemeral records
    media.destroy
    source.destroy

    if result.nil?
      EvalLogger.step("Analysis returned nil — no analyzable content?")
      return { "error" => "nil_result" }
    end

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, result, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[MediaAnalysisService MediaAnalysisPromptBuilder])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    result
  end

  def detect_source_type
    case @test_case["media_type"]
    when "youtube" then :youtube_video
    when "pdf_page", "pdf_chart" then :pdf_document
    else :article
    end
  end

  # --- Cache ---

  def generate_cache_key
    input = {
      name: @test_case["name"],
      transcript: @test_case["transcript"],
      research_instructions: @test_case["research_instructions"],
      media_type: @test_case["media_type"],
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
    when "has_field"
      evaluate_has_field(expectation, result)
    when "quality_check"
      evaluate_quality_check(expectation, result)
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_has_field(expectation, result)
    field = expectation["field"]
    value = result[field]

    if value.nil?
      return { type: :has_field, error: "Missing field '#{field}'" }
    end

    if expectation["min_length"] && value.is_a?(String) && value.length < expectation["min_length"]
      return { type: :has_field, error: "'#{field}' too short: #{value.length} < #{expectation['min_length']}" }
    end

    if expectation["min_items"] && value.is_a?(Array) && value.size < expectation["min_items"]
      return { type: :has_field, error: "'#{field}' too few items: #{value.size} < #{expectation['min_items']}" }
    end

    nil
  end

  def evaluate_quality_check(expectation, result)
    criteria = expectation["criteria"] || {}
    return nil if criteria.empty?

    EvalLogger.llm_start("MediaAnalysisJudge", phase: "quality check")

    judge = MediaAnalysisJudge.new
    judge_start = Time.current
    judge_result = judge.evaluate(@test_case, result, criteria)
    judge_duration = Time.current - judge_start

    @judge_scores = judge_result[:scores]

    EvalLogger.step("Judge scores: #{@judge_scores}")
    EvalLogger.llm_complete("MediaAnalysisJudge", duration_s: judge_duration)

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
