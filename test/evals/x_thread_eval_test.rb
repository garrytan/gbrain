# frozen_string_literal: true

require "test_helper"
require_relative "x_thread_eval_runner"

class XThreadEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 3).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run eval tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
      # Unstub Anthropic for real LLM calls
      AnthropicAdapter.any_instance.unstub(:chat)
      # Unstub Grok for real search (if EVAL_GROK=1, otherwise leave stubbed)
      unless ENV["EVAL_GROK"] == "1"
        GrokSearchService.any_instance.stubs(:x_search).returns([])
      end
    end

    # Dynamically define tests from YAML cases
    cases_path = Rails.root.join("test/evals/cases/x_threads")
    if Dir.exist?(cases_path)
      XThreadEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_x_thread_#{test_case["name"]}"

        define_method(test_name) do
          run_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no eval cases found" do
        skip "No eval cases in test/evals/cases/x_threads/. Create YAML test cases."
      end
    end

    private

    def run_eval(test_case)
      puts "\n" + "=" * 70
      puts "[X THREAD EVAL] #{test_case["name"]}"
      puts "=" * 70
      puts "  Fixture: #{test_case["fixture_name"]}"
      puts "  Description: #{test_case["description"]&.strip}" if test_case["description"]

      runner = XThreadEvalRunner.new(test_case, cache_enabled: EvalCache.enabled?)
      start_time = Time.current

      result = runner.run
      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        if result.judge_scores
          puts "  Scores: #{format_judge_scores(result.judge_scores)}"
        end
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map { |f| "  - #{f[:type]}: #{f[:error]}" }.join("\n")
        puts "  [FAIL] Completed in #{elapsed}s"
        if result.judge_scores
          puts "  Scores: #{format_judge_scores(result.judge_scores)}"
        end
        puts "-" * 70

        flunk <<~MSG
          Eval '#{result.name}' failed:
          #{failure_messages}
        MSG
      end
    end

    def format_judge_scores(scores)
      return "none" unless scores.is_a?(Hash)
      scores.map { |k, v| "#{k}=#{v.is_a?(Numeric) ? v.round(2) : v}" }.join(" ")
    end
  end
end
