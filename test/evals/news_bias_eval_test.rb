# frozen_string_literal: true

require "test_helper"
require_relative "news_bias_eval_runner"
require_relative "support/eval_cache"

# NewsBiasEvalTest tests the ArticleBiasAnalyzer against real articles
# from the dev database using real Haiku+Sonnet LLM calls.
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/news_bias_eval_test.rb 2>&1 | tee /tmp/news_bias_eval.txt &
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/news_bias_eval_test.rb -n /chronicle/ 2>&1 | tee /tmp/news_bias_eval.txt &
class NewsBiasEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 4).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "news bias eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run news bias evaluation tests (costs money - real Haiku+Sonnet calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)

      # Unstub for real LLM calls
      AnthropicAdapter.any_instance.unstub(:chat)
      LlmClient.any_instance.unstub(:chat)
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/news_bias")
    if Dir.exist?(cases_path)
      NewsBiasEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_news_bias_#{test_case['name']}"

        define_method(test_name) do
          run_news_bias_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no news bias eval cases found" do
        skip "No news bias eval cases found in test/evals/cases/news_bias/"
      end
    end

    private

    def run_news_bias_eval(test_case)
      puts "\n" + "=" * 70
      puts "[NEWS BIAS EVAL] #{test_case['name']}"
      puts "  ContentSource ID: #{test_case['content_source_id']}"
      puts "  Description: #{test_case['description']}"
      puts "=" * 70

      runner = NewsBiasEvalRunner.new(test_case)
      result = runner.run

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Bias: #{result.bias_score}, Quality: #{result.quality_score}"
        puts "  [VIOLATIONS] #{result.to_h[:violation_summary]}"
        puts "  [FIGURES] #{result.figure_sentiments&.length || 0} detected"
        puts "  [TOPICS] #{result.topic_tags&.join(', ')}"
        puts "  [TYPE] #{result.article_type}"
        puts "  [DURATION] #{result.to_h[:duration_ms]}ms"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:type]}: #{f[:error]}"
        end.join("\n")

        puts "  [FAIL] Bias: #{result.bias_score}, Quality: #{result.quality_score}"
        puts "  [VIOLATIONS] #{result.to_h[:violation_summary]}"
        puts "  [FIGURES] #{result.figure_sentiments&.length || 0} detected"
        puts "  [TOPICS] #{result.topic_tags&.join(', ')}"
        puts "  [DURATION] #{result.to_h[:duration_ms]}ms"
        puts "-" * 70

        flunk <<~MSG
          News bias eval '#{result.name}' failed:
          #{failure_messages}

          Bias score: #{result.bias_score}
          Quality score: #{result.quality_score}
          Violations: #{result.to_h[:violation_summary]}
          Article type: #{result.article_type}
        MSG
      end
    end
  end
end
