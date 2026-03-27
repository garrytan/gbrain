# frozen_string_literal: true

require "test_helper"
require_relative "name_validation_eval_runner"

# NameValidationEvalTest tests NameValidationService.validate()
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/name_validation_eval_test.rb
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/test-lane --eval test/evals/name_validation_eval_test.rb
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/name_validation_eval_test.rb -n /famous/
class NameValidationEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  # Haiku calls are fast (~2s). 8 workers keeps the API saturated.
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "name validation eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run name validation evaluation tests (costs money - real API calls)"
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
    cases_path = Rails.root.join("test/evals/cases/name_validation")
    if Dir.exist?(cases_path)
      NameValidationEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_name_validation_#{test_case['name']}"

        define_method(test_name) do
          run_name_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no name validation eval cases found" do
        skip "No eval cases found in test/evals/cases/name_validation/. Create YAML test cases."
      end
    end

    private

    def run_name_eval(test_case)
      cache_enabled = EvalCache.enabled?

      puts "\n" + "=" * 70
      puts "[NAME EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Description: #{test_case['description']&.strip}" if test_case["description"]
      puts "  Name input: \"#{test_case['name_input']}\""
      puts "  Expected: valid=#{test_case['expected_valid']}, reason=#{test_case['expected_reason']}"
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"

      runner = NameValidationEvalRunner.new(test_case, cache_enabled: cache_enabled)

      puts "  Running name validation..."
      start_time = Time.current

      result = runner.run

      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Result: valid=#{result.valid_result}, reason=#{result.reason_result}"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map { |f| "  - #{f[:type]}: #{f[:error]}" }.join("\n")

        puts "  [FAIL] Completed in #{elapsed}s"
        puts "-" * 70

        flunk <<~MSG
          Name eval '#{result.name}' failed:
          #{failure_messages}

          Result: valid=#{result.valid_result}, reason=#{result.reason_result}
          Expected: valid=#{result.expected_valid}, reason=#{result.expected_reason}
        MSG
      end
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("name_validation_#{timestamp}.json")

      prompt_sha = begin
        combined = NameValidationService::SYSTEM_PROMPT +
                   NameValidationService::VALIDATE_NAME_TOOL.to_json
        Digest::SHA256.hexdigest(combined)[0..7]
      end

      summary = {
        timestamp: Time.current.iso8601,
        type: "name_validation",
        prompt_sha: prompt_sha,
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        llm_calls: @@results.count,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))

      puts "\n" + "=" * 70
      puts "[NAME VALIDATION EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  LLM API calls: #{summary[:llm_calls]} (Haiku only)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Prompt SHA: #{summary[:prompt_sha]}"
      puts "  Results: #{results_file}"
      puts "=" * 70
    end
  end
end
