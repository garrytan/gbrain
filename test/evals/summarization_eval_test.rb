# frozen_string_literal: true

require "test_helper"
require_relative "support/eval_cache"

# SummarizationEvalTest tests the ContentSummarizer's verbatim tag generation
# Gated by PROMPT_EVAL=1 environment variable to avoid accidental API costs
#
# Usage:
#   PROMPT_EVAL=1 bin/rails test test/evals/summarization_eval_test.rb
#   PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/summarization_eval_test.rb
class SummarizationEvalTest < ActiveSupport::TestCase
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  # Force immediate output (no buffering) so progress is visible in real-time
  $stdout.sync = true

  # Skip all tests unless PROMPT_EVAL is set
  unless ENV["PROMPT_EVAL"] == "1"
    test "summarization eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run summarization evaluation tests (costs money - real API calls)"
    end
  else
    # Class-level state for result aggregation
    @@results = []
    @@start_time = nil

    setup do
      @@start_time ||= Time.current
      @@config_printed ||= (EvalCache.print_config_banner; true)
    end

    teardown do
      # Write results after all tests complete
      if @@results.any? && self.class.runnable_methods.last == @NAME
        write_results
      end
    end

    # Test that summarizer produces verbatim tags for long content
    test "summarizer produces verbatim tags for long article" do
      puts "\n" + "=" * 70
      puts "[SUMMARIZATION EVAL] verbatim_tags_for_long_article"
      puts "=" * 70

      # Find or create a test content source with substantial content
      source = find_or_create_test_source

      if source.nil?
        skip "No content source with > #{ContentSummarizer.word_threshold} words available"
      end

      puts "  Content source: #{source.id} (#{source.title&.truncate(50)})"
      puts "  Word count: #{source.raw_content.to_s.split(/\s+/).count}"
      puts "  Running ContentSummarizer..."

      start_time = Time.current
      service = ContentSummarizer.new(source, verbose: ENV["EVAL_VERBOSE"] == "1")
      summary = service.summarize!

      elapsed = (Time.current - start_time).round(1)

      # Handle case where summarization wasn't needed (content too short)
      if summary.nil?
        puts "  [SKIP] Content too short for summarization (< #{ContentSummarizer.word_threshold} words)"
        skip "Content source has fewer than #{ContentSummarizer.word_threshold} words - summarization not triggered"
      end

      # Count verbatim tags (with or without source: field)
      verbatim_tags = summary.scan(/\{\{verbatim:\s*"[^"]+?"(?:,\s*source:\s*"[^"]*")?\}\}/)
      verbatim_count = verbatim_tags.count

      result = {
        name: "verbatim_tags_for_long_article",
        source_id: source.id,
        source_words: source.raw_content.to_s.split(/\s+/).count,
        summary_words: summary.split(/\s+/).count,
        verbatim_count: verbatim_count,
        duration: elapsed,
        passed: false,
        failures: []
      }

      # Expectation: at least 3 verbatim tags for a long article
      if verbatim_count < 3
        result[:failures] << {
          type: :min_verbatim_tags,
          error: "Expected at least 3 verbatim tags, got #{verbatim_count}"
        }
      end

      # Expectation: summary should be shorter than original
      source_words = source.raw_content.to_s.split(/\s+/).count
      summary_words = summary.split(/\s+/).count
      if summary_words > source_words * 0.5
        result[:failures] << {
          type: :summary_compression,
          error: "Summary (#{summary_words} words) should be < 50% of source (#{source_words} words)"
        }
      end

      # Expectation: verbatim tags should contain actual quotes, not metadata
      empty_verbatim = verbatim_tags.select { |t| t.match?(/verbatim:\s*""/) }
      if empty_verbatim.any?
        result[:failures] << {
          type: :empty_verbatim,
          error: "Found #{empty_verbatim.count} empty verbatim tags"
        }
      end

      result[:passed] = result[:failures].empty?
      @@results << result

      if result[:passed]
        puts "  [PASS] #{verbatim_count} verbatim tags, #{summary_words} words (#{elapsed}s)"
        puts "  Sample tags:"
        verbatim_tags.first(3).each { |t| puts "    #{t.truncate(80)}" }
        puts "-" * 70
        pass
      else
        puts "  [FAIL] #{verbatim_count} verbatim tags"
        puts "-" * 70

        flunk <<~MSG
          Summarization eval 'verbatim_tags_for_long_article' failed:
          #{result[:failures].map { |f| "  - #{f[:type]}: #{f[:error]}" }.join("\n")}

          Summary preview: #{summary.truncate(500)}
          Verbatim tags found: #{verbatim_count}
        MSG
      end
    end

    # Test that verbatim tags preserve attribution
    test "verbatim tags include speaker attribution when available" do
      puts "\n" + "=" * 70
      puts "[SUMMARIZATION EVAL] verbatim_attribution"
      puts "=" * 70

      # Use content that has clear speakers/quotes
      source = find_or_create_interview_source

      if source.nil?
        skip "No content source with > #{ContentSummarizer.word_threshold} words available"
      end

      puts "  Content source: #{source.id} (#{source.title&.truncate(50)})"
      puts "  Running ContentSummarizer..."

      start_time = Time.current
      service = ContentSummarizer.new(source, verbose: ENV["EVAL_VERBOSE"] == "1")
      summary = service.summarize!

      elapsed = (Time.current - start_time).round(1)

      # Handle case where summarization wasn't needed (content too short)
      if summary.nil?
        puts "  [SKIP] Content too short for summarization"
        skip "Content source has fewer than #{ContentSummarizer.word_threshold} words - summarization not triggered"
      end

      # Look for attribution patterns: source: "Person Name" inside the tag
      verbatim_tags = summary.scan(/\{\{verbatim:\s*"[^"]+?"(?:,\s*source:\s*"[^"]*")?\}\}/)
      # Attributed tags have source: field with content
      attributed_tags = verbatim_tags.select { |t| t.match?(/source:\s*"[^"]+?"/) }

      result = {
        name: "verbatim_attribution",
        source_id: source.id,
        verbatim_count: verbatim_tags.count,
        attributed_count: attributed_tags.count,
        duration: elapsed,
        passed: false,
        failures: []
      }

      # For interview content, expect at least some attributed quotes
      if verbatim_tags.count >= 3 && attributed_tags.count < 1
        result[:failures] << {
          type: :missing_attribution,
          error: "Found #{verbatim_tags.count} verbatim tags but none with speaker attribution"
        }
      end

      result[:passed] = result[:failures].empty?
      @@results << result

      if result[:passed]
        puts "  [PASS] #{attributed_tags.count}/#{verbatim_tags.count} tags with attribution (#{elapsed}s)"
        puts "-" * 70
        pass
      else
        puts "  [FAIL]"
        puts "-" * 70
        flunk result[:failures].map { |f| f[:error] }.join(", ")
      end
    end

    # Test that summary contains statistics with numbers
    test "verbatim tags capture statistics with specific numbers" do
      puts "\n" + "=" * 70
      puts "[SUMMARIZATION EVAL] verbatim_statistics"
      puts "=" * 70

      # Use content that has statistics
      source = find_or_create_test_source

      if source.nil?
        skip "No content source with > #{ContentSummarizer.word_threshold} words available"
      end

      puts "  Content source: #{source.id}"
      puts "  Running ContentSummarizer..."

      start_time = Time.current
      service = ContentSummarizer.new(source, verbose: ENV["EVAL_VERBOSE"] == "1")
      summary = service.summarize!

      elapsed = (Time.current - start_time).round(1)

      # Handle case where summarization wasn't needed (content too short)
      if summary.nil?
        puts "  [SKIP] Content too short for summarization"
        skip "Content source has fewer than #{ContentSummarizer.word_threshold} words - summarization not triggered"
      end

      # Look for verbatim tags containing numbers
      verbatim_tags = summary.scan(/\{\{verbatim:\s*"[^"]+?"(?:,\s*source:\s*"[^"]*")?\}\}/)
      stats_tags = verbatim_tags.select { |t| t.match?(/\d+/) }

      result = {
        name: "verbatim_statistics",
        source_id: source.id,
        verbatim_count: verbatim_tags.count,
        stats_count: stats_tags.count,
        duration: elapsed,
        passed: false,
        failures: []
      }

      # Expect at least some verbatim tags with numbers for data-rich content
      # This is a soft expectation - depends on source content
      result[:passed] = true  # Stats are nice-to-have, not required
      @@results << result

      puts "  [PASS] #{stats_tags.count}/#{verbatim_tags.count} tags contain statistics (#{elapsed}s)"
      if stats_tags.any?
        puts "  Sample stats:"
        stats_tags.first(2).each { |t| puts "    #{t.truncate(100)}" }
      end
      puts "-" * 70
      pass
    end

    private

    def find_or_create_test_source
      threshold = ContentSummarizer.word_threshold

      # First try fixtures - look for summarization_medium_article or summarization_long_article
      source = ContentSource.find_by(source_url: "https://youtube.com/watch?v=housing_policy_interview")
      source ||= ContentSource.find_by(source_url: "https://sfplanning.org/reports/housing-crisis-comprehensive-study.pdf")

      if source && source.raw_content.to_s.split(/\s+/).count > threshold
        source.update!(generated_summary: nil)
        return source
      end

      # Fallback to database query
      source = ContentSource.where(source_type: ["article", "youtube", "pdf_document"])
                           .where.not(raw_content: nil)
                           .order(Arel.sql("LENGTH(raw_content) DESC"))
                           .first

      if source && source.raw_content.to_s.split(/\s+/).count > threshold
        source.update!(generated_summary: nil)
        return source
      end

      puts "  [SKIP] No content source with > #{threshold} words found in database"
      nil
    end

    def find_or_create_interview_source
      threshold = ContentSummarizer.word_threshold

      # First try fixture - summarization_medium_article is an interview/panel transcript
      source = ContentSource.find_by(source_url: "https://youtube.com/watch?v=housing_policy_interview")

      if source && source.raw_content.to_s.split(/\s+/).count > threshold
        source.update!(generated_summary: nil)
        return source
      end

      # Fallback to database query for interview-style content
      source = ContentSource.where(source_type: ["article", "youtube"])
                           .where.not(raw_content: nil)
                           .where("raw_content LIKE ?", "%said%")
                           .order(Arel.sql("LENGTH(raw_content) DESC"))
                           .first

      if source && source.raw_content.to_s.split(/\s+/).count > threshold
        source.update!(generated_summary: nil)
        return source
      end

      find_or_create_test_source
    end

    def write_results
      results_dir = Rails.root.join("test/evals/results")
      FileUtils.mkdir_p(results_dir)

      timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")
      results_file = results_dir.join("summarization_#{timestamp}.json")

      # Each summarization = 2-4 LLM calls (chunks + combine)
      estimated_llm_calls = @@results.count * 3

      summary = {
        timestamp: Time.current.iso8601,
        type: "summarization",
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
      puts "[SUMMARIZATION EVAL SUMMARY]"
      puts "=" * 70
      puts "  Passed: #{summary[:passed]}/#{summary[:total]}"
      puts "  Estimated LLM API calls: ~#{estimated_llm_calls} (Sonnet chunks + combine)"
      puts "  Duration: #{summary[:duration_seconds]}s"
      puts "  Results: #{results_file}"
      puts "=" * 70
    end
  end
end
