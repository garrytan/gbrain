# frozen_string_literal: true

require "test_helper"
require_relative "story_clustering_eval_runner"
require_relative "support/eval_cache"

# StoryClusteringEvalTest tests the StoryClusteringService's output quality
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 bin/test-lane --eval test/evals/story_clustering_eval_test.rb
#   PROMPT_EVAL=1 bin/test-lane --eval test/evals/story_clustering_eval_test.rb -n /basic_clustering/
class StoryClusteringEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  # Clustering uses Sonnet (fast, cheap). 5 workers matches 5 cases.
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 5).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  # Skip all tests unless PROMPT_EVAL is set
  unless ENV["PROMPT_EVAL"] == "1"
    test "story_clustering eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run story clustering evaluation tests (costs money - real API calls)"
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
    cases_path = Rails.root.join("test/evals/cases/story_clustering")
    if Dir.exist?(cases_path)
      StoryClusteringEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_story_clustering_#{test_case['name']}"

        define_method(test_name) do
          run_story_clustering_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no story_clustering eval cases found" do
        skip "No story_clustering eval cases found. Create YAML test cases to run evaluations."
      end
    end

    private

    def run_story_clustering_eval(test_case)
      puts "\n" + "=" * 70
      puts "[STORY CLUSTERING EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Posts: #{(test_case['posts'] || []).length}"
      puts "  Admin stories: #{(test_case['admin_stories'] || []).length}"
      puts "  LLM Calls: ~1 (clustering) + 1 (judge if quality_check)"

      runner = StoryClusteringEvalRunner.new(test_case)
      start_time = Time.current

      result = runner.run

      elapsed = (Time.current - start_time).round(1)
      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Stories: #{result.stories&.map(&:title)&.join(', ')}"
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
          Story clustering eval '#{result.name}' failed:
          #{failure_messages}

          Stories: #{result.stories&.map(&:title)&.join(', ')}
          Judge scores: #{format_judge_scores(result.judge_scores)}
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
      results_file = results_dir.join("story_clustering_#{timestamp}.json")

      prompt_source = File.read(Rails.root.join("app/services/story_clustering_service.rb"))
      prompt_sha = Digest::SHA256.hexdigest(prompt_source)[0..7]

      estimated_llm_calls = @@results.count  # 1 clustering call per case
      judge_tests = @@results.count { |r| r[:judge_scores].present? }
      estimated_llm_calls += judge_tests

      summary = {
        timestamp: Time.current.iso8601,
        type: "story_clustering",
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
      puts "[STORY CLUSTERING EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  Estimated LLM API calls: ~#{estimated_llm_calls}"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts "=" * 70
    end
  end
end
