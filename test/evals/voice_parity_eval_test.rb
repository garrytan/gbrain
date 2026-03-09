# frozen_string_literal: true

require "test_helper"
require_relative "voice_parity_eval_runner"

# Voice parity eval: proves WritingVoice path produces equivalent-or-better
# output vs hardcoded GarryVoiceConcern fallback.
#
# NO parallelization — each case runs BOTH control and treatment sequentially.
# Cost: ~$3-5 per run (2 generations + 2 judges × N cases)
#
# Usage:
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/voice_parity_eval_test.rb
if ENV["PROMPT_EVAL"] == "1"
  Minitest.after_run do
    results_file = Rails.root.join("tmp/.eval_partials/voice_parity/results.json")
    next unless File.exist?(results_file)

    all_results = JSON.parse(File.read(results_file))["results"]
    next if all_results.nil? || all_results.empty?

    git_branch = `git rev-parse --abbrev-ref HEAD 2>/dev/null`.strip
    git_sha = `git rev-parse --short HEAD 2>/dev/null`.strip

    summary = {
      timestamp: Time.current.iso8601,
      type: "voice_parity",
      total: all_results.count,
      passed: all_results.count { |r| r["passed"] },
      failed: all_results.count { |r| !r["passed"] },
      git_branch: git_branch,
      git_sha: git_sha,
      hostname: Socket.gethostname,
      all_results: all_results
    }

    # Write merged local JSON
    results_dir = Rails.root.join("test/evals/results")
    FileUtils.mkdir_p(results_dir)
    label = EvalResultStorage.auto_label
    timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
    results_file_path = results_dir.join("voice_parity_#{timestamp}_#{summary[:passed]}of#{summary[:total]}_#{label}.json")
    File.write(results_file_path, JSON.pretty_generate(summary))

    puts "\n" + "=" * 70
    puts "[VOICE PARITY EVAL SUMMARY]"
    puts "=" * 70
    puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
    puts "  Branch: #{git_branch} (#{git_sha})"
    puts "  Results: #{results_file_path}"

    # Print delta tables
    all_results.each do |r|
      status = r["passed"] ? "PASS" : "FAIL"
      puts "\n  [#{status}] #{r['name']}"
      (r["delta_table"] || []).each do |d|
        arrow = d["delta"] >= 0 ? "+" : ""
        puts "    #{d['criterion']}: control=#{d['control']} treatment=#{d['treatment']} (#{arrow}#{d['delta']})"
      end
    end
    puts "=" * 70

    # Upload to S3
    begin
      urls = EvalResultStorage.upload(summary)
      puts "\n[EVAL RESULTS] Uploaded to S3:"
      puts "  JSON: #{urls[:json_url]}"
    rescue => e
      puts "\n[EVAL RESULTS] S3 upload failed (non-fatal): #{e.message}"
    end

    # Clean up partials
    FileUtils.rm_rf(Rails.root.join("tmp/.eval_partials/voice_parity"))
  end
end

class VoiceParityEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  # NO parallelization — each case runs both modes sequentially
  # to avoid ENV race conditions on DISABLE_WRITING_VOICES

  unless ENV["PROMPT_EVAL"] == "1"
    test "voice_parity eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run voice parity evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []

    setup do
      @@config_printed ||= (EvalCache.print_config_banner; true)
    end

    teardown do
      write_results if @@results.any?
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/voice_parity")
    if Dir.exist?(cases_path)
      VoiceParityEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_voice_parity_#{test_case['name']}"

        define_method(test_name) do
          run_voice_parity_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no voice_parity eval cases found" do
        skip "No voice_parity eval cases found in test/evals/cases/voice_parity/"
      end
    end

    private

    def run_voice_parity_eval(test_case)
      EvalCache.maybe_clear!

      puts "\n" + "=" * 70
      puts "[VOICE PARITY] #{test_case['name']}"
      puts "=" * 70
      puts "  Fixture: #{test_case['fixture_name']}"
      puts "  Cache: #{EvalCache.enabled? ? 'enabled' : 'disabled'}"
      puts "  LLM Calls: ~4 (2 generations + 2 judges)"

      runner = VoiceParityEvalRunner.new(test_case, cache_enabled: EvalCache.enabled?)
      start_time = Time.current

      result = runner.run
      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "-" * 70
        pass
      else
        failure_messages = result.failures.map do |f|
          "  - #{f[:criterion]}: treatment=#{f[:treatment_score]} control=#{f[:control_score]} delta=#{f[:delta]} (tolerance: #{f[:tolerance]})"
        end.join("\n")

        puts "  [FAIL] Completed in #{elapsed}s"
        puts "-" * 70

        flunk <<~MSG
          Voice parity eval '#{result.name}' failed — treatment regressed vs control:
          #{failure_messages}
        MSG
      end
    end

    def write_results
      partials_dir = Rails.root.join("tmp/.eval_partials/voice_parity")
      FileUtils.mkdir_p(partials_dir)
      File.write(partials_dir.join("results.json"), JSON.pretty_generate({ results: @@results }))
    end
  end
end
