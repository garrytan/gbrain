# frozen_string_literal: true

require "test_helper"
require_relative "post_generation_eval_runner"
require_relative "fixtures/bundle_fixture_loader"

# Parallel result aggregation
#
# With parallelize(workers: 3), each forked worker has its own @@results.
# Workers write partial results to tmp/.eval_partials/post_gen/worker_<pid>.json.
# Minitest.after_run fires in both workers and parent. Workers detect their
# own PID file and skip. Parent (no PID file) aggregates all partials into
# one final JSON + one S3 upload.
#
#   ┌──────────┐  ┌──────────┐  ┌──────────┐
#   │ Worker 0 │  │ Worker 1 │  │ Worker 2 │
#   └────┬─────┘  └────┬─────┘  └────┬─────┘
#        │              │              │
#        ▼              ▼              ▼
#     partial.json   partial.json   partial.json   (tmp/.eval_partials/post_gen/)
#        │              │              │
#        └──────────────┼──────────────┘
#                       ▼
#            Minitest.after_run (parent)
#                       │
#             ┌─────────┴──────────┐
#             │  Merge → final JSON │
#             │  Upload → S3        │
#             │  Clean up tmp/      │
#             └────────────────────┘
#
if ENV["PROMPT_EVAL"] == "1"
  Minitest.after_run do
    partials_dir = Rails.root.join("tmp/.eval_partials/post_gen")
    next unless Dir.exist?(partials_dir)

    partial_files = Dir.glob(partials_dir.join("*.json"))
    next if partial_files.empty?

    # Both workers AND parent run Minitest.after_run. Only the parent
    # should aggregate. Workers wrote a file named worker_<pid>.json —
    # if one exists for our PID, we're a worker. Skip and let the parent handle it.
    next if partials_dir.join("worker_#{Process.pid}.json").exist?

    # Merge all worker partials
    all_results = []
    start_time = nil
    partial_files.each do |f|
      data = JSON.parse(File.read(f))
      all_results.concat(data["results"])
      worker_start = Time.parse(data["start_time"]) if data["start_time"]
      start_time = worker_start if worker_start && (start_time.nil? || worker_start < start_time)
    end

    next if all_results.empty?

    # Dedup by test name — keep only the latest result per case.
    # Defense against stale partials that survived cleanup.
    seen = {}
    all_results.each { |r| seen[r["name"]] = r }
    if all_results.size != seen.size
      $stdout.puts "[EVAL] Deduped results: #{all_results.size} → #{seen.size} (#{all_results.size - seen.size} stale duplicates removed)"
    end
    all_results = seen.values

    # Build merged summary
    prompt_source = File.read(Rails.root.join("app/services/post_generation_service.rb"))
    prompt_sha = Digest::SHA256.hexdigest(prompt_source)[0..7]

    estimated_llm_calls = all_results.count * 2
    judge_tests = all_results.count { |r| r["judge_scores"].present? }
    estimated_llm_calls += judge_tests

    git_branch = `git rev-parse --abbrev-ref HEAD 2>/dev/null`.strip
    git_sha = `git rev-parse --short HEAD 2>/dev/null`.strip
    pr_number = `gh pr view --json number -q .number 2>/dev/null`.strip

    tier = PostGenerationEvalRunner.eval_tier

    summary = {
      timestamp: Time.current.iso8601,
      type: "post_generation",
      tier: tier,
      voice_mode: PostGenerationEvalRunner.voice_mode,
      prompt_sha: prompt_sha,
      duration_seconds: start_time ? (Time.current - start_time).round(2) : 0,
      total: all_results.count,
      passed: all_results.count { |r| r["passed"] },
      failed: all_results.count { |r| !r["passed"] },
      estimated_llm_calls: estimated_llm_calls,
      git_branch: git_branch,
      git_sha: git_sha,
      hostname: Socket.gethostname,
      ran_at: Time.current.iso8601,
      failures: all_results.reject { |r| r["passed"] },
      all_results: all_results
    }
    summary[:pr_number] = pr_number.to_i if pr_number.present? && pr_number.match?(/\A\d+\z/)

    # Write merged local JSON
    results_dir = Rails.root.join("test/evals/results")
    FileUtils.mkdir_p(results_dir)
    label = EvalResultStorage.auto_label
    label = "#{label}_#{tier}" unless tier == PostGenerationEvalRunner::DEFAULT_TIER
    timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
    results_file = results_dir.join("post_generation_#{timestamp}_#{summary[:passed]}of#{summary[:total]}_#{label}.json")
    File.write(results_file, JSON.pretty_generate(summary))

    puts "\n" + "=" * 70
    puts "[POST GENERATION EVAL SUMMARY]"
    puts "=" * 70
    puts "  Tier: #{tier}"
    puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
    puts "  Branch: #{git_branch} (#{git_sha})#{summary[:pr_number] ? " PR ##{summary[:pr_number]}" : ""}"
    puts "  Estimated LLM API calls: ~#{estimated_llm_calls} (Phase 1 + Phase 2 per test)"
    puts "  Duration: #{summary[:duration_seconds]}s"
    puts "  Results: #{results_file}"
    puts "=" * 70

    # Upload to S3
    begin
      urls = EvalResultStorage.upload(summary)
      puts "\n[EVAL RESULTS] Uploaded to S3:"
      puts "  Label: #{label}"
      puts "  JSON:  #{urls[:json_url]}"
      puts "  MD:    #{urls[:md_url]}"

      # Upload serialized post/version artifacts (cross-tier chaining)
      artifacts_base = Rails.root.join("test/evals/serialized_posts")
      if Dir.exist?(artifacts_base)
        Dir.glob(artifacts_base.join("#{EvalResultStorage.auto_label}*")).each do |dir|
          EvalResultStorage.upload_artifacts(label, dir)
        end
      end
    rescue => e
      puts "\n[EVAL RESULTS] S3 upload failed (non-fatal): #{e.message}"
    end

    # Clean up partials + progress log
    FileUtils.rm_rf(partials_dir)
    FileUtils.rm_f(Rails.root.join("tmp/.eval_progress.log"))
  end
