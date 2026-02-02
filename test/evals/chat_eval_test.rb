# frozen_string_literal: true

require "test_helper"
require_relative "chat_eval_runner"

# ChatEvalTest tests the chat agent (ChatResponderService) behavior
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 bin/rails test test/evals/chat_eval_test.rb
#   PROMPT_EVAL=1 bin/rails test test/evals/chat_eval_test.rb -n /tool_usage/
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/chat_eval_test.rb
#
# Related test files:
#   - scoring_eval_test.rb - tests AffinityScoreAgent
#   - post_generation_eval_test.rb - tests PostGenerationService
class ChatEvalTest < ActiveSupport::TestCase
  # Force immediate output (no buffering) so progress is visible in real-time
  $stdout.sync = true

  # LLM evals are I/O bound (waiting on API), so parallelize aggressively
  # threshold: 0 means always parallelize, workers: 8 for concurrent API calls
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0)

  # Skip all tests unless PROMPT_EVAL is set
  unless ENV["PROMPT_EVAL"] == "1"
    test "eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run prompt evaluation tests (costs money - real API calls)"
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
    # Exclude categories that have their own dedicated test files or use different runners
    EXCLUDED_CATEGORIES = %w[scoring post_generation media_selection].freeze

    cases_path = Rails.root.join("test/evals/cases")
    if Dir.exist?(cases_path)
      ChatEvalRunner.load_all_cases(cases_path).each do |test_case|
        # Skip categories that have their own dedicated test files
        next if EXCLUDED_CATEGORIES.include?(test_case["category"])

        test_name = "test_#{test_case['category']}_#{test_case['name']}"

        define_method(test_name) do
          run_eval_case(test_case)
        end
      end
    end

    # Fallback test if no cases exist yet
    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no eval cases found" do
        skip "No eval cases found in test/evals/cases/. Create YAML test cases to run evaluations."
      end
    end

    private

    def run_eval_case(test_case)
      cache_enabled = ENV["EVAL_CACHE"] == "1"

      # Visual separator for test start
      puts "\n" + "=" * 70
      puts "[CHAT EVAL] #{test_case['category']}/#{test_case['name']}"
      puts "=" * 70

      runner = ChatEvalRunner.new(test_case, cache_enabled: cache_enabled)
      result = runner.run

      @@results << result.to_h

      if result.passed
        puts "  [PASS] #{result.name} (#{format_duration(result.duration)}, #{result.llm_call_count} LLM calls)"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:type]}: #{f[:error]}"
        end.join("\n")

        # Show tool calls with their inputs
        tool_details = result.tool_calls.map do |tc|
          input_preview = tc[:input].to_s.truncate(100)
          "    - #{tc[:name]}: #{input_preview}"
        end.join("\n")

        puts "  [FAIL] #{result.name} (#{format_duration(result.duration)}, #{result.llm_call_count} LLM calls)"
        puts "-" * 70

        flunk <<~MSG
          Eval '#{result.name}' failed (#{format_duration(result.duration)}):
          #{failure_messages}

          Full response:
          #{result.response}

          Tool calls:
          #{tool_details}
        MSG
      end
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("#{timestamp}.json")

      # Aggregate by category
      by_category = @@results.group_by { |r| r[:category] }.transform_values do |cases|
        {
          passed: cases.count { |c| c[:passed] },
          total: cases.count
        }
      end

      # Count total LLM calls
      total_llm_calls = @@results.sum { |r| r[:llm_call_count] || 1 }

      summary = {
        timestamp: Time.current.iso8601,
        git_sha: git_sha,
        prompt_sha: prompt_sha,
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        total_llm_calls: total_llm_calls,
        by_category: by_category,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))
      puts "\n" + "=" * 70
      puts "[CHAT EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  Total LLM API calls: #{total_llm_calls}"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts "=" * 70
    end

    def git_sha
      `git rev-parse --short HEAD 2>/dev/null`.strip
    rescue
      "unknown"
    end

    def prompt_sha
      prompt_path = Rails.root.join("config/system_prompts/garry_agent.txt")
      return "no_prompt" unless File.exist?(prompt_path)
      Digest::SHA256.file(prompt_path).hexdigest[0..7]
    rescue
      "unknown"
    end

    def format_duration(seconds)
      if seconds >= 60
        mins = (seconds / 60).floor
        secs = (seconds % 60).round(1)
        "#{mins}m #{secs}s"
      elsif seconds >= 1
        "#{seconds.round(2)}s"
      else
        "#{(seconds * 1000).round}ms"
      end
    end
  end
end
