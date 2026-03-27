# frozen_string_literal: true

require "test_helper"
require_relative "scoring_eval_runner"

# ScoringEvalTest tests the AffinityScoreAgent's scoring behavior
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 bin/rails test test/evals/scoring_eval_test.rb
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/scoring_eval_test.rb
class ScoringEvalTest < ActiveSupport::TestCase
  # Force immediate output (no buffering) so progress is visible in real-time
  $stdout.sync = true

  # LLM evals are I/O bound (waiting on API), so parallelize aggressively
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  # Skip all tests unless PROMPT_EVAL is set
  unless ENV["PROMPT_EVAL"] == "1"
    test "scoring eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run scoring evaluation tests (costs money - real API calls)"
    end
  else
    # Class-level state for result aggregation
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
    end

    teardown do
      # Write results after all tests complete
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/scoring")
    if Dir.exist?(cases_path)
      ScoringEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_scoring_#{test_case['name']}"

        define_method(test_name) do
          run_scoring_eval(test_case)
        end
      end
    end

    # Fallback test if no cases exist yet
    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no scoring eval cases found" do
        skip "No scoring eval cases found in test/evals/cases/scoring/. Create YAML test cases to run evaluations."
      end
    end

    private

    def run_scoring_eval(test_case)
      cache_enabled = EvalCache.enabled?

      # Visual separator for test start
      puts "\n" + "=" * 70
      puts "[SCORING EVAL] #{test_case['name']}"
      puts "=" * 70

      runner = ScoringEvalRunner.new(test_case, cache_enabled: cache_enabled)
      result = runner.run

      @@results << result.to_h

      # Format expected range for display
      expected_display = format_expected_range(result.expected_range)

      if result.passed
        puts "  [PASS] Score: #{result.score} (expected: #{expected_display})"
        puts "  [REASONING] #{result.reasoning&.truncate(100)}"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:type]}: #{f[:error]}"
        end.join("\n")

        puts "  [FAIL] Score: #{result.score} (expected: #{expected_display})"
        puts "-" * 70

        flunk <<~MSG
          Scoring eval '#{result.name}' failed:
          #{failure_messages}

          Score: #{result.score}
          Expected range: #{expected_display}
          Reasoning: #{result.reasoning&.truncate(200)}
        MSG
      end
    end

    def format_expected_range(range)
      return "any" if range.nil? || range.empty?
      case range[:type]
      when "positive"
        ">= #{range[:min]} (positive)"
      when "negative"
        "<= #{range[:max]} (negative)"
      when "neutral"
        "+/- #{range[:max]} (neutral)"
      else
        if range[:min] && range[:max]
          "[#{range[:min]}..#{range[:max]}]"
        elsif range[:min]
          ">= #{range[:min]}"
        elsif range[:max]
          "<= #{range[:max]}"
        else
          "any"
        end
      end
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("scoring_#{timestamp}.json")

      # Each scoring eval = 1 LLM call (cheap, uses Haiku)
      total_llm_calls = @@results.count

      summary = {
        timestamp: Time.current.iso8601,
        type: "scoring",
        prompt_sha: Digest::SHA256.hexdigest(AffinityScoreAgent::SYSTEM_PROMPT)[0..7],
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        total_llm_calls: total_llm_calls,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))
      puts "\n" + "=" * 70
      puts "[SCORING EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  Total LLM API calls: #{total_llm_calls} (uses Haiku, cheap)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts "=" * 70
    end
  end
end
