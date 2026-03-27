# frozen_string_literal: true

require "test_helper"
require_relative "source_finder_eval_runner"

# SourceFinderEvalTest tests PostSourceFinderService.search_and_cluster
# assembly quality. Since v1.15, the system uses Perplexity for search+synthesis
# and deterministic assembly (no LLM clustering). Evals test structural
# correctness of the assembly pipeline. quality_check expectations (which
# require PROMPT_EVAL=1 for LLM judge calls) can be added to YAML cases
# when testing Perplexity prompt quality with real API calls.
#
# Usage:
#   EVAL_VERBOSE=1 bin/test-lane --eval test/evals/source_finder_eval_test.rb 2>&1 | tee /tmp/source_finder_eval.txt &
#   EVAL_VERBOSE=1 bin/test-lane --eval test/evals/source_finder_eval_test.rb -n /housing_sources/
#   PROMPT_EVAL=1 EVAL_CACHE=1 bin/test-lane --eval test/evals/source_finder_eval_test.rb
class SourceFinderEvalTest < ActiveSupport::TestCase
  # Force immediate output (no buffering) so progress is visible in real-time
  $stdout.sync = true

  # Source finder evals are I/O bound (waiting on Sonnet judge API), so parallelize
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "source finder eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run source-finder evaluation tests (costs money - real API calls)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      # Unstub Anthropic for real LLM calls (Sonnet for judge, if quality_check expectations exist)
      AnthropicAdapter.any_instance.unstub(:chat)
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    # Dynamically define tests from YAML files
    cases_path = Rails.root.join("test/evals/cases/source_finder")
    if Dir.exist?(cases_path)
      SourceFinderEvalRunner.load_all_cases(cases_path).each do |test_case|
        test_name = "test_source_finder_#{test_case['category']}_#{test_case['name']}"

        define_method(test_name) do
          run_source_finder_eval(test_case)
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no source finder eval cases found" do
        skip "No eval cases found in test/evals/cases/source_finder/. Create YAML test cases."
      end
    end

    private

    def run_source_finder_eval(test_case)
      cache_enabled = EvalCache.enabled?
      has_quality_check = (test_case["expectations"] || []).any? { |e| e["type"] == "quality_check" }

      puts "\n" + "=" * 70
      puts "[SOURCE FINDER EVAL] #{test_case['name']}"
      puts "=" * 70
      puts "  Category: #{test_case['category']}"
      puts "  Query: #{test_case['query']&.truncate(80)}"
      puts "  Articles: #{test_case['articles']&.size}"
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"
      puts "  LLM Calls: #{has_quality_check ? '1 (Sonnet judge)' : '0 (structural only)'}"

      runner = SourceFinderEvalRunner.new(test_case, cache_enabled: cache_enabled)

      puts "  Running source-finder pipeline..."
      start_time = Time.current

      result = runner.run

      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Clusters: #{result.clusters&.size}"
        if result.clusters&.any?
          result.clusters.each do |c|
            puts "    - [#{c['worthiness_score'] || c[:worthiness_score]}] #{(c['headline'] || c[:headline]).to_s.truncate(60)}"
          end
        end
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
          Source-finder eval '#{result.name}' failed:
          #{failure_messages}

          Clusters: #{result.clusters&.size}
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
      results_file = results_dir.join("source_finder_#{timestamp}.json")

      prompt_source = PROMPT_SOURCE_FILES_FOR_SHA.map { |f|
        File.read(Rails.root.join(f)) rescue ""
      }.join
      prompt_sha = Digest::SHA256.hexdigest(prompt_source)[0..7]

      # Assembly is deterministic (no LLM); quality_check cases add 1 Sonnet judge call
      judge_calls = @@results.count { |r| r[:judge_scores].present? }
      total_llm_calls = judge_calls

      summary = {
        timestamp: Time.current.iso8601,
        type: "source_finder",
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
      puts "[SOURCE FINDER EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  LLM API calls: #{total_llm_calls} (#{judge_calls} Sonnet judge)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Prompt SHA: #{summary[:prompt_sha]}"
      puts "  Results: #{results_file}"
      puts ""
      puts "  NOTE: Source-finder evals test deterministic assembly. Sonnet judge only runs"
      puts "  for cases with quality_check expectations. Cost is ~$0.03 per judged case."
      puts "=" * 70
    end

    PROMPT_SOURCE_FILES_FOR_SHA = SourceFinderEvalRunner::PROMPT_SOURCE_FILES
  end
end
