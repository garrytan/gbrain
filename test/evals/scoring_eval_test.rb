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
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0)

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
      cache_enabled = ENV["EVAL_CACHE"] == "1"

      runner = ScoringEvalRunner.new(test_case, cache_enabled: cache_enabled)
      result = runner.run

      @@results << result.to_h

      if result.passed
        puts "\n    Score: #{result.score} (expected: #{result.expected_range})"
        puts "    Reasoning: #{result.reasoning&.truncate(100)}"
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:type]}: #{f[:error]}"
        end.join("\n")

        flunk <<~MSG
          Scoring eval '#{result.name}' failed:
          #{failure_messages}

          Score: #{result.score}
          Expected range: #{result.expected_range}
          Reasoning: #{result.reasoning&.truncate(200)}
        MSG
      end
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("scoring_#{timestamp}.json")

      summary = {
        timestamp: Time.current.iso8601,
        type: "scoring",
        prompt_sha: Digest::SHA256.hexdigest(AffinityScoreAgent::SYSTEM_PROMPT)[0..7],
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))
      puts "\n\nScoring eval results written to: #{results_file}"
      puts "   Passed: #{summary[:passed]}/#{summary[:total]}"
    end
  end
end
