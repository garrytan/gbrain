# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/chunking_judge"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

class ChunkingEvalRunner
  SUITE_NAME = "chunking"

  PROMPT_SOURCE_FILES = [
    "app/services/text_chunker.rb",
    "app/services/semantic_text_chunker.rb",
    "app/services/llm_text_chunker.rb",
    "config/constants.yml"
  ].freeze

  JUDGE_SOURCE_FILES = [
    "test/evals/judges/chunking_judge.rb"
  ].freeze

  class EvalResult
    attr_reader :name, :category, :strategy, :passed, :failures,
                :chunks, :chunk_count, :judge_scores, :duration

    def initialize(name:, category:, strategy:, passed:, failures: [],
                   chunks: [], chunk_count: 0, judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @strategy = strategy
      @passed = passed
      @failures = failures
      @chunks = chunks
      @chunk_count = chunk_count
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        strategy: strategy,
        passed: passed,
        failures: failures,
        chunk_count: chunk_count,
        judge_scores: judge_scores,
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/chunking")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if file.include?("/_legacy/")
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] ||= "chunking"
        cases << yaml
      end

      cases
    end
  end

  def initialize(test_case, strategy:, cache_enabled: false)
    @test_case = test_case
    @strategy = strategy
    @cache_enabled = cache_enabled
  end

  def run
    start_time = Time.current

    EvalLogger.start_persistent_log("#{@test_case['name']}_#{@strategy}") if EvalLogger.enabled?
    EvalLogger.step("Test case: #{@test_case['name']}")
    EvalLogger.step("Strategy: #{@strategy}")
    EvalLogger.step("Cache: #{@cache_enabled ? 'enabled' : 'disabled'}")

    chunks = run_chunking
    @judge_scores = nil

    failures = evaluate_expectations(chunks)

    duration = Time.current - start_time

    eval_result = EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"] || "chunking",
      strategy: @strategy,
      passed: failures.empty?,
      failures: failures,
      chunks: chunks,
      chunk_count: chunks.length,
      judge_scores: @judge_scores,
      duration: duration
    )

    EvalLogger.step("Chunks: #{chunks.length}")
    EvalLogger.step("Judge scores: #{@judge_scores}") if @judge_scores
    EvalLogger.close_persistent_log(passed: eval_result.passed, failures: eval_result.failures)

    eval_result
  end

  private

  def run_chunking
    cache_key = generate_cache_key

    if @cache_enabled
      cached = EvalCache.read(SUITE_NAME, cache_key) { |d|
        (d[:chunks].is_a?(Array) || d["chunks"].is_a?(Array))
      }
      if cached
        EvalLogger.step("Cache hit: #{cache_key}")
        return cached.deep_stringify_keys["chunks"] || cached.with_indifferent_access[:chunks]
      end
    end

    text = @test_case["text"]
    chunk_size = @test_case["chunk_size"] || 100
    chunk_overlap = @test_case["chunk_overlap"] || 0

    chunks = case @strategy
    when "recursive"
      TextChunker.chunk(text, chunk_size: chunk_size, chunk_overlap: chunk_overlap)
    when "semantic"
      SemanticTextChunker.chunk(text, chunk_size: chunk_size, chunk_overlap: chunk_overlap)
    when "llm"
      LlmTextChunker.chunk(text, chunk_size: chunk_size)
    else
      raise ArgumentError, "Unknown chunking strategy: #{@strategy}"
    end

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, { chunks: chunks },
        case_name: "#{@test_case['name']}_#{@strategy}")
      traced = FileTracer.trace(%w[TextChunker SemanticTextChunker LlmTextChunker])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    chunks
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      strategy: @strategy,
      text_sha: Digest::SHA256.hexdigest(@test_case["text"] || "")[0..15],
      chunk_size: @test_case["chunk_size"] || 100,
      chunk_overlap: @test_case["chunk_overlap"] || 0,
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

  def evaluate_expectations(chunks)
    failures = []
    expectations = @test_case["expectations"] || []

    expectations.each do |expectation|
      failure = evaluate_expectation(expectation, chunks)
      next unless failure

      if failure.is_a?(Array)
        failures.concat(failure)
      else
        failures << failure
      end
    end

    failures
  end

  def evaluate_expectation(expectation, chunks)
    case expectation["type"]
    when "chunk_count_range"
      evaluate_chunk_count_range(expectation, chunks)
    when "lossless"
      evaluate_lossless(expectation, chunks)
    when "word_bound"
      evaluate_word_bound(expectation, chunks)
    when "quality_check"
      evaluate_quality_check(expectation, chunks)
    else
      { type: expectation["type"], error: "Unknown expectation type" }
    end
  end

  def evaluate_chunk_count_range(expectation, chunks)
    count = chunks.length
    min_count = expectation["min"]
    max_count = expectation["max"]

    if min_count && count < min_count
      return { type: :chunk_count_range, error: "Got #{count} chunks (min: #{min_count})" }
    end
    if max_count && count > max_count
      return { type: :chunk_count_range, error: "Got #{count} chunks (max: #{max_count})" }
    end
    nil
  end

  def evaluate_lossless(expectation, chunks)
    # Skip lossless check for strategies with overlap or non-deterministic splitting
    return nil if @test_case["chunk_overlap"].to_i > 0

    text = @test_case["text"]
    reconstructed = chunks.join("")

    unless reconstructed == text
      diff_pos = (0...[text.length, reconstructed.length].max).find { |i|
        text[i] != reconstructed[i]
      } || [text.length, reconstructed.length].min
      return {
        type: :lossless,
        error: "Reconstruction differs at pos #{diff_pos} " \
               "(original: #{text.length} chars, reconstructed: #{reconstructed.length} chars)"
      }
    end
    nil
  end

  def evaluate_word_bound(expectation, chunks)
    max_words = expectation["max_words"] || @test_case["chunk_size"] || 100
    violations = []

    chunks.each_with_index do |chunk, i|
      wc = chunk.split(/\s+/).length
      if wc > max_words
        violations << "Chunk #{i}: #{wc} words (max: #{max_words})"
      end
    end

    return nil if violations.empty?
    { type: :word_bound, error: violations.join("; ") }
  end

  def evaluate_quality_check(expectation, chunks)
    criteria = expectation["criteria"] || {}
    return nil if criteria.empty?

    EvalLogger.llm_start("ChunkingJudge", phase: "quality check")

    judge = ChunkingJudge.new
    judge_start = Time.current
    result_for_judge = { strategy: @strategy, chunks: chunks }
    judge_result = judge.evaluate(@test_case, result_for_judge, criteria)
    judge_duration = Time.current - judge_start

    @judge_scores = judge_result[:scores]

    EvalLogger.step("Judge scores: #{@judge_scores}")
    EvalLogger.llm_complete("ChunkingJudge", duration_s: judge_duration)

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
