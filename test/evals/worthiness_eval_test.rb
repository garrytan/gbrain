# frozen_string_literal: true

require "test_helper"
require_relative "worthiness_eval_runner"
require_relative "support/eval_cache"

# WorthinessEvalTest tests the PostWorthinessEvaluator's decision-making
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/worthiness_eval_test.rb 2>&1 | tee /tmp/worthiness_eval.txt &
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/worthiness_eval_test.rb -n /techno/ 2>&1 | tee /tmp/worthiness_eval.txt &
class WorthinessEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "worthiness eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run worthiness evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/worthiness")
    if Dir.exist?(cases_path)
      WorthinessEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_worthiness_#{test_case['name']}"

        define_method(test_name) do
          run_worthiness_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no worthiness eval cases found" do
        skip "No worthiness eval cases found in test/evals/cases/worthiness/"
      end
    end

    private

    def run_worthiness_eval(test_case)
      puts "\n" + "=" * 70
      puts "[WORTHINESS EVAL] #{test_case['name']}"
      puts "=" * 70

      runner = WorthinessEvalRunner.new(test_case)
      result = runner.run

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Worthy: #{result.worthy}"
        puts "  [REASONING] #{result.reasoning&.truncate(150)}"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:type]}: #{f[:error]}"
        end.join("\n")

        puts "  [FAIL] Worthy: #{result.worthy}"
        puts "  [REASONING] #{result.reasoning&.truncate(150)}"
        puts "-" * 70

        flunk <<~MSG
          Worthiness eval '#{result.name}' failed:
          #{failure_messages}

          Worthy: #{result.worthy}
          Reasoning: #{result.reasoning&.truncate(200)}
        MSG
      end
    end
  end
end
