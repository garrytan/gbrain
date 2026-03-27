# frozen_string_literal: true

require "test_helper"
require_relative "applicant_affinity_eval_runner"

# ApplicantAffinityEvalTest tests the ApplicantAffinityScorer
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/applicant_affinity_eval_test.rb 2>&1 | tee /tmp/affinity_eval.txt &
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/applicant_affinity_eval_test.rb
class ApplicantAffinityEvalTest < ActiveSupport::TestCase
  # Force immediate output (no buffering) so progress is visible in real-time
  $stdout.sync = true

  # LLM evals are I/O bound (waiting on API), so parallelize aggressively
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "applicant affinity eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run applicant affinity evaluation tests (costs money - real API calls)"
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

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/applicant_affinity")
    if Dir.exist?(cases_path)
      ApplicantAffinityEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_applicant_affinity_#{test_case['name']}"

        define_method(test_name) do
          run_affinity_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no applicant affinity eval cases found" do
        skip "No eval cases found in test/evals/cases/applicant_affinity/. Create YAML test cases."
      end
    end

    private

    def run_affinity_eval(test_case)
      EvalCache.maybe_clear!
      cache_enabled = EvalCache.enabled?
      has_quality_check = (test_case["expectations"] || []).any? { |e| e["type"] == "quality_check" }

      # Visual separator for test start
      puts "\n" + "=" * 70
      puts "[AFFINITY EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Description: #{test_case['description']&.strip}" if test_case["description"]
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"
      puts "  LLM Calls: #{has_quality_check ? '~2 (scorer + judge)' : '~1 (scorer only)'}"

      runner = ApplicantAffinityEvalRunner.new(test_case, cache_enabled: cache_enabled)

      puts "  Running affinity scoring..."
      start_time = Time.current

      result = runner.run

      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      expected_display = format_expected_range(result.expected_range)

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Score: #{result.score} (expected: #{expected_display})"
        puts "  Reasoning: #{result.reasoning&.truncate(120)}"
        puts "  Flags: #{format_flags(result.flags)}" if result.flags&.any?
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
          Affinity eval '#{result.name}' failed:
          #{failure_messages}

          Score: #{result.score} (expected: #{expected_display})
          Reasoning: #{result.reasoning&.truncate(300)}
          Flags: #{format_flags(result.flags)}
          Judge scores: #{format_judge_scores(result.judge_scores)}
        MSG
      end
    end

    def format_expected_range(range)
      return "any" if range.nil? || range.empty?
      case range[:type]
      when "positive" then ">= #{range[:min]} (positive)"
      when "negative" then "<= #{range[:max]} (negative)"
      when "neutral" then "+/- #{range[:max]} (neutral)"
      else
        if range[:min] && range[:max] then "[#{range[:min]}..#{range[:max]}]"
        elsif range[:min] then ">= #{range[:min]}"
        elsif range[:max] then "<= #{range[:max]}"
        else "any"
        end
      end
    end

    def format_judge_scores(scores)
      return "none" if scores.nil? || scores.empty?
      scores.map { |k, v| "#{k}=#{v.is_a?(Float) ? v.round(2) : v}" }.join(", ")
    end

    def format_flags(flags)
      return "none" if flags.nil? || flags.empty?
      flags.map { |f|
        f = f.is_a?(Hash) ? f : {}
        cat = f[:category] || f["category"]
        sev = f[:severity] || f["severity"]
        "[#{sev}] #{cat}"
      }.join(", ")
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("applicant_affinity_#{timestamp}.json")

      # Each affinity eval = 1 scorer call + optional judge call
      scorer_calls = @@results.count
      judge_calls = @@results.count { |r| r[:judge_scores].present? }
      total_llm_calls = scorer_calls + judge_calls

      summary = {
        timestamp: Time.current.iso8601,
        type: "applicant_affinity",
        prompt_sha: Digest::SHA256.hexdigest(ApplicantAffinityScorer::SYSTEM_PROMPT)[0..7],
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        llm_calls: total_llm_calls,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))

      puts "\n" + "=" * 70
      puts "[AFFINITY EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  LLM API calls: #{total_llm_calls} (#{scorer_calls} scorer + #{judge_calls} judge)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Prompt SHA: #{summary[:prompt_sha]}"
      puts "  Results: #{results_file}"
      puts ""
      puts "  NOTE: Affinity evals use Sonnet for scoring + judge."
      puts "  Cost is ~$0.01-0.03 per test case."
      puts "=" * 70
    end
  end
end
