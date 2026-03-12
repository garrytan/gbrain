# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require_relative "support/eval_logger"
require_relative "support/eval_cache"
require_relative "support/file_tracer"

# MemoryExtractionEvalRunner tests MemoryExtractionService.extract()
# Pure function — no DB, no fixtures, no ActiveRecord.
class MemoryExtractionEvalRunner
  SUITE_NAME = "memory_extraction"

  PROMPT_SOURCE_FILES = [
    "app/services/memory_extraction_service.rb"
  ].freeze

  class EvalResult
    attr_reader :name, :passed, :failures, :memories, :duration

    def initialize(name:, passed:, failures: [], memories: [], duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @memories = memories
      @duration = duration
    end

    def to_h
      {
        name: name,
        passed: passed,
        failures: failures,
        memories: memories.map { |m| { content: m["content"], category: m["category"] } },
        duration_ms: (duration * 1000).round
      }
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/memory_extraction")
      Dir.glob("#{base_path}/**/*.yml").reject { |f|
        f.include?("/_legacy/") || File.basename(f).start_with?("_")
      }.map { |file|
        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml
      }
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

    memories = get_result

    failures = evaluate_expectations(memories)
    duration = Time.current - start_time

    result = EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      memories: memories,
      duration: duration
    )

    EvalLogger.step("Memories: #{memories.size} extracted")
    EvalLogger.step("Categories: #{memories.map { |m| m['category'] }.uniq.join(', ')}")
    EvalLogger.close_persistent_log(passed: result.passed, failures: result.failures)

    result
  end

  private

  def get_result
    cache_key = generate_cache_key

    if @cache_enabled && (cached = EvalCache.read(SUITE_NAME, cache_key) { |d| d.is_a?(Array) })
      EvalLogger.step("Cache hit: #{cache_key}")
      return cached
    end

    EvalLogger.llm_start("MemoryExtractionService", phase: "extract")

    extract_start = Time.current
    result = MemoryExtractionService.extract(
      text: @test_case["text"],
      context: @test_case["context"] || "outreach reply",
      sender_name: @test_case["sender_name"]
    )
    extract_duration = Time.current - extract_start

    EvalLogger.llm_complete("MemoryExtractionService", duration_s: extract_duration)

    if @cache_enabled
      EvalCache.write(SUITE_NAME, cache_key, result, case_name: @test_case["name"])
      traced = FileTracer.trace(%w[MemoryExtractionService])
      FileTracer.write_manifest(SUITE_NAME, traced)
      FileTracer.check_coverage(SUITE_NAME, PROMPT_SOURCE_FILES, traced)
    end

    result
  end

  def generate_cache_key
    input = {
      name: @test_case["name"],
      text: @test_case["text"],
      context: @test_case["context"],
      sender_name: @test_case["sender_name"],
      prompt_sha: prompt_sha
    }
    Digest::SHA256.hexdigest(input.to_json)[0..15]
  end

  def prompt_sha
    EvalCache.files_sha(PROMPT_SOURCE_FILES)
  end

  def evaluate_expectations(memories)
    failures = []
    (@test_case["expectations"] || []).each do |exp|
      case exp["type"]
      when "has_category"
        unless memories.any? { |m| m["category"] == exp["value"] }
          failures << { type: "has_category", error: "No memory with category '#{exp['value']}' found", expected: exp["value"], actual_categories: memories.map { |m| m["category"] } }
        end
      when "min_memories"
        unless memories.size >= exp["value"]
          failures << { type: "min_memories", error: "Expected >= #{exp['value']} memories, got #{memories.size}", expected: exp["value"], actual: memories.size }
        end
      when "max_memories"
        unless memories.size <= exp["value"]
          failures << { type: "max_memories", error: "Expected <= #{exp['value']} memories, got #{memories.size}", expected: exp["value"], actual: memories.size }
        end
      end
    end
    failures
  end
end
