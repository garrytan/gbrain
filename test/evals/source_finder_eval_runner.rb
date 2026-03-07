# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/source_finder_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# SourceFinderEvalRunner tests PostSourceFinderService.search_and_cluster
# assembly quality. Operates on canned article data from YAML —
# no real Perplexity/Exa/Captain/Groq calls.
#
# Stubbing strategy:
#   - PerplexityService.search_for_sources → canned editorial brief + citations from YAML
#   - CaptainService.available? → false (no Captain in eval mode)
#   - WebSearchService.available? → false (no Exa in eval mode)
#   - UrlMetadataService.fetch → returns titles from canned articles
#   - GroqClusterService#cluster! → nil (no Groq clustering in eval mode)
#
# Since v1.15.1, 3 providers (Perplexity, Exa, Captain) run in parallel,
# then Groq clusters the results. Evals stub all providers except Perplexity
# and disable Groq clustering, testing structural correctness of the assembly.
# quality_check expectations (optional) invoke the SourceFinderJudge (Sonnet)
# to evaluate output quality — only needed when testing with real API calls.
#
# Data flow:
#   YAML case → stub providers → PostSourceFinderService.search_and_cluster
#     → deterministic assemble_result → { clusters, query, article_count }
#     → evaluate_expectations (structural checks)
#     → [optional] SourceFinderJudge (Sonnet) → { passed, scores, failures }
class SourceFinderEvalRunner
  SUITE_NAME = "source_finder"

  PROMPT_SOURCE_FILES = [
    "app/services/post_source_finder_service.rb",
    "app/services/perplexity_service.rb",
    "app/services/groq_cluster_service.rb"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/source_finder_judge.rb"
  ].freeze

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :clusters,
                :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], clusters: nil,
                   judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @clusters = clusters
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        clusters_count: clusters&.size,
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
      base_path ||= Rails.root.join("test/evals/cases/source_finder")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] ||= "source_finder"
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
    EvalLogger.step("Query: #{@test_case['query']}")
    EvalLogger.step("Articles: #{@test_case['articles']&.size}")
    EvalLogger.step("Cache: #{@cache_enabled ? 'enabled' : 'disabled'}")

    result = run_source_finder
    @judge_scores = nil

    failures = evaluate_expectations(result)

    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"] || "source_finder",
      passed: failures.empty?,
      failures: failures,
      clusters: result["clusters"],
      judge_scores: @judge_scores,
      duration: duration
    )

    EvalLogger.step("Clusters: #{result['clusters']&.size}")
    EvalLogger.step("Article count: #{result['article_count']}")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def run_source_finder
    cache_key = generate_cache_key

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d[:clusters].is_a?(Array) || d["clusters"].is_a?(Array) })
      EvalLogger.step("Cache hit: #{cache_key}")
      return cached.deep_stringify_keys
    end

    # Stub external services — we're testing assembly quality, not real search
    canned = (@test_case["articles"] || []).map(&:symbolize_keys)
    citations = canned.map { |a| a[:url] }.compact
    answer = canned.map { |a| "#{a[:title]}: #{a[:summary]}" }.join("\n\n")
    metadata = canned.each_with_object({}) do |a, h|
      next unless a[:url]
      domain = begin; URI.parse(a[:url]).host; rescue URI::InvalidURIError; a[:url]; end
      h[a[:url]] = { title: a[:title], domain: domain }
    end

    PerplexityService.stubs(:search_for_sources).returns({
      answer: answer,
      citations: citations,
      usage: { "prompt_tokens" => 100, "completion_tokens" => 200 }
    })
    CaptainService.stubs(:available?).returns(false)
    WebSearchService.stubs(:available?).returns(false)
    UrlMetadataService.stubs(:fetch).returns(metadata)
    GroqClusterService.any_instance.stubs(:cluster!).returns(nil)

    result = PostSourceFinderService.search_and_cluster(
      query: @test_case["query"],
      verbose: EvalLogger.enabled?
    )

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, result)
      traced = FileTracer.trace(%w[PostSourceFinderService PerplexityService])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    result.deep_stringify_keys
  end

  # --- Cache ---

  def generate_cache_key
    input = {
      name: @test_case["name"],
      query: @test_case["query"],
      articles_digest: Digest::SHA256.hexdigest((@test_case["articles"] || []).to_json)[0..7],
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
    when "cluster_count_range"
      evaluate_cluster_count_range(expectation, result)
    when "has_high_score_cluster"
      evaluate_has_high_score_cluster(expectation, result)
    when "has_low_score_cluster"
      evaluate_has_low_score_cluster(expectation, result)
    when "all_clusters_have_evidence"
      evaluate_all_clusters_have_evidence(result)
    when "all_clusters_have_editorial_brief"
      evaluate_all_clusters_have_editorial_brief(result)
    when "quality_check"
      evaluate_quality_check(expectation, result)
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_cluster_count_range(expectation, result)
    clusters = result["clusters"] || []
    count = clusters.size
    min = expectation["min"]
    max = expectation["max"]

    if min && count < min
      return { type: :cluster_count_range, error: "Got #{count} clusters (min: #{min})" }
    end

    if max && count > max
      return { type: :cluster_count_range, error: "Got #{count} clusters (max: #{max})" }
    end

    nil
  end

  def evaluate_has_high_score_cluster(expectation, result)
    clusters = result["clusters"] || []
    threshold = expectation["score"] || 70
    min = expectation["min"] || 1

    high = clusters.count { |c| (c["worthiness_score"] || 0) >= threshold }

    if high < min
      { type: :has_high_score_cluster, error: "Expected #{min}+ clusters with score >= #{threshold}, got #{high}" }
    end
  end

  def evaluate_has_low_score_cluster(expectation, result)
    clusters = result["clusters"] || []
    max_score = expectation["max_score"] || 40
    min = expectation["min"] || 1

    low = clusters.count { |c| (c["worthiness_score"] || 0) < max_score }

    if low < min
      { type: :has_low_score_cluster, error: "Expected #{min}+ clusters with score < #{max_score}, got #{low}" }
    end
  end

  def evaluate_all_clusters_have_evidence(result)
    clusters = result["clusters"] || []
    return nil if clusters.empty?

    missing = clusters.select { |c| (c["evidence_preview"] || []).empty? }

    if missing.any?
      headlines = missing.map { |c| c["headline"].to_s.truncate(40) }.join(", ")
      { type: :all_clusters_have_evidence, error: "#{missing.size} cluster(s) missing evidence_preview: #{headlines}" }
    end
  end

  def evaluate_all_clusters_have_editorial_brief(result)
    clusters = result["clusters"] || []
    return nil if clusters.empty?

    missing = clusters.select { |c| c["editorial_brief"].blank? }

    if missing.any?
      headlines = missing.map { |c| c["headline"].to_s.truncate(40) }.join(", ")
      { type: :all_clusters_have_editorial_brief, error: "#{missing.size} cluster(s) missing editorial_brief: #{headlines}" }
    end
  end

  def evaluate_quality_check(expectation, result)
    criteria = expectation["criteria"] || {}
    return nil if criteria.empty?

    EvalLogger.llm_start("SourceFinderJudge", phase: "quality check")

    judge = SourceFinderJudge.new
    judge_start = Time.current
    judge_result = judge.evaluate(@test_case, result, criteria)
    judge_duration = Time.current - judge_start

    @judge_scores = judge_result[:scores]

    EvalLogger.step("Judge scores: #{@judge_scores}")
    EvalLogger.llm_complete("SourceFinderJudge", duration_s: judge_duration)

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
