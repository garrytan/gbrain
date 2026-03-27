# frozen_string_literal: true

require "test_helper"
require_relative "fact_check_apply_eval_runner"

# FactCheckApplyEvalTest tests the apply pipeline (SafeTextPatcher + LlmTextPatcher)
# using pre-built fixture items. Much lighter than the full fact-check eval suite:
# ~1-3 Sonnet calls per case (vs ~4 Opus+Haiku+Sonnet for generation evals).
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/fact_check_apply_eval_test.rb 2>&1 | tee /tmp/apply_eval.txt &
#   PROMPT_EVAL=1 bin/test-lane --eval test/evals/fact_check_apply_eval_test.rb -n /apply_known_error/
class FactCheckApplyEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  # Lightweight — 3 cases × ~2 Sonnet calls each. No need for heavy parallelization.
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 3).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "fact check apply eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run fact-check apply evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      # Unstub Anthropic for real LLM calls (LlmTextPatcher uses Sonnet)
      AnthropicAdapter.any_instance.unstub(:chat)
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    cases_path = Rails.root.join("test/evals/cases/fact_check_apply")
    if Dir.exist?(cases_path)
      FactCheckApplyEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_apply_#{test_case['category']}_#{test_case['name']}"

        define_method(test_name) do
          run_apply_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no fact check apply eval cases found" do
        skip "No eval cases found in test/evals/cases/fact_check_apply/. Create YAML test cases."
      end
    end

    private

    def run_apply_eval(test_case)
      puts "\n" + "=" * 70
      puts "[APPLY EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Items: #{test_case['items']&.size || 0} fixture items"
      advisory_count = (test_case["items"] || []).count { |i| i["type"] == "advisory" }
      puts "  LLM Calls: ~#{advisory_count} Sonnet (advisory items) + judge"

      runner = FactCheckApplyEvalRunner.new(test_case)

      puts "  Running apply pipeline..."
      start_time = Time.current

      result = runner.run

      elapsed = (Time.current - start_time).round(1)
      @@results << result.to_h

      meta = result.apply_metadata || {}
      puts "  Phase 1: #{meta[:phase1_applied]} applied"
      puts "  LLM:     #{meta[:llm_applied]} applied"
      puts "  Body:    #{meta[:original_length]} → #{meta[:applied_length]} chars"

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
          Apply eval '#{result.name}' failed:
          #{failure_messages}

          Phase 1: #{meta[:phase1_applied]}, LLM: #{meta[:llm_applied]}
          Body: #{meta[:original_length]} → #{meta[:applied_length]} chars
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
      results_file = results_dir.join("fact_check_apply_#{timestamp}.json")

      prompt_source = FactCheckApplyEvalRunner::PROMPT_SOURCE_FILES.map { |f|
        File.read(Rails.root.join(f)) rescue ""
      }.join
      prompt_sha = Digest::SHA256.hexdigest(prompt_source)[0..7]

      # Advisory items = Sonnet calls, judge calls = cases with quality_check
      sonnet_calls = @@results.sum { |r| r.dig(:apply_metadata, :llm_applied) || 0 }
      judge_calls = @@results.count { |r| r[:judge_scores].present? }

      summary = {
        timestamp: Time.current.iso8601,
        type: "fact_check_apply",
        prompt_sha: prompt_sha,
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        llm_calls: sonnet_calls + judge_calls,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))

      puts "\n" + "=" * 70
      puts "[APPLY EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  LLM calls: #{sonnet_calls + judge_calls} (#{sonnet_calls} Sonnet edits + #{judge_calls} judge)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Prompt SHA: #{summary[:prompt_sha]}"
      puts "  Results: #{results_file}"
      puts ""
      puts "  NOTE: Apply evals use Sonnet for LLM edits + Sonnet judge."
      puts "  Cost is ~$0.05-0.15 per test case (much cheaper than generation evals)."
      puts "=" * 70
    end
  end
end
