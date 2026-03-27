# frozen_string_literal: true

require "test_helper"
require_relative "membership_gate_eval_runner"

# MembershipGateEvalTest tests the MembershipApplicationEvaluator's per-step Haiku gate
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/membership_gate_eval_test.rb 2>&1 | tee /tmp/gate_eval.txt &
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/membership_gate_eval_test.rb
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/membership_gate_eval_test.rb -n /yimby/ 2>&1 | tee /tmp/gate_eval.txt &
class MembershipGateEvalTest < ActiveSupport::TestCase
  # No DB needed — evaluate_step is a pure class method.
  # Keep transactional_tests ON (default) so parallel workers don't trigger
  # fixture truncation which deadlocks on FK constraints in dev data.

  # Force immediate output (no buffering) so progress is visible in real-time
  $stdout.sync = true

  # Haiku gate calls are fast (~2s). 8 workers keeps the API saturated.
  # Lane system (bin/test-lane) prevents cross-suite DB collisions.
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "membership gate eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run membership gate evaluation tests (costs money - real API calls)"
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
    cases_path = Rails.root.join("test/evals/cases/membership_gate")
    if Dir.exist?(cases_path)
      MembershipGateEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_membership_gate_#{test_case['name']}"

        define_method(test_name) do
          run_gate_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no membership gate eval cases found" do
        skip "No eval cases found in test/evals/cases/membership_gate/. Create YAML test cases."
      end
    end

    private

    def run_gate_eval(test_case)
      cache_enabled = EvalCache.enabled?
      has_quality_check = (test_case["expectations"] || []).any? { |e| e["type"] == "quality_check" }

      # Visual separator for test start
      puts "\n" + "=" * 70
      puts "[GATE EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Description: #{test_case['description']&.strip}" if test_case["description"]
      puts "  Step: #{test_case['step']}"
      puts "  Expected: pass=#{test_case['expected_pass']}, comment_type=#{test_case['expected_comment_type']}"
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"
      puts "  LLM Calls: #{has_quality_check ? '~2 (gate + judge)' : '~1 (gate only)'}"

      runner = MembershipGateEvalRunner.new(test_case, cache_enabled: cache_enabled)

      puts "  Running gate evaluation..."
      start_time = Time.current

      result = runner.run

      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Gate: pass=#{result.pass_result}, comment=\"#{result.comment}\", question=\"#{result.question}\""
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
          Gate eval '#{result.name}' failed:
          #{failure_messages}

          Gate output: pass=#{result.pass_result}, comment="#{result.comment}", question="#{result.question}"
          Expected: pass=#{result.expected_pass}, comment_type=#{result.expected_comment_type}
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
      results_file = results_dir.join("membership_gate_#{timestamp}.json")

      # Each gate eval = 1 Haiku call + optional Sonnet judge call
      gate_calls = @@results.count
      judge_calls = @@results.count { |r| r[:judge_scores].present? }
      total_llm_calls = gate_calls + judge_calls

      prompt_sha = begin
        step_prompts_combined = MembershipApplicationEvaluator::STEP_PROMPTS.values.join
        combined = MembershipApplicationEvaluator::GL_VALUES +
                   MembershipApplicationEvaluator::VOICE_GUIDANCE +
                   step_prompts_combined
        Digest::SHA256.hexdigest(combined)[0..7]
      end

      summary = {
        timestamp: Time.current.iso8601,
        type: "membership_gate",
        prompt_sha: prompt_sha,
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
      puts "[GATE EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  LLM API calls: #{total_llm_calls} (#{gate_calls} Haiku gate + #{judge_calls} Sonnet judge)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Prompt SHA: #{summary[:prompt_sha]}"
      puts "  Results: #{results_file}"
      puts ""
      puts "  NOTE: Gate evals use Haiku for gate + Sonnet for judge."
      puts "  Cost is ~$0.006 per test case."
      puts "=" * 70
    end
  end
end
