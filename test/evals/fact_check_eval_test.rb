# frozen_string_literal: true

require "test_helper"
require_relative "fact_check_eval_runner"

# FactCheckEvalTest tests the FactCheckService pipeline's output quality.
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs.
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/fact_check_eval_test.rb 2>&1 | tee /tmp/fact_check_eval.txt &
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/test-lane --eval test/evals/fact_check_eval_test.rb
#   PROMPT_EVAL=1 bin/test-lane --eval test/evals/fact_check_eval_test.rb -n /known_factual_error/
class FactCheckEvalTest < ActiveSupport::TestCase
  # Force immediate output (no buffering) so progress is visible in real-time
  $stdout.sync = true

  # Fact-check evals are I/O bound (waiting on Opus API), so parallelize aggressively
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "fact check eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run fact-check evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
      # Unstub Anthropic for real LLM calls
      AnthropicAdapter.any_instance.unstub(:chat)
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/fact_check")
    if Dir.exist?(cases_path)
      FactCheckEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_fact_check_#{test_case['category']}_#{test_case['name']}"

        define_method(test_name) do
          run_fact_check_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no fact check eval cases found" do
        skip "No eval cases found in test/evals/cases/fact_check/. Create YAML test cases."
      end
    end

    private

    def run_fact_check_eval(test_case)
      cache_enabled = EvalCache.enabled?
      has_quality_check = (test_case["expectations"] || []).any? { |e| e["type"] == "quality_check" }

      puts "\n" + "=" * 70
      puts "[FACT CHECK EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Category: #{test_case['category']}"
      puts "  Mode: #{test_case['mode'] || 'editor'}"
      puts "  Description: #{test_case['description']&.lines&.first&.strip}" if test_case["description"]
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"
      puts "  LLM Calls: #{has_quality_check ? '~4 (2× Opus + Haiku + Sonnet judge)' : '~3 (2× Opus + Haiku)'}"

      runner = FactCheckEvalRunner.new(test_case, cache_enabled: cache_enabled)

      puts "  Running fact-check pipeline..."
      start_time = Time.current

      result = runner.run

      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Items: #{result.items&.size} (#{result.summary})"
        puts "  Judge scores: #{format_judge_scores(result.judge_scores)}" if result.judge_scores
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          if f[:type] == :quality_check
            "  - #{f[:criterion]}: scored #{f[:score]} (threshold: #{f[:threshold]})"
          else
            "  - #{f[:type]}: #{f[:error]}"
          end
        end.join("\n")

        puts "  [FAIL] Completed in #{elapsed}s"
        puts "-" * 70

        flunk <<~MSG
          Fact-check eval '#{result.name}' failed:
          #{failure_messages}

          Items: #{result.items&.size}
          Summary: #{result.summary}
          Judge scores: #{format_judge_scores(result.judge_scores)}
        MSG
      end
    end

    def format_judge_scores(scores)
      return "none" if scores.nil? || scores.empty?
      scores.map { |k, v| "#{k}=#{v.is_a?(Float) ? v.round(2) : v}" }.join(", ")
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("fact_check_#{timestamp}.json")

      prompt_source = PROMPT_SOURCE_FILES_FOR_SHA.map { |f|
        File.read(Rails.root.join(f)) rescue ""
      }.join
      prompt_sha = Digest::SHA256.hexdigest(prompt_source)[0..7]

      # Each case: 2 Opus + 1 Haiku = 3 service calls; quality_check cases add 1 Sonnet judge
      service_calls = @@results.count * 3
      judge_calls = @@results.count { |r| r[:judge_scores].present? }
      total_llm_calls = service_calls + judge_calls

      summary = {
        timestamp: Time.current.iso8601,
        type: "fact_check",
        prompt_sha: prompt_sha,
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        llm_calls: total_llm_calls,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))

      puts "\n" + "=" * 70
      puts "[FACT CHECK EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  LLM API calls: #{total_llm_calls} (#{service_calls} service + #{judge_calls} judge)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Prompt SHA: #{summary[:prompt_sha]}"
      puts "  Results: #{results_file}"
      puts ""
      puts "  NOTE: Fact-check evals use 2× Opus + 1× Haiku for generation + Sonnet for judge."
      puts "  Cost is ~$0.50-1.00 per test case."
      puts "=" * 70
    end

    PROMPT_SOURCE_FILES_FOR_SHA = FactCheckEvalRunner::PROMPT_SOURCE_FILES
  end
end
