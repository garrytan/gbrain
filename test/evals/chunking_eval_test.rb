# frozen_string_literal: true

require "test_helper"
require_relative "chunking_eval_runner"

class ChunkingEvalTest < ActiveSupport::TestCase
  $stdout.sync = true
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  unless ENV["PROMPT_EVAL"] == "1"
    test "skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run eval tests (costs money)"
    end
  else
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)

      # Unstub for real API calls
      AnthropicAdapter.any_instance.unstub(:chat)
      EmbeddingService.unstub(:embed)
      EmbeddingService.unstub(:embed_batch)
    end

    teardown do
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    # Dynamically define tests from YAML cases × strategies
    cases_path = Rails.root.join("test/evals/cases/chunking")
    if Dir.exist?(cases_path)
      ChunkingEvalRunner.load_all_cases(cases_path).each do |test_case|
        strategies = test_case["strategies"] || ["recursive"]
        strategies.each do |strategy|
          test_name = "test_chunking_#{test_case['category']}_#{test_case['name']}_#{strategy}"
          define_method(test_name) do
            run_chunking_eval(test_case, strategy)
          end
        end
      end
    end

    if !Dir.exist?(cases_path) || Dir.glob("#{cases_path}/**/*.yml").empty?
      test "no eval cases found" do
        skip "No cases in test/evals/cases/chunking/"
      end
    end

    private

    def run_chunking_eval(test_case, strategy)
      cache_enabled = EvalCache.enabled?
      has_quality_check = (test_case["expectations"] || []).any? { |e| e["type"] == "quality_check" }

      puts "\n" + "=" * 70
      puts "[CHUNKING EVAL] #{test_case['name']} (#{strategy})"
      puts "=" * 70
      puts "  Category: #{test_case['category']}"
      puts "  Strategy: #{strategy}"
      puts "  Cache: #{cache_enabled ? 'enabled' : 'disabled'}"

      llm_desc = case strategy
      when "semantic" then has_quality_check ? "N embeddings + 1 Sonnet judge" : "N embeddings"
      when "llm" then has_quality_check ? "N Haiku + 1 Sonnet judge" : "N Haiku"
      else has_quality_check ? "1 Sonnet judge" : "0 (deterministic)"
      end
      puts "  LLM Calls: #{llm_desc}"

      runner = ChunkingEvalRunner.new(test_case, strategy: strategy, cache_enabled: cache_enabled)
      start_time = Time.current
      result = runner.run
      elapsed = (Time.current - start_time).round(1)

      @@results << result.to_h

      if result.passed
        puts "  [PASS] Completed in #{elapsed}s"
        puts "  Chunks: #{result.chunk_count}"
        if result.judge_scores
          puts "  Judge scores: #{format_judge_scores(result.judge_scores)}"
        end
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
        puts "  Chunks: #{result.chunk_count}"
        flunk "#{result.name} (#{strategy}) failed:\n#{failure_messages}"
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
      results_file = results_dir.join("chunking_#{timestamp}.json")

      prompt_source = PROMPT_SOURCE_FILES_FOR_SHA.map { |f|
        File.read(Rails.root.join(f)) rescue ""
      }.join
      prompt_sha = Digest::SHA256.hexdigest(prompt_source)[0..7]

      judge_calls = @@results.count { |r| r[:judge_scores].present? }

      summary = {
        timestamp: Time.current.iso8601,
        type: "chunking",
        prompt_sha: prompt_sha,
        duration_seconds: (Time.current - @@start_time).round(2),
        total: @@results.count,
        passed: @@results.count { |r| r[:passed] },
        failed: @@results.count { |r| !r[:passed] },
        llm_calls: judge_calls,
        failures: @@results.reject { |r| r[:passed] },
        all_results: @@results
      }

      File.write(results_file, JSON.pretty_generate(summary))
      puts "\n[SUMMARY] #{summary[:passed]}/#{summary[:total]} passed | " \
           "#{judge_calls} LLM calls | SHA: #{prompt_sha}"
    end

    PROMPT_SOURCE_FILES_FOR_SHA = ChunkingEvalRunner::PROMPT_SOURCE_FILES
  end
end
