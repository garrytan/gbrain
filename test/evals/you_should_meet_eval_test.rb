# frozen_string_literal: true

require "test_helper"
require_relative "you_should_meet_eval_runner"

# YouShouldMeetEvalTest tests the clustering quality of YouShouldMeetService
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 bin/test-lane --eval test/evals/you_should_meet_eval_test.rb
#   PROMPT_EVAL=1 bin/test-lane --eval test/evals/you_should_meet_eval_test.rb -n /diverse_bay_area/
class YouShouldMeetEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 3).to_i, threshold: 0)

  unless ENV["PROMPT_EVAL"] == "1"
    test "you_should_meet eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run you_should_meet evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    cases_path = Rails.root.join("test/evals/cases/you_should_meet")
    if Dir.exist?(cases_path)
      YouShouldMeetEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_you_should_meet_#{test_case['name']}"

        define_method(test_name) do
          run_you_should_meet_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no you_should_meet eval cases found" do
        skip "No you_should_meet eval cases found. Create YAML test cases to run evaluations."
      end
    end

    private

    def run_you_should_meet_eval(test_case)
      puts "\n" + "=" * 70
      puts "[YOU SHOULD MEET EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Attendees: #{(test_case['attendees'] || []).length}"
      puts "  LLM Calls: 1 (clustering only)"

      start_time = Time.current
      result = YouShouldMeetEvalRunner.new(test_case).run
      elapsed = (Time.current - start_time).round(1)

      @@results << {
        name: result.name,
        description: result.description,
        passed: result.passed,
        failures: result.failures,
        group_count: result.groups&.size,
        duration: result.duration
      }

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        result.groups&.each do |g|
          puts "    #{g['name']}: #{(g['user_ids'] || []).size} members"
        end
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:type]}: #{f[:error]}"
        end.join("\n")

        puts "  [FAIL] Completed in #{elapsed}s"
        puts "-" * 70

        flunk <<~MSG
          You Should Meet eval '#{result.name}' failed:
          #{failure_messages}

          Groups: #{result.groups&.map { |g| "#{g['name']} (#{(g['user_ids'] || []).size})" }&.join(', ')}
        MSG
      end
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      passed_count = @@results.count { |r| r[:passed] }
      total_count = @@results.count
      results_file = results_dir.join("you_should_meet_#{timestamp}_#{passed_count}of#{total_count}.json")

      prompt_source = File.read(Rails.root.join("app/services/you_should_meet_service.rb"))
      prompt_sha = Digest::SHA256.hexdigest(prompt_source)[0..7]

      summary = {
        timestamp: Time.current.iso8601,
        type: "you_should_meet",
        prompt_sha: prompt_sha,
        duration_seconds: (Time.current - @@start_time).round(2),
        total: total_count,
        passed: passed_count,
        failed: total_count - passed_count,
        estimated_llm_calls: total_count,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))
      puts "\n" + "=" * 70
      puts "[YOU SHOULD MEET EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{passed_count}/#{total_count}"
      puts "  Estimated LLM API calls: ~#{total_count}"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts "=" * 70
    end
  end
end
