# frozen_string_literal: true

require "test_helper"
require_relative "judges/meeting_story_extraction_judge"
require_relative "support/eval_cache"

# EVAL TEST - Makes real LLM API calls
# Run with: PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/meeting_story_extraction_eval_test.rb
#
# Evaluates quality of meeting story extraction: specificity, evidence grounding,
# scoring accuracy, RAG integration, and deduplication.

class MeetingStoryExtractionEvalTest < ActiveSupport::TestCase
  CASES_DIR = Rails.root.join("test/evals/cases/meeting_story_extraction")

  unless ENV["PROMPT_EVAL"] == "1"
    test "skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run eval tests (costs money)"
    end
  else
    setup do
      @@config_printed ||= (EvalCache.print_config_banner; true)
      AnthropicAdapter.any_instance.unstub(:chat)
    end

    Dir.glob("#{CASES_DIR}/*.yml").each do |file|
      next if File.basename(file).start_with?("_")

      test_case = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
      test_name = "eval: #{test_case['name']}"

      define_method(test_name) do
        run_meeting_extraction_eval(test_case)
      end
    end

    if Dir.glob("#{CASES_DIR}/*.yml").empty?
      test "no eval cases found" do
        skip "No cases in #{CASES_DIR}"
      end
    end
  end

  private

  def run_meeting_extraction_eval(test_case)
    meeting_title = test_case["meeting_title"]
    expectations = test_case["expectations"] || {}
    verbose = ENV["EVAL_VERBOSE"] == "1"

    # Load transcript
    text = if test_case["transcript_inline"].present?
      test_case["transcript_inline"]
    elsif test_case["transcript_file"].present?
      path = Rails.root.join(test_case["transcript_file"])
      skip "Transcript file not found: #{path}" unless File.exist?(path)
      File.read(path)
    else
      skip "No transcript_inline or transcript_file in test case"
    end

    # Summarize if long
    if text.length > TranscriptSummarizer::CHUNK_TARGET_SIZE
      puts "\n  Summarizing transcript (#{text.length} chars)..." if verbose
      summarizer = TranscriptSummarizer.new(text, meeting_title: meeting_title, verbose: verbose)
      text = summarizer.summarize!
      puts "  Summary: #{text.length} chars" if verbose
    end

    # Extract stories
    puts "\n  Extracting stories from #{meeting_title}..." if verbose
    service = MeetingStoryExtractionService.new(text: text, meeting_title: meeting_title, verbose: verbose)
    clusters = service.extract!

    puts "  Got #{clusters.length} clusters" if verbose

    # Structural expectations
    assert clusters.length >= (expectations["min_clusters"] || 1),
      "Expected at least #{expectations['min_clusters']} clusters, got #{clusters.length}"

    if expectations["max_clusters"]
      assert clusters.length <= expectations["max_clusters"],
        "Expected at most #{expectations['max_clusters']} clusters, got #{clusters.length}"
    end

    # Must-cover count
    if expectations["min_must_cover"]
      must_cover = clusters.count { |c| c.with_indifferent_access[:worthiness_score].to_i >= 80 }
      assert must_cover >= expectations["min_must_cover"],
        "Expected at least #{expectations['min_must_cover']} must-cover (score >= 80), got #{must_cover}"
    end

    # Headline exclusions (generic meeting summaries)
    if expectations["headline_excludes"]
      clusters.each do |c|
        headline = c.with_indifferent_access[:headline].to_s.downcase
        expectations["headline_excludes"].each do |excluded|
          refute headline.include?(excluded.downcase),
            "Headline '#{c.with_indifferent_access[:headline]}' contains excluded pattern '#{excluded}'"
        end
      end
    end

    # Required topics (at least one cluster must match each regex)
    if expectations["required_topics"]
      all_headlines = clusters.map { |c| c.with_indifferent_access[:headline].to_s.downcase }.join(" | ")
      all_briefs = clusters.map { |c| c.with_indifferent_access[:editorial_brief].to_s.downcase }.join(" | ")
      combined = "#{all_headlines} #{all_briefs}"

      expectations["required_topics"].each do |pattern|
        assert combined.match?(Regexp.new(pattern, Regexp::IGNORECASE)),
          "No cluster matched required topic pattern: #{pattern}\nHeadlines: #{all_headlines}"
      end
    end

    # LLM judge quality check
    if expectations["quality_check"]
      puts "  Running LLM judge..." if verbose
      judge = MeetingStoryExtractionJudge.new
      result = judge.evaluate(clusters: clusters, meeting_title: meeting_title, had_rag_context: true)

      if verbose
        puts "  Judge scores:"
        result[:scores].each do |k, v|
          next unless v.is_a?(Hash)
          puts "    #{k}: #{v['score'] || v[:score]}/10 — #{v['reasoning'] || v[:reasoning]}"
        end
        puts "  Overall: #{result[:overall]}/10, Pass: #{result[:pass]}"
      end

      if result[:failures].any?
        puts "  Judge failures:" if verbose
        result[:failures].each { |f| puts "    ✗ #{f}" } if verbose
      end

      assert result[:pass], "LLM judge failed:\n#{result[:failures].join("\n")}"
    end
  end
end