end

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

  # Post generation uses Opus (slow calls). Each worker has its own database
  # (Rails creates garryslist_test_${INSTANCE}-{0..15} on fork), so no cross-worker
  # PG contention. 16 workers saturates the Anthropic API for faster eval runs.
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 16).to_i, threshold: 0)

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
    # Class-level state for result aggregation + progress tracking
    @@results = []
    @@start_time = nil
    @@worker_start_time = nil
    @@worker_cases_done = 0
    @@worker_id = nil

    # ─── Startup banner (runs once in parent before fork) ───
    cache_status = EvalCache.check_cache_validity(
      "post_generation/#{PostGenerationEvalRunner.eval_tier}",
      PostGenerationEvalRunner::PROMPT_SOURCE_FILES
    )
    worker_count = ENV.fetch("PARALLEL_WORKERS", 16).to_i
    tier_label = PostGenerationEvalRunner.eval_tier
    case_count = PostGenerationEvalRunner.load_all_cases(
      Rails.root.join("test/evals/cases/post_generation")
    ).size

    $stdout.puts ""
    $stdout.puts "┌─────────────────────────────────────────────────────┐"
    $stdout.puts "│ EVAL: post_generation                               │"
    $stdout.puts "│ Cases: %-3d | Workers: %-2d | Tier: %-17s│" % [case_count, worker_count, tier_label]
    case cache_status[:valid]
    when true
      $stdout.puts "│ Cache: VALID                                        │"
    when false
      $stdout.puts "│ Cache: STALE — %-2d source files changed              │" % cache_status[:changed_files].size
      cache_status[:changed_files].each do |f|
        basename = File.basename(f)
        $stdout.puts "│   Δ %-48s│" % basename
      end
    else
      $stdout.puts "│ Cache: UNKNOWN (first run or no manifest)           │"
    end
    # Time estimate: per-case minutes by tier, adjusted for workers and cache
    per_case_min = { "quick" => 2, "lfg" => 5, "mega" => 8, "revise" => 6, "agent" => 5 }
    uncached = cache_status[:valid] == true ? 0 : case_count
    est_min = (uncached * per_case_min.fetch(tier_label, 3).to_f / worker_count).ceil
    $stdout.puts "│ Est: ~%-2d min (%d uncached * ~%dmin / %d workers)     │" % [est_min, uncached, per_case_min.fetch(tier_label, 3), worker_count]
    $stdout.puts "└─────────────────────────────────────────────────────┘"
    $stdout.puts ""
    $stdout.flush

    # Clean up stale partials from previous runs BEFORE workers fork.
    # Without this, leftover worker_*.json files get merged with new results,
    # producing duplicate entries (e.g., 54 results for 39 test cases).
    stale_partials = Rails.root.join("tmp/.eval_partials/post_gen")
    if Dir.exist?(stale_partials)
      stale_count = Dir.glob(stale_partials.join("*.json")).size
      if stale_count > 0
        $stdout.puts "[EVAL] Cleaning #{stale_count} stale partial files from previous run"
        $stdout.flush
      end
      FileUtils.rm_rf(stale_partials)
    end

    setup do
      @@start_time ||= Time.current
      @@worker_start_time ||= Process.clock_gettime(Process::CLOCK_MONOTONIC)
      @@worker_id ||= Process.pid
      @@config_printed ||= (EvalCache.print_config_banner; true)
      @case_start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end

    teardown do
      # Write this worker's partial results after every test (overwrites).
      # Each worker writes to its own PID-named file, so the final teardown
      # captures all results accumulated by that worker.
      write_worker_partial if @@results.any?

      # Worker-side progress logging — print after each case completes
      if @@worker_start_time && @current_case_name
        @@worker_cases_done += 1
        elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - @@worker_start_time
        duration = @case_start_time ? (Process.clock_gettime(Process::CLOCK_MONOTONIC) - @case_start_time) : 0
        cost = EvalCostTracker.case_cost
        status = @eval_passed.nil? ? "????" : (@eval_passed ? "PASS" : "FAIL")
        elapsed_str = "%dm%02ds" % [elapsed / 60, elapsed % 60]
        line = "[EVAL #{elapsed_str}] #{status} #{@current_case_name} (#{"%.1f" % duration}s, $#{"%.2f" % cost}) [worker #{@@worker_id}: #{@@worker_cases_done} done]"
        $stdout.puts line
        $stdout.flush

        # File-based progress — readable via `tail -f tmp/.eval_progress.log`
        # even when stdout is buffered by script -q
        progress_file = Rails.root.join("tmp/.eval_progress.log")
        File.open(progress_file, "a") { |f| f.puts line }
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
      @current_case_name = test_case["name"]
      @eval_passed = nil
      EvalCache.maybe_clear!
      cache_enabled = EvalCache.enabled?

      # Visual separator for test start
      puts "\n" + "=" * 70
      puts "[POST GEN EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Bundle ID: #{test_case['bundle_id'] || 'ephemeral'}"
      puts "  Tier: #{PostGenerationEvalRunner.eval_tier}"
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
        @eval_passed = true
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

        @eval_passed = false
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

    # Each worker writes its partial results to a temp file.
    # Minitest.after_run (registered at top of file) merges all partials
    # into one final JSON + one S3 upload after all workers exit.
    def write_worker_partial
      partials_dir = Rails.root.join("tmp/.eval_partials/post_gen")
      FileUtils.mkdir_p(partials_dir)

      partial = {
        results: @@results,
        start_time: @@start_time&.iso8601
      }

      partial_file = partials_dir.join("worker_#{Process.pid}.json")
      File.write(partial_file, JSON.pretty_generate(partial))
      puts "\n[WORKER #{Process.pid}] Wrote #{@@results.count} results to #{partial_file}"
    end
  end
end
