# frozen_string_literal: true

require "test_helper"
require_relative "conversation_intelligence_eval_runner"

# ConversationIntelligenceEvalTest tests the ConversationIntelligenceExtractor's
# ability to extract civic profile data and conversation tone from threads.
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/conversation_intelligence_eval_test.rb
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/test-lane --eval test/evals/conversation_intelligence_eval_test.rb
class ConversationIntelligenceEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  # Haiku tool-call extraction. 4 workers is plenty.
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 4).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "conversation intelligence eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run conversation intelligence evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
      AnthropicAdapter.any_instance.unstub(:chat)

      # Each test needs a fresh user with membership (no essays needed)
      FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

      @user = users(:regular_user)
      @user.membership&.destroy
      @user.user_emails.destroy_all
      @user.reload
      @user.create_membership!(
        status: "applied",
        applied_at: Time.current,
        extracted_profile_data: {}
      )
      @user.applicant_screening&.destroy
      @user.reload
      @user.create_applicant_screening!(
        screening_status: "completed",
        affinity_score: 50,
        profile_snapshot: {}
      )
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    cases_path = Rails.root.join("test/evals/cases/conversation_intelligence")
    if Dir.exist?(cases_path)
      ConversationIntelligenceEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_conversation_intelligence_#{test_case['name']}"

        define_method(test_name) do
          run_extraction_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no conversation intelligence eval cases found" do
        skip "No eval cases found in test/evals/cases/conversation_intelligence/"
      end
    end

    private

    def run_extraction_eval(test_case)
      cache_enabled = EvalCache.enabled?

      puts "\n" + "=" * 70
      puts "[CI EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Description: #{test_case['description']&.strip}" if test_case["description"]
      puts "  Thread messages: #{test_case['thread']&.size || 0}"
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"

      runner = ConversationIntelligenceEvalRunner.new(
        test_case,
        user: @user,
        cache_enabled: cache_enabled
      )

      start_time = Time.current
      result = runner.run
      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] #{result.extracted_fields.size} fields in #{elapsed}s"
        result.extracted_fields.each do |k, v|
          val = v.is_a?(Hash) ? v["value"] : v
          puts "    #{k}: #{val&.truncate(60)}" if val.present?
        end
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map { |f| "  - #{f[:type]}: #{f[:error]}" }.join("\n")
        puts "  [FAIL] #{elapsed}s"
        puts "-" * 70

        flunk <<~MSG
          Conversation intelligence eval '#{result.name}' failed:
          #{failure_messages}

          Extracted fields:
          #{result.extracted_fields.map { |k, v| "  #{k}: #{v.is_a?(Hash) ? v['value'] : v}" }.join("\n")}
        MSG
      end
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("conversation_intelligence_#{timestamp}.json")

      summary = {
        timestamp: Time.current.iso8601,
        type: "conversation_intelligence",
        prompt_sha: EvalCache.files_sha(ConversationIntelligenceEvalRunner::PROMPT_SOURCE_FILES),
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        llm_calls: @@results.count,
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))

      puts "\n" + "=" * 70
      puts "[CONVERSATION INTELLIGENCE EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  LLM API calls: #{summary[:llm_calls]} (Haiku tool-call)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts "  Cost: ~$0.003 per test case (Haiku)"
      puts "=" * 70
    end
  end
end
