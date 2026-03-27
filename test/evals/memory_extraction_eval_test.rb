# frozen_string_literal: true

require "test_helper"
require_relative "memory_extraction_eval_runner"

# MemoryExtractionEvalTest tests the MemoryExtractionService's ability to
# extract behavioral signals (hostile/abusive) and civic memories from text.
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/memory_extraction_eval_test.rb
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/test-lane --eval test/evals/memory_extraction_eval_test.rb
class MemoryExtractionEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 4).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "memory extraction eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run memory extraction evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
      AnthropicAdapter.any_instance.unstub(:chat)
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    cases_path = Rails.root.join("test/evals/cases/memory_extraction")
    if Dir.exist?(cases_path)
      MemoryExtractionEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_memory_extraction_#{test_case['name']}"

        define_method(test_name) do
          run_extraction_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no memory extraction eval cases found" do
        skip "No eval cases found in test/evals/cases/memory_extraction/"
      end
    end

    private

    def run_extraction_eval(test_case)
      cache_enabled = EvalCache.enabled?

      puts "\n" + "=" * 70
      puts "[MEMORY EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Description: #{test_case['description']&.strip}" if test_case["description"]
      puts "  Text: #{test_case['text']&.truncate(80)}"
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"

      runner = MemoryExtractionEvalRunner.new(test_case, cache_enabled: cache_enabled)

      start_time = Time.current
      result = runner.run
      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] #{result.memories.size} memories in #{elapsed}s"
        puts "  Categories: #{result.memories.map { |m| m['category'] }.join(', ')}"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map { |f| "  - #{f[:type]}: #{f[:error]}" }.join("\n")
        puts "  [FAIL] #{elapsed}s"
        puts "-" * 70

        flunk <<~MSG
          Memory extraction eval '#{result.name}' failed:
          #{failure_messages}

          Memories extracted: #{result.memories.size}
          #{result.memories.map { |m| "  #{m['category']}: #{m['content']}" }.join("\n")}
        MSG
      end
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("memory_extraction_#{timestamp}.json")

      summary = {
        timestamp: Time.current.iso8601,
        type: "memory_extraction",
        prompt_sha: EvalCache.files_sha(MemoryExtractionEvalRunner::PROMPT_SOURCE_FILES),
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        llm_calls: @@results.count,
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))

      puts "\n" + "=" * 70
      puts "[MEMORY EXTRACTION EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  LLM API calls: #{summary[:llm_calls]} (Haiku)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts "  Cost: ~$0.001 per test case (Haiku)"
      puts "=" * 70
    end
  end
end
