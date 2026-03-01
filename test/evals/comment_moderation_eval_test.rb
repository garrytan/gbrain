# frozen_string_literal: true

require "test_helper"
require_relative "comment_moderation_eval_runner"
require_relative "support/eval_cache"

# CommentModerationEvalTest tests the CommentModerationService scoring accuracy
# Gated by PROMPT_EVAL=1 to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/comment_moderation_eval_test.rb
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/comment_moderation_eval_test.rb -n /spam/
class CommentModerationEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  unless ENV["PROMPT_EVAL"] == "1"
    test "comment moderation eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run comment moderation evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
    end

    cases_path = Rails.root.join("test/evals/cases/comment_moderation")
    if Dir.exist?(cases_path)
      CommentModerationEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_moderation_#{test_case['name']}"

        define_method(test_name) do
          run_moderation_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no comment moderation eval cases found" do
        skip "No cases found in test/evals/cases/comment_moderation/"
      end
    end

    private

    def run_moderation_eval(test_case)
      puts "\n" + "=" * 70
      puts "[COMMENT MODERATION EVAL] #{test_case['name']}"
      puts "=" * 70

      runner = CommentModerationEvalRunner.new(test_case)
      result = runner.run

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Score: #{result.score}/100"
      else
        puts "  [FAIL] Score: #{result.score}/100"
        result.failures.each { |f| puts "    - #{f}" }
      end
      puts "  Reasoning: #{result.reasoning}"
      puts "  Duration: #{result.to_h[:duration_ms]}ms"

      assert result.passed, "Moderation eval '#{test_case['name']}' failed: #{result.failures.join('; ')}"
    end
  end
end
