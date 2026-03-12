# frozen_string_literal: true

# Summarizes eval critiques into actionable voice prompt recommendations.
# Uses Haiku for speed/cost (~$0.01 per summary across all test cases).
#
# Input: rich_results hash from EvalResultStorage.build_rich_results
# Output: hash with recommendations and recurring patterns
class EvalCritiqueSummarizer
  def initialize(rich_results)
    @results = rich_results
  end

  # Returns: { "recommendations" => [...], "patterns" => [...], "raw_summary" => "..." }
  def summarize
    critiques = collect_critiques
    return nil if critiques.empty?

    prompt = build_prompt(critiques)
    response = llm.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: :user, content: prompt }],
      max_tokens: 2500
    )

    parse_response(response[:content])
  rescue => e
    Rails.logger.warn "[EvalCritiqueSummarizer] Failed: #{e.message}"
    nil
  end

  private

  SYSTEM_PROMPT = <<~PROMPT.freeze
    You are an editorial quality analyst reviewing AI-generated writing evaluations.
    You receive critiques from two judges evaluating blog posts written by an AI voice:
    - PG APPROVAL: A Paul Graham-style editor focused on argument quality, originality, and tightness
    - BERKELEY READER: A skeptical progressive reader testing whether the piece persuades outside its base

    Your job: distill the critiques into actionable recommendations for improving the AI writing voice/prompt.

    CRITICAL: FAILED test cases are the highest-priority signal. They mean the writing quality fell
    below the minimum bar. Diagnose exactly WHY each failed — what specific quality was missing or
    wrong — and what concrete prompt changes would fix it. Passing tests with low scores (< 70%)
    are also important: they barely cleared the bar and could easily regress.

    Focus on RECURRING patterns, not one-off issues. Be specific and direct.
  PROMPT

  def collect_critiques
    test_cases = @results["test_cases"] || []
    collected = test_cases.filter_map do |tc|
      critiques = tc["critiques"] || {}
      failures = tc["failures"] || []
      # Include if has critiques OR failures — failures without critiques still need analysis
      next if critiques.empty? && failures.empty?

      {
        title: tc["title"] || tc["name"],
        passed: tc["passed"],
        scores: tc["scores"],
        critiques: critiques,
        failures: failures
      }
    end
    # Sort failed tests first — they're the most actionable signal
    collected.sort_by { |tc| tc[:passed] ? 1 : 0 }
  end

  def build_prompt(critiques)
    summary = @results["summary"] || {}
    averages = @results["averages"] || {}
    failed_count = critiques.count { |tc| !tc[:passed] }

    parts = []
    parts << "## Eval Summary"
    parts << "#{summary["passed"]}/#{summary["total"]} passed | #{summary["tier"]} tier"
    parts << "Average scores: #{averages.map { |k, v| "#{k}=#{(v * 100).round}%" }.join(", ")}"
    parts << "**#{failed_count} FAILED** — these need immediate attention" if failed_count > 0
    parts << ""

    critiques.each_with_index do |tc, i|
      status = tc[:passed] ? "PASS" : "*** FAIL ***"
      parts << "### #{i + 1}. #{tc[:title]} (#{status})"
      scores = tc[:scores]&.select { |k, _| %w[pg_approval berkeley_reader].include?(k) } || {}
      parts << "Scores: #{scores.map { |k, v| "#{k}=#{(v * 100).round}%" }.join(", ")}" if scores.any?
      if tc[:failures]&.any?
        parts << "FAILURE REASONS:"
        tc[:failures].each { |f| parts << "  - #{f}" }
      end
      tc[:critiques].each do |judge, text|
        parts << "[#{judge.upcase.tr('_', ' ')}] #{text}"
      end
      parts << ""
    end

    parts << "---"
    parts << "Analyze the critiques above and respond in this exact format:"
    parts << ""
    if failed_count > 0
      parts << "FAILURE ANALYSIS:"
      parts << "(For EACH failed test, use this exact format:)"
      parts << ""
      parts << "[Test Name]:"
      parts << "WHY: (1-2 sentences explaining the root cause — what specific quality was missing or wrong)"
      parts << "FIX 1: (specific, actionable change to the writing voice prompt)"
      parts << "FIX 2: (another specific fix)"
      parts << "FIX 3: (another specific fix)"
      parts << "FIX 4: (another specific fix)"
      parts << "FIX 5: (another specific fix)"
      parts << ""
      parts << "(Each fix should be concrete enough to add as a writing rule. Be specific — not 'improve quality' but 'add a contrarian thesis statement in the first paragraph'.)"
      parts << ""
    end
    parts << "PATTERNS:"
    parts << "- (list 3-5 recurring issues seen across multiple test cases)"
    parts << ""
    parts << "RECOMMENDATIONS:"
    parts << "- (list 3-5 specific, actionable changes to the writing voice prompt)"
    parts << "  (each should be concrete enough to add as a writing rule)"
    parts << "  (prioritize fixes for FAILED tests first)"
    parts << ""
    parts << "STRENGTHS:"
    parts << "- (list 2-3 things the voice consistently does well — keep doing these)"

    parts.join("\n")
  end

  def parse_response(text)
    return nil if text.blank?

    sections = { "failure_analysis" => [], "patterns" => [], "recommendations" => [], "strengths" => [] }
    current = nil
    current_failure = nil

    text.each_line do |line|
      stripped = line.strip
      next if stripped.empty? && current != "failure_analysis"

      if stripped.match?(/^FAILURE ANALYSIS:/i)
        current = "failure_analysis"
        current_failure = nil
      elsif stripped.match?(/^PATTERNS:/i)
        # Flush last failure block
        flush_failure(sections, current_failure)
        current_failure = nil
        current = "patterns"
      elsif stripped.match?(/^RECOMMENDATIONS:/i)
        flush_failure(sections, current_failure)
        current_failure = nil
        current = "recommendations"
      elsif stripped.match?(/^STRENGTHS:/i)
        flush_failure(sections, current_failure)
        current_failure = nil
        current = "strengths"
      elsif current == "failure_analysis"
        # Parse structured failure blocks: [Test Name]:, WHY:, FIX N:
        if (m = stripped.match(/^\[(.+)\]:?\s*$/))
          flush_failure(sections, current_failure)
          current_failure = { "test" => m[1].strip, "why" => nil, "fixes" => [] }
        elsif !stripped.match?(/^(WHY|FIX\s*\d+):/i) && (m = stripped.match(/^(.+?):\s*$/))
          flush_failure(sections, current_failure)
          current_failure = { "test" => m[1].strip, "why" => nil, "fixes" => [] }
        elsif stripped.match?(/^WHY:\s*(.+)/i)
          current_failure ||= { "test" => "Unknown", "why" => nil, "fixes" => [] }
          current_failure["why"] = $1.strip
        elsif stripped.match?(/^FIX\s*\d+:\s*(.+)/i)
          current_failure ||= { "test" => "Unknown", "why" => nil, "fixes" => [] }
          current_failure["fixes"] << $1.strip
        elsif stripped.start_with?("- ") && current_failure.nil?
          # Fallback: plain bullet under failure analysis (legacy format)
          sections["failure_analysis"] << stripped.sub(/^- /, "").strip
        end
      elsif current && stripped.start_with?("- ")
        sections[current] << stripped.sub(/^- /, "").strip
      end
    end

    flush_failure(sections, current_failure)
    sections["raw_summary"] = text
    sections
  end

  def flush_failure(sections, failure)
    return unless failure
    sections["failure_analysis"] << failure
  end

  def llm
    @llm ||= LlmClient.new(
      adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    )
  end
end
