# frozen_string_literal: true

require "test_helper"
require_relative "commentary_eval_runner"
require_relative "support/eval_cache"

# CommentaryEvalTest tests the ArticleCommentaryAnalyzer against real articles
# from the dev database using real Haiku+Sonnet LLM calls.
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/commentary_eval_test.rb 2>&1 | tee /tmp/commentary_eval.txt &
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/commentary_eval_test.rb -n /48hills/ 2>&1 | tee /tmp/commentary_eval.txt &
class CommentaryEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 4).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "commentary eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run commentary evaluation tests (costs money - real Haiku+Sonnet calls)"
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
    cases_path = Rails.root.join("test/evals/cases/commentary")
    if Dir.exist?(cases_path)
      CommentaryEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_commentary_#{test_case['name']}"

        define_method(test_name) do
          run_commentary_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no commentary eval cases found" do
        skip "No commentary eval cases found in test/evals/cases/commentary/"
      end
    end

    private

    def run_commentary_eval(test_case)
      puts "\n" + "=" * 70
      puts "[COMMENTARY EVAL] #{test_case['name']}"
      puts "  ContentSource ID: #{test_case['content_source_id']}"
      puts "  Description: #{test_case['description']}"
      puts "=" * 70

      runner = CommentaryEvalRunner.new(test_case)
      result = runner.run

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Quality: #{result.quality_score}"
        puts "  [VIOLATIONS] #{result.to_h[:violation_summary]}"
        puts "  [FIGURES] #{result.figure_sentiments&.length || 0} detected"
        puts "  [TOPICS] #{result.topic_tags&.join(', ')}"
        puts "  [BELIEFS] #{result.implied_beliefs&.length || 0} implied beliefs"
        puts "  [CONCERNS] #{result.key_concerns&.join(', ')}"
        puts "  [DURATION] #{result.to_h[:duration_ms]}ms"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:type]}: #{f[:error]}"
        end.join("\n")

        puts "  [FAIL] Quality: #{result.quality_score}"
        puts "  [VIOLATIONS] #{result.to_h[:violation_summary]}"
        puts "  [FIGURES] #{result.figure_sentiments&.length || 0} detected"
        puts "  [BELIEFS] #{result.implied_beliefs&.length || 0} implied beliefs"
        puts "  [DURATION] #{result.to_h[:duration_ms]}ms"
        puts "-" * 70

        flunk <<~MSG
          Commentary eval '#{result.name}' failed:
          #{failure_messages}

          Quality score: #{result.quality_score}
          Violations: #{result.to_h[:violation_summary]}
          Key concerns: #{result.key_concerns&.join(', ')}
        MSG
      end
    end
  end
end
