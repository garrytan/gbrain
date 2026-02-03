# frozen_string_literal: true

require "test_helper"

# EVAL TEST - Makes real LLM API calls
# Run with: PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/content_summarizer_eval_test.rb
#
# These tests evaluate the quality of ContentSummarizer's output with real content.
# They are expensive and slow - only run when actively working on summarization.

class ContentSummarizerEvalTest < ActiveSupport::TestCase
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 4).to_i, threshold: 0)

  def setup
    skip "Set PROMPT_EVAL=1 to run eval tests (uses real API, costs money)" unless ENV["PROMPT_EVAL"]
    @content_source = content_sources(:long_article)
  end

  test "eval: summarize produces verbatim tags from real content" do
    # Use real content that would benefit from summarization
    @content_source.update!(
      generated_summary: nil,
      word_count: 15000,
      raw_content: <<~CONTENT
        The California Wealth Tax Proposal: A Deep Dive

        San Francisco, CA - A new proposal to tax unrealized capital gains has tech founders worried.

        "If this passes, I'd owe $47 million in taxes on stock I can't sell," said Tony Xu, CEO of DoorDash,
        in an interview last week. The proposal would affect an estimated 0.1% of Californians but could
        generate $22 billion in annual revenue according to the Legislative Analyst's Office.

        The wealth tax would apply to residents with net worth over $50 million, taxing unrealized gains
        at 1.5% annually. Critics argue this could trigger an exodus of wealthy residents to states like
        Texas and Florida that have no state income tax.

        "We've already seen founders relocating their companies," noted venture capitalist Marc Andreessen.
        "This would accelerate that trend dramatically." A recent survey found that 73% of tech founders
        are considering leaving California due to the tax environment.

        Supporters counter that the wealthy have benefited disproportionately from public infrastructure
        and should contribute more. "These billionaires built their wealth using our roads, our educated
        workforce, and our legal system," said Assemblymember Alex Lee, who authored the bill.

        The proposal faces an uphill battle in the legislature, but has energized progressive activists
        who see it as a test case for similar initiatives nationwide.
      CONTENT
    )

    service = ContentSummarizer.new(@content_source, verbose: ENV["EVAL_VERBOSE"].present?)
    result = service.summarize!

    puts "\n=== SUMMARIZATION RESULT ===" if ENV["EVAL_VERBOSE"]
    puts result if ENV["EVAL_VERBOSE"]
    puts "=== END RESULT ===\n" if ENV["EVAL_VERBOSE"]

    # Should produce verbatim tags
    assert_includes result, "{{verbatim:", "Summary should contain verbatim tags"

    # Should capture key quotes with sources
    assert_match(/source:\s*"[^"]+"/i, result, "Should have quotes with source attribution")

    # Should save to source
    assert @content_source.reload.generated_summary.present?
  end

  test "eval: handles long documents with chunking" do
    # Create content that requires multiple chunks (~15k words)
    long_content = (1..200).map do |i|
      <<~PARA
        Section #{i}: This is paragraph number #{i} of the document. It contains important information
        about various policy topics including housing, transportation, and education. The data shows
        that 45% of residents support these initiatives while 32% oppose them. "We need comprehensive
        reform," said Expert #{i}, a professor at UC Berkeley. The implications are significant.
      PARA
    end.join("\n\n")

    @content_source.update!(
      generated_summary: nil,
      word_count: long_content.split(/\s+/).count,
      raw_content: long_content
    )

    service = ContentSummarizer.new(@content_source, verbose: ENV["EVAL_VERBOSE"].present?)
    result = service.summarize!

    puts "\n=== LONG DOC RESULT (#{result.length} chars) ===" if ENV["EVAL_VERBOSE"]
    puts result.truncate(2000) if ENV["EVAL_VERBOSE"]
    puts "=== END RESULT ===\n" if ENV["EVAL_VERBOSE"]

    # Should produce a reasonable summary (not too short, not too long)
    assert result.length > 500, "Summary should be substantial"
    assert result.length < 10000, "Summary should not be excessively long"

    # Should have structure
    assert_includes result, "##", "Summary should have sections"
  end

  test "eval: bundle_context influences summary focus" do
    @content_source.update!(
      generated_summary: nil,
      word_count: 12000,
      raw_content: <<~CONTENT
        Mixed Topics Article

        The article covers three main areas: housing policy, tax reform, and environmental regulations.

        On housing, San Francisco's new zoning laws allow for more density near transit. "This could
        add 50,000 new units," said Planning Director Rich Hillis. The changes affect 30% of the city's
        residential zones.

        Regarding taxes, the state is considering a new bracket for high earners. Revenue estimates
        suggest $5 billion in new funding. "We need this for schools," argued Senator Scott Wiener.

        Environmental rules are also changing. New EV mandates require 35% of new car sales to be
        electric by 2026. "California leads the nation," said Governor Newsom.
      CONTENT
    )

    # With housing context
    service = ContentSummarizer.new(@content_source, bundle_context: "SF housing policy", verbose: ENV["EVAL_VERBOSE"].present?)
    result = service.summarize!

    puts "\n=== HOUSING-FOCUSED RESULT ===" if ENV["EVAL_VERBOSE"]
    puts result if ENV["EVAL_VERBOSE"]
    puts "=== END RESULT ===\n" if ENV["EVAL_VERBOSE"]

    # Housing content should be prominent given the context
    # (This is a soft check - the LLM should prioritize relevant content)
    assert result.present?, "Should produce a summary"
    assert @content_source.reload.generated_summary.present?
  end
end
