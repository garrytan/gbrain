# frozen_string_literal: true

require "test_helper"
require_relative "writer_chat_eval_runner"
require_relative "fixtures/bundle_fixture_loader"

# Writer Chat Eval — tests the revision pipeline in isolation.
#
# Unlike post_generation_eval_test.rb which generates posts from scratch (4+ hours),
# this suite loads pre-built seed posts and ONLY tests the revision step (~2-5 min/test).
#
# Usage:
#   PROMPT_EVAL=1 bin/rails test test/evals/writer_chat_eval_test.rb
#   bin/test-lane --eval test/evals/writer_chat_eval_test.rb
#   bin/test-lane --eval test/evals/writer_chat_eval_test.rb -n /tone_happier/
#
if ENV["PROMPT_EVAL"] == "1"
  Minitest.after_run do
    partials_dir = Rails.root.join("tmp/.eval_partials/writer_chat")
    next unless Dir.exist?(partials_dir)

    partial_files = Dir.glob(partials_dir.join("*.json"))
    next if partial_files.empty?
    next if partials_dir.join("worker_#{Process.pid}.json").exist?

    all_results = []
    start_time = nil
    partial_files.each do |f|
      data = JSON.parse(File.read(f))
      all_results.concat(data["results"])
      worker_start = Time.parse(data["start_time"]) if data["start_time"]
      start_time = worker_start if worker_start && (start_time.nil? || worker_start < start_time)
    end

    next if all_results.empty?

    git_branch = `git rev-parse --abbrev-ref HEAD 2>/dev/null`.strip
    git_sha = `git rev-parse --short HEAD 2>/dev/null`.strip

    summary = {
      timestamp: Time.current.iso8601,
      type: "writer_chat",
      duration_seconds: start_time ? (Time.current - start_time).round(2) : 0,
      total: all_results.count,
      passed: all_results.count { |r| r["passed"] },
      failed: all_results.count { |r| !r["passed"] },
      git_branch: git_branch,
      git_sha: git_sha,
      hostname: Socket.gethostname,
      ran_at: Time.current.iso8601,
      failures: all_results.reject { |r| r["passed"] },
      all_results: all_results
    }

    results_dir = Rails.root.join("test/evals/results")
    FileUtils.mkdir_p(results_dir)
    label = EvalResultStorage.auto_label
    timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
    results_file = results_dir.join("writer_chat_#{timestamp}_#{summary[:passed]}of#{summary[:total]}_#{label}.json")
    File.write(results_file, JSON.pretty_generate(summary))

    puts "\n" + "=" * 70
    puts "[WRITER CHAT EVAL SUMMARY]"
    puts "=" * 70
    puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
    puts "  Branch: #{git_branch} (#{git_sha})"
    puts "  Duration: #{summary[:duration_seconds]}s"
    puts "  Results: #{results_file}"
    puts "=" * 70

    begin
      urls = EvalResultStorage.upload(summary)
      puts "\n[EVAL RESULTS] Uploaded to S3:"
      puts "  Label: #{label}"
      puts "  JSON:  #{urls[:json_url]}"
      puts "  MD:    #{urls[:md_url]}"
    rescue => e
      puts "\n[EVAL RESULTS] S3 upload failed (non-fatal): #{e.message}"
    end

    FileUtils.rm_rf(partials_dir)
  end
end

return unless ENV["PROMPT_EVAL"] == "1"

class WriterChatEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  # Writer chat tests are faster than post gen (no research phase).
  # 3 workers keeps API utilization high without DB contention.
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 3).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  @@results = []
  @@start_time = Time.current

  teardown do
    write_worker_partial if @@results.any?
  end

  # Dynamically define tests from YAML files
  cases_path = Rails.root.join("test/evals/cases/writer_chat")
  if Dir.exist?(cases_path)
    WriterChatEvalRunner.load_all_cases(cases_path).each do |test_case|
      test_name = "test_writer_chat_#{test_case['name']}"

      define_method(test_name) do
        run_writer_chat_eval(test_case)
      end
    end
  end

  if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
    test "no writer_chat eval cases found" do
      skip "No writer_chat eval cases found in test/evals/cases/writer_chat/. Create YAML test cases."
    end
  end

  private

  def run_writer_chat_eval(test_case)
    puts "\n" + "=" * 70
    puts "[WRITER CHAT EVAL] #{test_case['name']}"
    puts "=" * 70
    puts "  Seed: #{test_case['seed_post_fixture']}"
    puts "  Bundle: #{test_case['fixture_name']}"
    puts "  LLM Calls: ~2-3 (Sonnet planner + Opus writer)"

    runner = WriterChatEvalRunner.new(test_case)
    start_time = Time.current

    result = runner.run

    elapsed = (Time.current - start_time).round(1)
    @@results << result.to_h

    if result.passed
      puts "  [PASS] Completed in #{elapsed}s"
      puts "  Title: #{result.post&.title&.truncate(60)}"
      puts "  Plan: #{result.edit_plan&.dig(:notes_summary)}"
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
        Writer chat eval '#{result.name}' failed:
        #{failure_messages}

        Title: #{result.post&.title}
        Plan: #{result.edit_plan&.dig(:notes_summary)}
        Judge scores: #{format_judge_scores(result.judge_scores)}
      MSG
    end
  end

  def format_judge_scores(scores)
    return "none" if scores.nil? || scores.empty?
    scores.map { |k, v| "#{k}=#{v.is_a?(Float) ? v.round(2) : v}" }.join(", ")
  end

  def write_worker_partial
    partials_dir = Rails.root.join("tmp/.eval_partials/writer_chat")
    FileUtils.mkdir_p(partials_dir)

    partial = {
      results: @@results,
      start_time: @@start_time&.iso8601
    }

    File.write(
      partials_dir.join("worker_#{Process.pid}.json"),
      JSON.pretty_generate(partial)
    )
  end
end
