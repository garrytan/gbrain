# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/image_concept_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# ImageConceptEvalRunner tests image concept generation quality
# Loads YAML cases with article text, generates concepts via ImageConceptService,
# and evaluates them against quality criteria using ImageConceptJudge
class ImageConceptEvalRunner
  SUITE_NAME = "image_concept"

  PROMPT_SOURCE_FILES = [
    "app/services/image_concept_service.rb",
    "app/services/concerns/llm_response_parser.rb",
    "app/services/concerns/verbose_logging.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/image_concept_judge.rb"
  ].freeze

  class TestDataNotFound < StandardError; end

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :concepts, :judge_scores, :persona_critiques, :duration

    def initialize(name:, category:, passed:, failures: [], concepts: nil, judge_scores: nil, persona_critiques: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @concepts = concepts
      @judge_scores = judge_scores
      @persona_critiques = persona_critiques
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        concepts: concepts,
        judge_scores: judge_scores,
        persona_critiques: persona_critiques,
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
      base_path ||= Rails.root.join("test/evals/cases/image_concepts")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "image_concept"
        cases << yaml
      end

      cases
    end

    def load_case(file_path)
      yaml = YAML.safe_load(File.read(file_path), permitted_classes: [Symbol])
      yaml["file_path"] = file_path
      yaml["category"] = "image_concept"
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

    # Create a post with the test case content
    article_text = @test_case["article_text"]
    raise TestDataNotFound, "No article_text in test case #{@test_case['name']}" if article_text.blank?

    post = create_test_post(article_text)
    section_text = @test_case["section_text"]

    # Generate concepts (real API call or cached)
    concepts = generate_concepts(post, section_text)

    EvalLogger.step("Generated #{concepts.size} concepts") if EvalLogger.enabled?
    concepts.each_with_index do |c, i|
      EvalLogger.step("  Concept #{i + 1}: #{c}") if EvalLogger.enabled?
    end

    # Evaluate expectations
    failures = evaluate_expectations(concepts, article_text)

    duration = Time.current - start_time

    result = EvalResult.new(
      name: @test_case["name"],
      category: "image_concept",
      passed: failures.empty?,
      failures: failures,
      concepts: concepts,
      judge_scores: @last_judge_scores,
      persona_critiques: @last_persona_critiques,
      duration: duration
    )

    EvalLogger.close_persistent_log(passed: result.passed, failures: result.failures)

    result
  ensure
    # Clean up test post
    post&.destroy if post&.persisted?
  end

  private

  def create_test_post(article_text)
    title = @test_case["title"] || "Eval Test Post: #{@test_case['name']}"
    post = Post.new(
      title: title,
      status: :draft,
      visibility: :public,
      author: User.first,
      newsroom: Newsroom.default,
      structured_content: { "body" => article_text }
    )
    post.save!(validate: false)
    post
  end

  def generate_concepts(post, section_text)
    cache_key = concept_cache_key(post.body, section_text)

    if @cache_enabled && cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d.is_a?(Array) && d.any? }
      EvalLogger.step("Using cached concepts") if EvalLogger.enabled?
      return cached
    end

    EvalLogger.llm_start("ImageConceptService", phase: "concept_generation") if EvalLogger.enabled?
    start = Time.current

    service = ImageConceptService.new(post, section_text: section_text)
    # Unstub OpenAI for real API calls
    OpenAI::Client.any_instance.unstub(:chat)

    concepts = service.generate

    if EvalLogger.enabled?
      EvalLogger.llm_complete("ImageConceptService", duration_s: (Time.current - start).round(1))
    end

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, concepts, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[ImageConceptService])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    concepts
  end

  def evaluate_expectations(concepts, article_text)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, concepts, article_text)
      next unless failure

      if failure.is_a?(Array)
        failures.concat(failure)
      else
        failures << failure
      end
    end

    failures
  end

  def evaluate_expectation(expectation, concepts, article_text)
    case expectation["type"]
    when "quality_check"
      evaluate_quality_check(expectation, concepts, article_text)
    when "min_concepts"
      evaluate_min_concepts(expectation, concepts)
    else
      { type: :unknown, error: "Unknown expectation: #{expectation['type']}" }
    end
  end

  def evaluate_quality_check(expectation, concepts, article_text)
    criteria = (expectation["criteria"] || {}).transform_keys(&:to_sym).transform_values(&:to_f)

    judge = ImageConceptJudge.new
    result = judge.evaluate(concepts, article_text, criteria)
    @last_judge_scores = result[:scores]
    @last_persona_critiques = result[:persona_critiques]

    if EvalLogger.enabled? && result[:persona_critiques].present?
      result[:persona_critiques].each do |persona, critique|
        EvalLogger.step("  [#{persona}] #{critique&.truncate(500)}")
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

  def evaluate_min_concepts(expectation, concepts)
    min = expectation["count"] || 2
    return nil if concepts.size >= min

    { type: :min_concepts, error: "Expected at least #{min} concepts, got #{concepts.size}" }
  end

  # ─── Cache helpers ───

  def concept_cache_key(text, section_text)
    input = { text: text, section_text: section_text, prompt_sha: EvalCache.files_sha(PROMPT_SOURCE_FILES) }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end
end
