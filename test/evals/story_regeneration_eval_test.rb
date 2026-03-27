# frozen_string_literal: true

require "test_helper"
require_relative "story_regeneration_eval_runner"
require_relative "support/eval_cache"

# StoryRegenerationEvalTest tests the StoryRegenerationService's commentary quality
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/story_regeneration_eval_test.rb
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/story_regeneration_eval_test.rb -n /housing_crisis/
class StoryRegenerationEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  # Opus regeneration is slow — keep parallelism low
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 3).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  # Skip all tests unless PROMPT_EVAL is set
  unless ENV["PROMPT_EVAL"] == "1"
    test "story_regeneration eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run story regeneration evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/story_regeneration")
    if Dir.exist?(cases_path)
      StoryRegenerationEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_story_regeneration_#{test_case['name']}"

        define_method(test_name) do
          run_story_regeneration_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no story_regeneration eval cases found" do
        skip "No story_regeneration eval cases found. Create YAML test cases to run evaluations."
      end
    end

    private

    def run_story_regeneration_eval(test_case)
      puts "\n" + "=" * 70
      puts "[STORY REGEN EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Posts: #{(test_case['posts'] || []).length}"
      puts "  LLM Calls: ~1 (Opus regen) + 1 (Sonnet judge)"

      runner = StoryRegenerationEvalRunner.new(test_case)
      start_time = Time.current

      result = runner.run

      elapsed = (Time.current - start_time).round(1)
      @@results << result.to_h

      puts "  Title: #{result.story&.title}"
      puts "  TLDR: #{result.story&.tldr&.truncate(100)}"
      puts ""
      result.commentaries.each do |c|
        puts "  [#{c[:title]&.truncate(40)}]"
        puts "    #{c[:commentary]&.truncate(200)}"
        puts ""
      end

      if result.judge_critique
        puts "  [CRITIQUE] #{result.judge_critique}"
      end

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Judge scores: #{format_judge_scores(result.judge_scores)}" if result.judge_scores
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          if f[:type] == :quality_check
            "  - #{f[:criterion]}: scored #{f[:score]} (threshold: #{f[:threshold]})"
          else
            "  - #{f[:type]}: #{f[:error]}"
          end
        end.join("\n")

        puts "  [FAIL] Completed in #{elapsed}s"
        puts "-" * 70

        flunk <<~MSG
          Story regeneration eval '#{result.name}' failed:
          #{failure_messages}

          Title: #{result.story&.title}
          Judge scores: #{format_judge_scores(result.judge_scores)}
          Critique: #{result.judge_critique}
        MSG
      end
    end

    def format_judge_scores(scores)
      return "none" if scores.nil? || scores.empty?
      scores.map { |k, v| "#{k}=#{v.is_a?(Float) ? v.round(2) : v}" }.join(", ")
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("story_regeneration_#{timestamp}.json")

      prompt_source = File.read(Rails.root.join("app/services/story_regeneration_service.rb"))
      prompt_sha = Digest::SHA256.hexdigest(prompt_source)[0..7]

      estimated_llm_calls = @@results.count * 2 # 1 Opus regen + 1 Sonnet judge per case

      summary = {
        timestamp: Time.current.iso8601,
        type: "story_regeneration",
        prompt_sha: prompt_sha,
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        estimated_llm_calls: estimated_llm_calls,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))
      puts "\n" + "=" * 70
      puts "[STORY REGEN EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  Prompt SHA: #{prompt_sha}"
      puts "  Estimated LLM API calls: ~#{estimated_llm_calls}"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts "=" * 70
    end
  end
end
