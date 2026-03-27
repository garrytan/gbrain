# frozen_string_literal: true

require "test_helper"
require_relative "media_selection_eval_runner"
require_relative "support/eval_cache"

# MediaSelectionEvalTest runs LLM-based evaluations of image selection
# Run with: PROMPT_EVAL=1 bin/rails test test/evals/media_selection_eval_test.rb
class MediaSelectionEvalTest < ActiveSupport::TestCase
  # LLM evals are I/O bound (waiting on API), so parallelize aggressively
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  def setup
    skip "PROMPT_EVAL not set" unless ENV["PROMPT_EVAL"]
    @@config_printed ||= (EvalCache.print_config_banner; true)
    @verbose = ENV["EVAL_VERBOSE"].present?
  end

  # Dynamically generate test methods for each eval case
  MediaSelectionEvalRunner.load_all_cases.each do |test_case|
    test_name = "test_media_selection_#{test_case['name']}"

    define_method(test_name) do
      skip "PROMPT_EVAL not set" unless ENV["PROMPT_EVAL"]

      puts "\n" + "=" * 60
      puts "[MediaSelectionEval] Running: #{test_case['name']}"
      puts test_case["description"].to_s.lines.map { |l| "  #{l}" }.join
      puts "=" * 60

      runner = MediaSelectionEvalRunner.new(test_case)
      result = runner.run

      if @verbose || !result.passed
        puts "\n[Result] #{result.passed ? 'PASSED' : 'FAILED'}"
        puts "  Selected: #{result.selected_images.length} images"
        puts "  Clean content: #{result.clean_content_length} chars"
        puts "  Duration: #{result.duration.round(2)}s"

        unless result.passed
          puts "\n[Failures]:"
          result.failures.each { |f| puts "  - #{f[:type]}: #{f[:error]}" }
        end
      end

      assert result.passed, result.failure_message
    end
  end
end
