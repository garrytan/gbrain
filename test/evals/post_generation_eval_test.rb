# frozen_string_literal: true

require "test_helper"
require_relative "post_generation_eval_runner"
require_relative "fixtures/bundle_fixture_loader"

# PostGenerationEvalTest tests the PostGenerationService's output quality
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 bin/rails test test/evals/post_generation_eval_test.rb
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/rails test test/evals/post_generation_eval_test.rb
#   PROMPT_EVAL=1 bin/rails test test/evals/post_generation_eval_test.rb -n /thread_with_articles/
class PostGenerationEvalTest < ActiveSupport::TestCase
  # Force immediate output (no buffering) so progress is visible in real-time
  $stdout.sync = true

  # Post generation uses Opus (slow calls) and writes ActionText rich_texts on save.
  # Too many parallel workers cause PG deadlocks on action_text_rich_texts inserts.
  # 3 workers keeps API saturated without DB contention.
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 3).to_i, threshold: 0)

  # Map bundle IDs to fixture names for legacy bundle_id references
  # All tests should preferably use fixture_name directly
  BUNDLE_FIXTURES = {
    84 => "bundle_sfusd_student_safety",
    135 => "bundle_california_forever",
    1069 => "bundle_1069",
    9997 => "bundle_pdf_document",
    9998 => "bundle_youtube_embed",
    9999 => "bundle_jane_kim_insurance",
    10001 => "bundle_uc_regents_sat",
    10024 => "bundle_pirate_wires_exodus"
  }.freeze

  # Skip all tests unless PROMPT_EVAL is set
  unless ENV["PROMPT_EVAL"] == "1"
    test "post_generation eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run post generation evaluation tests (costs money - real API calls)"
    end
  else
    # Class-level state for result aggregation
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
    end

    teardown do
      # Write results after all tests complete
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/post_generation")
    if Dir.exist?(cases_path)
      PostGenerationEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_post_generation_#{test_case['name']}"

        define_method(test_name) do
          run_post_generation_eval(test_case)
        end
      end
    end

    # Fallback test if no cases exist yet
    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no post_generation eval cases found" do
        skip "No post_generation eval cases found in test/evals/cases/post_generation/. Create YAML test cases to run evaluations."
      end
    end

    private

    def run_post_generation_eval(test_case)
      EvalCache.maybe_clear!
      cache_enabled = EvalCache.enabled?

      # Visual separator for test start
      puts "\n" + "=" * 70
      puts "[POST GEN EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Bundle ID: #{test_case['bundle_id'] || 'ephemeral'}"
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"
      puts "  LLM Calls: ~2-3 (Phase 1 + Phase 2 + optional judge)"

      # Load fixture if bundle doesn't exist
      if test_case["bundle_id"]
        puts "  Loading bundle fixture..."
        ensure_bundle_exists(test_case["bundle_id"], test_case["fixture_name"])
      end

      # Load associated bundle fixtures if needed
      if test_case["associated_bundle_ids"]
        associated_fixtures = test_case["associated_fixtures"] || []
        test_case["associated_bundle_ids"].each_with_index do |bundle_id, i|
          fixture_name = associated_fixtures[i]
          puts "  Loading associated bundle #{bundle_id}..."
          ensure_bundle_exists(bundle_id, fixture_name)
        end
      end

      runner = PostGenerationEvalRunner.new(test_case, cache_enabled: cache_enabled)

      puts "  Running Phase 1 (research/outline) + Phase 2 (generation)..."
      start_time = Time.current

      begin
        result = runner.run
      rescue PostGenerationEvalRunner::BundleNotFound => e
        puts "-" * 70
        skip "#{e.message} (run with RAILS_ENV=development or create test fixtures)"
      end

      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Title: #{result.post&.title&.truncate(60)}"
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
          Post generation eval '#{result.name}' failed:
          #{failure_messages}

          Title: #{result.post&.title}
          TLDR: #{result.post&.structured_content&.dig('tldr')&.truncate(200)}
          Judge scores: #{format_judge_scores(result.judge_scores)}
        MSG
      end
    end

    def format_judge_scores(scores)
      return "none" if scores.nil? || scores.empty?
      scores.map { |k, v| "#{k}=#{v.is_a?(Float) ? v.round(2) : v}" }.join(", ")
    end

    def ensure_bundle_exists(bundle_id, fixture_name = nil)
      return if ContentBundle.exists?(id: bundle_id)

      fixture_name ||= BUNDLE_FIXTURES[bundle_id]
      if fixture_name
        BundleFixtureLoader.load(fixture_name)
      end
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("post_generation_#{timestamp}.json")

      # Get prompt SHA from the service file
      prompt_source = File.read(Rails.root.join("app/services/post_generation_service.rb"))
      prompt_sha = Digest::SHA256.hexdigest(prompt_source)[0..7]

      # Each post generation = ~2-3 LLM calls (Phase 1 + Phase 2 + optional judge)
      # This is expensive! Consider consolidating tests that use the same bundle
      estimated_llm_calls = @@results.count * 2  # Minimum: Phase 1 + Phase 2
      # Add judge calls
      judge_tests = @@results.count { |r| r[:judge_scores].present? }
      estimated_llm_calls += judge_tests

      summary = {
        timestamp: Time.current.iso8601,
        type: "post_generation",
        prompt_sha: prompt_sha,
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        estimated_llm_calls: estimated_llm_calls,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))
      puts "\n" + "=" * 70
      puts "[POST GENERATION EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  Estimated LLM API calls: ~#{estimated_llm_calls} (Phase 1 + Phase 2 per test)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts ""
      puts "  NOTE: Post gen tests are expensive (~$0.20-0.50 each with Opus)."
      puts "  Consider consolidating tests that can share the same bundle."
      puts "=" * 70

      # Upload to S3 with git + developer metadata
      begin
        summary[:git_branch] = `git rev-parse --abbrev-ref HEAD`.strip
        summary[:git_sha] = `git rev-parse --short HEAD`.strip
        summary[:hostname] = Socket.gethostname
        summary[:ran_at] = Time.current.iso8601

        urls = EvalResultStorage.upload(summary)
        puts "\n[EVAL RESULTS] Uploaded to S3:"
        puts "  Label: #{EvalResultStorage.auto_label}"
        puts "  JSON:  #{urls[:json_url]}"
        puts "  MD:    #{urls[:md_url]}"
      rescue => e
        puts "\n[EVAL RESULTS] S3 upload failed (non-fatal): #{e.message}"
      end
    end
  end
end
