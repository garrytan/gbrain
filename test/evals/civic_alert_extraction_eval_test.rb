# frozen_string_literal: true

require "test_helper"
require_relative "judges/civic_alert_extraction_judge"
require_relative "support/eval_cache"

# EVAL TEST - Makes real LLM API calls
# Run with: PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/civic_alert_extraction_eval_test.rb
#
# Evaluates civic alert extraction: forward-looking CTAs with deadlines,
# concrete actions, and issue framing.
#
# REAL USE CASES identified by Jamie (2026-04-08):
#   Case 1: Planning Commission Mar 19 — housing plan adoption CTA
#   Case 2: Planning Commission Mar 19 — Van Ness/Market housing project CTA
#   Case 3: SFMTA Apr 7 — upcoming public comment opportunity CTA
#   Case 4 (negative): Procedural consent calendar — 0 alerts
#   Case 5 (negative): Backward-looking only — 0 alerts

class CivicAlertExtractionEvalTest < ActiveSupport::TestCase
  CASES_DIR = Rails.root.join("test/evals/cases/civic_alert_extraction")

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
      test_name = "test_eval: #{test_case['name']}"

      define_method(test_name) do
        run_civic_alert_eval(test_case)
      end
    end

    if Dir.glob("#{CASES_DIR}/*.yml").empty?
      test "no eval cases found" do
        skip "No cases in #{CASES_DIR}"
      end
    end
  end

  private

  def run_civic_alert_eval(test_case)
    verbose = ENV["EVAL_VERBOSE"] == "1"
    expectations = test_case["expectations"] || {}

    puts "\n  ▶ EVAL: #{test_case['name']}" if verbose
    puts "  Meeting: #{test_case['meeting_title']}" if verbose

    # Resolve content: inline or file
    content = resolve_content(test_case)
    puts "  Content: #{content.length} chars" if verbose

    # Run extraction with the resolved content
    alerts = run_extraction(test_case, content, verbose)
    puts "  Got #{alerts.length} alerts" if verbose

    # --- Structural expectations ---

    if expectations["max_alerts"] == 0
      assert alerts.empty?, "Expected 0 alerts for negative case, got #{alerts.length}:\n#{alerts.map { |a| "  - #{a['headline']}" }.join("\n")}"
      puts "  ✓ Negative case — 0 alerts returned" if verbose
      return
    end

    if expectations["min_alerts"]
      assert alerts.length >= expectations["min_alerts"],
        "Expected at least #{expectations['min_alerts']} alerts, got #{alerts.length}"
    end

    if expectations["max_alerts"]
      assert alerts.length <= expectations["max_alerts"],
        "Expected at most #{expectations['max_alerts']} alerts, got #{alerts.length}"
    end

    # --- Forward-looking check ---
    if expectations["all_forward_looking"]
      alerts.each do |a|
        headline = a["headline"].to_s
        summary = a["summary"].to_s
        # Backward-looking signals in headline = failure
        refute headline.match?(/\bapproved\b|\bpassed\b|\bvoted\b|\bsigned\b/i) &&
               !headline.match?(/upcoming|next|coming|attend|show up|deadline|submit/i),
          "Alert appears backward-looking: #{headline}"
      end
    end

    # --- Headline exclusions ---
    if expectations["headline_excludes"]
      alerts.each do |a|
        headline = a["headline"].to_s.downcase
        expectations["headline_excludes"].each do |excluded|
          # Only flag if the headline is PURELY backward-looking (contains excluded word
          # but no forward-looking language)
          next unless headline.include?(excluded.downcase)
          has_forward = headline.match?(/upcoming|next|coming|attend|show up|deadline|submit|weigh in|push back|chance/i)
          refute !has_forward,
            "Headline '#{a['headline']}' contains backward-looking '#{excluded}' with no forward action"
        end
      end
    end

    # --- Required topics ---
    if expectations["required_topics"]
      all_text = alerts.map { |a|
        [a["headline"], a["summary"], a["cta_text"], a["issue_framing"]].compact.join(" ")
      }.join(" | ").downcase

      expectations["required_topics"].each do |pattern|
        assert all_text.match?(Regexp.new(pattern, Regexp::IGNORECASE)),
          "No alert matched required topic pattern: #{pattern}\nAlert headlines: #{alerts.map { |a| a['headline'] }.join(' | ')}"
      end
    end

    # --- Required structured fields ---
    if expectations["required_fields"]
      alerts.each do |a|
        expectations["required_fields"].each do |field|
          assert a[field].present?,
            "Alert '#{a['headline']}' missing required field: #{field}"
        end
      end
    end

    # --- LLM judge quality check ---
    if expectations["quality_check"]
      puts "  Running LLM judge..." if verbose
      judge = CivicAlertExtractionJudge.new
      result = judge.evaluate(
        alerts: alerts,
        meeting_title: test_case["meeting_title"],
        meeting_date: test_case["meeting_date"]
      )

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

    # Print all alerts for verbose review
    if verbose
      puts "\n  ALERTS:"
      alerts.each_with_index do |a, i|
        puts "  #{i + 1}. [#{a['score']}] #{a['headline']}"
        puts "     CTA: #{a['cta_text']}" if a["cta_text"].present?
        puts "     Deadline: #{a['action_deadline']}" if a["action_deadline"].present?
        puts "     Framing: #{a['issue_framing'].to_s.truncate(150)}" if a["issue_framing"].present?
        puts
      end
    end
  end

  def resolve_content(test_case)
    if test_case["content_inline"].present?
      test_case["content_inline"]
    elsif test_case["transcript_file"].present?
      path = Rails.root.join(test_case["transcript_file"])
      skip "Transcript file not found: #{path}" unless File.exist?(path)
      text = File.read(path)
      # Truncate long transcripts to fit in prompt (same as the service does)
      "## Meeting Transcript\n\n#{text.truncate(30_000)}"
    else
      skip "No content_inline or transcript_file in test case"
    end
  end

  # Build a stub meeting + office that the service can use without DB queries.
  # The service's initialize calls meeting.meeting_agenda_items.includes(:channel)
  # which needs an ActiveRecord relation, so we use a real (unsaved) Meeting with
  # a stubbed association.
  def run_extraction(test_case, content, verbose)
    office_title = test_case["office_title"] || test_case["meeting_title"].split(" — ").first
    office = Office.new(title: office_title)
    meeting = Meeting.new(
      title: test_case["meeting_title"],
      starts_at: Time.zone.parse(test_case["meeting_date"]),
      status: "adjourned",
      office: office
    )

    # Stub the association query so the service's initialize doesn't hit the DB
    meeting.define_singleton_method(:meeting_agenda_items) { MeetingAgendaItem.none }

    # Stub transcript for Exa topic extraction (the service reads it for keywords)
    if test_case["transcript_file"]
      transcript_text = File.read(Rails.root.join(test_case["transcript_file"]))
      transcript_cs = OpenStruct.new(ai_readable_content: transcript_text, raw_content: transcript_text)
      meeting.define_singleton_method(:transcript_content_source) { transcript_cs }
    end

    # Stub civic_alerts association for existing alert check
    meeting.define_singleton_method(:civic_alerts) { CivicAlert.none }

    # Use the real service — prompt, Exa discovery, LLM call all go through the service
    service = CivicAlertExtractionService.new(meeting, verbose: verbose)

    # Call the service's internal methods directly (can't call extract! since it persists)
    meeting_content = content
    rag_context = "" # Skip RAG in evals (no ContentChunks in test DB)
    upcoming_hearings = test_case["exa_discovery"] ? service.send(:fetch_upcoming_hearings) : ""
    prompt = service.send(:build_prompt, meeting_content, rag_context, [], upcoming_hearings)

    puts "  Prompt: #{prompt.length} chars" if verbose

    service.send(:call_llm, prompt) || []
  end
end
