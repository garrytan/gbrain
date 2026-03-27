# frozen_string_literal: true

require "test_helper"
require_relative "classification_eval_runner"
require_relative "support/eval_cache"

# ClassificationEvalTest tests the XPostClassifierService's channel assignment
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/classification_eval_test.rb 2>&1 | tee /tmp/classification_eval.txt &
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/classification_eval_test.rb -n /techno/ 2>&1 | tee /tmp/classification_eval.txt &
class ClassificationEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "classification eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run classification evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/classification")
    if Dir.exist?(cases_path)
      ClassificationEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_classification_#{test_case['name']}"

        define_method(test_name) do
          run_classification_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no classification eval cases found" do
        skip "No classification eval cases found in test/evals/cases/classification/"
      end
    end

    private

    def run_classification_eval(test_case)
      puts "\n" + "=" * 70
      puts "[CLASSIFICATION EVAL] #{test_case['name']}"
      puts "=" * 70

      runner = ClassificationEvalRunner.new(test_case)
      result = runner.run

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Channel: #{result.channel} (confidence: #{result.confidence})"
        puts "  [REASONING] #{result.reasoning&.truncate(150)}"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:type]}: #{f[:error]}"
        end.join("\n")

        puts "  [FAIL] Channel: #{result.channel} (confidence: #{result.confidence})"
        puts "  [REASONING] #{result.reasoning&.truncate(150)}"
        puts "-" * 70

        flunk <<~MSG
          Classification eval '#{result.name}' failed:
          #{failure_messages}

          Channel: #{result.channel}
          Confidence: #{result.confidence}
          Reasoning: #{result.reasoning&.truncate(200)}
        MSG
      end
    end
  end
end
