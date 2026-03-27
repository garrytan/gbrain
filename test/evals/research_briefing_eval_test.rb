# frozen_string_literal: true

require "test_helper"
require_relative "research_briefing_eval_runner"

# ResearchBriefingEvalTest tests ResearchBriefingService output quality
# Gated by PROMPT_EVAL=1 to avoid accidental API costs
#
# Usage:
#   EVAL_VERBOSE=1 bin/test-lane --eval test/evals/research_briefing_eval_test.rb 2>&1 | tee /tmp/briefing_eval.txt &
#   EVAL_VERBOSE=1 bin/test-lane --eval test/evals/research_briefing_eval_test.rb -n /housing_policy/
class ResearchBriefingEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 4).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "research_briefing eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run research briefing evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
      # Unstub Anthropic for real LLM calls
      AnthropicAdapter.any_instance.unstub(:chat)
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    # Dynamically define tests from YAML cases
    cases_path = Rails.root.join("test/evals/cases/research_briefing")
    if Dir.exist?(cases_path)
      ResearchBriefingEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_research_briefing_#{test_case['name']}"

        define_method(test_name) do
          run_research_briefing_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no research_briefing eval cases found" do
        skip "No eval cases in test/evals/cases/research_briefing/"
      end
    end

    private

    def run_research_briefing_eval(test_case)
      cache_enabled = EvalCache.enabled?

      puts "\n" + "=" * 70
      puts "[RESEARCH BRIEFING EVAL] #{test_case['name']}"
      puts "=" * 70

      runner = ResearchBriefingEvalRunner.new(test_case, cache_enabled: cache_enabled)

      start_time = Time.current

      begin
        result = runner.run
      rescue ResearchBriefingEvalRunner::TestDataNotFound => e
        skip e.message
      end

      elapsed = (Time.current - start_time).round(1)
      @@results << result.to_h

      # Display briefing structure
      if result.briefing.present?
        sections = result.briefing["sections"] || []
        puts "  Briefing: #{sections.size} sections, " \
             "#{sections.sum { |s| (s["items"] || []).size }} items"
        sections.each do |s|
          puts "    - #{s['title']} (#{(s['items'] || []).size} items)"
        end
        if result.briefing["key_figures"].present?
          puts "  Key figures: #{result.briefing['key_figures'].map { |f| f['name'] }.join(', ')}"
        end
        if result.briefing["narrative_threads"].present?
          puts "  Narrative threads: #{result.briefing['narrative_threads'].size}"
        end
      end

      # Display judge scores
      if result.judge_scores&.any?
        puts "  Judge scores: #{format_judge_scores(result.judge_scores)}"
      end

      if result.passed
        puts "  [PASS] #{elapsed}s"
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

        puts "  [FAIL] #{elapsed}s"
        puts "-" * 70

        flunk <<~MSG
          Research briefing eval '#{result.name}' failed:
          #{failure_messages}
        MSG
      end
    end

    def format_judge_scores(scores)
      scores.map { |k, v| "#{k}=#{v}" }.join(" ")
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("research_briefing_#{timestamp}.json")

      summary = {
        timestamp: Time.current.iso8601,
        type: "research_briefing",
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))
      puts "\n" + "=" * 70
      puts "[RESEARCH BRIEFING EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts "=" * 70
    end
  end
end
