# frozen_string_literal: true

require "test_helper"
require_relative "email_gmail_look_eval_runner"

# EmailGmailLookEvalTest — verify that user-facing user-composed emails
# (digest, welcome, outreach, response) render as plain Gmail-compose-shape
# HTML, not newsletter templates with padding, custom fonts, or boxed chrome.
#
# Layered checks via EmailGmailLookEvalRunner:
#   1) Deterministic body-fragment regex (DOCTYPE, <body>, padding,
#      text-decoration: underline, pixel font-size, max-width, top-level
#      table). Cheap, fast, no API cost.
#   2) LLM gestalt judge (Sonnet) — only runs if every deterministic check
#      passes. Backstop for newsletter signals that resist regex.
#
# Gated by PROMPT_EVAL=1 to avoid accidental Anthropic costs in regular CI.
# The deterministic layer alone would be safe to run unconditionally, but
# keeping the whole suite under PROMPT_EVAL=1 matches the convention used
# by every other eval suite in this directory and keeps the test discovery
# behavior uniform.
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/email_gmail_look_eval_test.rb
#   PROMPT_EVAL=1 EVAL_SKIP_JUDGE=1 bin/test-lane --eval test/evals/email_gmail_look_eval_test.rb  # deterministic only
#   PROMPT_EVAL=1 bin/test-lane --eval test/evals/email_gmail_look_eval_test.rb -n /digest/
class EmailGmailLookEvalTest < ActiveSupport::TestCase
  # Force immediate output (no buffering) so progress is visible in real-time.
  $stdout.sync = true

  unless ENV["PROMPT_EVAL"] == "1"
    test "email gmail look eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run email Gmail-look evaluation tests (costs a few cents per run when judge is enabled)"
    end
  else
    self.use_transactional_tests = true

    fixtures :all

    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      # Unstub Anthropic for real LLM calls (matches digest_email_eval pattern).
      AnthropicAdapter.any_instance.unstub(:chat) if defined?(AnthropicAdapter)
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    cases_path = Rails.root.join("test/evals/cases/email_gmail_look")
    if Dir.exist?(cases_path)
      EmailGmailLookEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_email_gmail_look_#{test_case['name']}"

        define_method(test_name) do
          run_email_gmail_look_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no email_gmail_look eval cases found" do
        skip "No eval cases found in test/evals/cases/email_gmail_look/. Create YAML test cases."
      end
    end

    private

    def run_email_gmail_look_eval(test_case)
      puts "\n" + "=" * 70
      puts "[EMAIL GMAIL LOOK EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Mailer: #{test_case['mailer']}##{test_case['action']}"
      puts "  Description: #{test_case['description']&.lines&.first&.strip}" if test_case["description"]
      puts "  Judge: #{ENV['EVAL_SKIP_JUDGE'] == '1' ? 'skipped (deterministic only)' : 'Sonnet gestalt'}"

      runner = EmailGmailLookEvalRunner.new(test_case)

      puts "  Rendering mailer..."
      start_time = Time.current
      result = runner.run
      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Body fragment: #{result.body_fragment&.bytesize} bytes"
        puts "  Judge scores: #{format_judge_scores(result.judge_scores)}" if result.judge_scores
        puts "-" * 70
        pass
      else
        # Sort: deterministic failures first (they explain everything), then judge.
        sorted = result.failures.sort_by { |f| f[:type] == :deterministic ? 0 : 1 }
        failure_messages = sorted.map do |f|
          if f[:type] == :deterministic
            "  - [DETERMINISTIC] #{f[:rule]}: #{f[:description]}\n      matched: #{f[:matched]}"
          elsif f[:type] == :quality_check
            "  - [JUDGE] #{f[:criterion]}: scored #{f[:score]} (threshold #{f[:threshold]})"
          elsif f[:type] == :judge_error
            "  - [JUDGE ERROR] #{f[:error]}"
          else
            "  - #{f[:type]}: #{f[:error]}"
          end
        end.join("\n")

        puts "  [FAIL] Completed in #{elapsed}s"
        puts "-" * 70

        flunk <<~MSG
          email_gmail_look eval '#{result.name}' (#{test_case['mailer']}##{test_case['action']}) failed:
          #{failure_messages}

          Body fragment preview:
          #{result.body_fragment&.truncate(600)}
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
      results_file = results_dir.join("email_gmail_look_#{timestamp}.json")

      summary = {
        timestamp: Time.current.iso8601,
        type: "email_gmail_look",
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        judge_skipped: ENV["EVAL_SKIP_JUDGE"] == "1",
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))

      puts "\n" + "=" * 70
      puts "[EMAIL GMAIL LOOK EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Judge: #{summary[:judge_skipped] ? 'skipped' : 'enabled (Sonnet)'}"
      puts "  Results: #{results_file}"
      puts "=" * 70
    end
  end
end
