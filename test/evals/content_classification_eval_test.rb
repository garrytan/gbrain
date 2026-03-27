# frozen_string_literal: true

require "test_helper"
require_relative "content_classification_eval_runner"
require_relative "support/eval_cache"

# ContentClassificationEvalTest tests the ArticleContentClassifier against
# real ContentSource records in the dev database.
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/content_classification_eval_test.rb 2>&1 | tee /tmp/content_class_eval.txt &
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/content_classification_eval_test.rb -n /48hills/ 2>&1 | tee /tmp/content_class_eval.txt &
class ContentClassificationEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "content classification eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run content classification evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)

      # Unstub AnthropicAdapter for real LLM calls
      AnthropicAdapter.any_instance.unstub(:chat)
      LlmClient.any_instance.unstub(:chat)
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/content_classification")
    if Dir.exist?(cases_path)
      ContentClassificationEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_content_classification_#{test_case['name']}"

        define_method(test_name) do
          run_content_classification_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no content classification eval cases found" do
        skip "No content classification eval cases found in test/evals/cases/content_classification/"
      end
    end

    private

    def run_content_classification_eval(test_case)
      puts "\n" + "=" * 70
      puts "[CONTENT CLASSIFICATION EVAL] #{test_case['name']}"
      puts "  ContentSource ID: #{test_case['content_source_id']}"
      puts "  Expected: #{test_case['expected_content_type']}"
      puts "=" * 70

      runner = ContentClassificationEvalRunner.new(test_case)
      result = runner.run

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Type: #{result.content_type} (#{result.confidence}, signal: #{result.reason})"
        puts "  [REASONING] #{result.reasoning&.truncate(150)}"
        puts "  [DURATION] #{result.to_h[:duration_ms]}ms"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:type]}: #{f[:error]}"
        end.join("\n")

        puts "  [FAIL] Type: #{result.content_type} (#{result.confidence}, signal: #{result.reason})"
        puts "  [REASONING] #{result.reasoning&.truncate(150)}"
        puts "  [DURATION] #{result.to_h[:duration_ms]}ms"
        puts "-" * 70

        flunk <<~MSG
          Content classification eval '#{result.name}' failed:
          #{failure_messages}

          Type: #{result.content_type}
          Confidence: #{result.confidence}
          Signal: #{result.reason}
          Reasoning: #{result.reasoning&.truncate(200)}
        MSG
      end
    end
  end
end
