# frozen_string_literal: true

require "test_helper"
require_relative "outreach_email_eval_runner"

# OutreachEmailEvalTest tests the OutreachEmailGenerator output quality
# across all outreach steps (step_1, step_2, step_3, ..., accept, reject, reply).
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/outreach_email_eval_test.rb 2>&1 | tee /tmp/outreach_eval.txt &
class OutreachEmailEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "outreach email eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run outreach email evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
      AnthropicAdapter.any_instance.unstub(:chat)
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/outreach_email")
    if Dir.exist?(cases_path)
      OutreachEmailEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_outreach_email_#{test_case['name']}"

        define_method(test_name) do
          run_outreach_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no outreach email eval cases found" do
        skip "No eval cases found in test/evals/cases/outreach_email/. Create YAML test cases."
      end
    end

    private

    def run_outreach_eval(test_case)
      cache_enabled = EvalCache.enabled?
      has_quality_check = (test_case["expectations"] || []).any? { |e| e["type"] == "quality_check" }

      puts "\n" + "=" * 70
      puts "[OUTREACH EVAL] #{test_case['name']} (#{test_case['step']})"
      puts "=" * 70
      puts "  Description: #{test_case['description']&.strip}" if test_case["description"]
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"
      puts "  LLM Calls: #{has_quality_check ? '~2 (generator + judge)' : '~1 (generator only)'}"

      runner = OutreachEmailEvalRunner.new(test_case, cache_enabled: cache_enabled)

      puts "  Running outreach email generation..."
      start_time = Time.current

      result = runner.run

      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Subject: #{result.subject}"
        puts "  Word count: #{result.word_count}"
        puts "  Body preview: #{result.body&.truncate(150)}"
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
          Outreach email eval '#{result.name}' failed:
          #{failure_messages}

          Subject: #{result.subject}
          Word count: #{result.word_count}
          Body: #{result.body&.truncate(500)}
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
      results_file = results_dir.join("outreach_email_#{timestamp}.json")

      generator_calls = @@results.count
      judge_calls = @@results.count { |r| r[:judge_scores].present? }
      total_llm_calls = generator_calls + judge_calls

      summary = {
        timestamp: Time.current.iso8601,
        type: "outreach_email",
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
      puts "[OUTREACH EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  LLM API calls: #{total_llm_calls} (#{generator_calls} generator + #{judge_calls} judge)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts ""
      puts "  NOTE: Outreach email evals use Sonnet for generation + judge."
      puts "  Cost is ~$0.02-0.05 per test case."
      puts "=" * 70
    end
  end
end
