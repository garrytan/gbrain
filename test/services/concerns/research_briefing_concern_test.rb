require "test_helper"

class ResearchBriefingConcernTest < ActiveSupport::TestCase
  # Test harness: include the concern in a test class with controllable state
  class TestFormatter
    include ResearchBriefingConcern

    attr_accessor :research_briefing, :outline

    def initialize(research_briefing: nil, outline: nil)
      @research_briefing = research_briefing
      @outline = outline
    end
  end

  def full_briefing
    {
      "topic_summary" => "LA's water infrastructure faces unprecedented challenges after the January 2025 fires.",
      "sections" => [
        {
          "title" => "Water Infrastructure Failures",
          "summary" => "Multiple hydrants failed during the Palisades fire due to aging pipes.",
          "items" => [
            {
              "type" => "statistic",
              "content" => "142 hydrants had insufficient pressure during the Palisades fire",
              "source_url" => "https://latimes.com/fires/hydrants",
              "source_label" => "LA Times"
            },
            {
              "type" => "quote",
              "content" => "We knew the pipes were failing but lacked funding to replace them",
              "source_url" => "https://x.com/dwpchief/status/123",
              "source_label" => "@dwpchief",
              "speaker" => "Anselmo Collins"
            }
          ]
        },
        {
          "title" => "Budget and Fiscal Analysis",
          "summary" => "DWP diverted $200M to non-infrastructure priorities over 5 years.",
          "items" => [
            {
              "type" => "statistic",
              "content" => "$200M diverted from infrastructure to DEI and transfer payments 2019-2024",
              "source_url" => "https://controller.lacity.org/budget",
              "source_label" => "LA Controller"
            }
          ]
        }
      ],
      "key_figures" => [
        {
          "name" => "Anselmo Collins",
          "role" => "DWP Chief of Water Operations",
          "key_facts" => ["Oversaw water infrastructure during the fires", "Admitted to deferred maintenance"],
          "key_quotes" => ["We knew the pipes were failing but lacked funding to replace them"],
          "source_urls" => ["https://x.com/dwpchief/status/123"]
        }
      ],
      "open_questions" => [
        {
          "question" => "How much of the $200M was discretionary vs mandated?",
          "context" => "Budget categorization is disputed by DWP and the Controller's office"
        }
      ],
      "narrative_threads" => [
        {
          "angle" => "Infrastructure neglect directly caused fire deaths",
          "supporting_evidence" => ["142 hydrants failed", "Maintenance backlog of $3B"],
          "potential_strength" => "strong"
        },
        {
          "angle" => "DEI spending came at the cost of safety",
          "supporting_evidence" => ["Budget transfer data shows reallocation"],
          "potential_strength" => "speculative"
        }
      ]
    }
  end

  def outline_with_sections
    {
      sections: [
        { header: "The Water Infrastructure Crisis" },
        { header: "Budget Priorities and Fiscal Mismanagement" },
        { header: "What Comes Next" }
      ]
    }
  end

  setup do
    @formatter = TestFormatter.new
  end

  # ─────────────────────────────────────────────────────────
  # format_research_briefing — type guards and fallback
  # ─────────────────────────────────────────────────────────

  test "returns nil when briefing is nil" do
    @formatter.research_briefing = nil
    assert_nil @formatter.format_research_briefing
  end

  test "returns nil when briefing is a String (type guard)" do
    @formatter.research_briefing = "not a hash"
    assert_nil @formatter.format_research_briefing
  end

  test "returns nil when briefing is empty hash" do
    @formatter.research_briefing = {}
    assert_nil @formatter.format_research_briefing
  end

  test "returns nil when briefing has structure but all content sections are blank" do
    @formatter.research_briefing = {
      "sections" => [], "key_figures" => [], "open_questions" => [],
      "narrative_threads" => [], "topic_summary" => nil
    }
    assert_nil @formatter.format_research_briefing
  end

  test "returns formatted markdown with full briefing" do
    @formatter.research_briefing = full_briefing
    @formatter.outline = outline_with_sections
    output = @formatter.format_research_briefing

    assert_kind_of String, output
    assert_includes output, "## Research Briefing (Structured Evidence from Phase 1b)"
    assert_includes output, "### Topic Overview"
    assert_includes output, "LA's water infrastructure"
    assert_includes output, "### Evidence by Theme"
    assert_includes output, "### Key Figures"
    assert_includes output, "### Research Gaps"
    assert_includes output, "### Narrative Threads"
    assert_includes output, "### How to Use This Briefing"
  end

  test "includes topic_summary only when sections empty" do
    @formatter.research_briefing = { "topic_summary" => "A brief summary.", "sections" => [] }
    output = @formatter.format_research_briefing

    assert_includes output, "### Topic Overview"
    assert_includes output, "A brief summary."
    refute_includes output, "### Evidence by Theme"
    refute_includes output, "### How to Use This Briefing"
  end

  # ─────────────────────────────────────────────────────────
  # map_evidence_to_outline_sections
  # ─────────────────────────────────────────────────────────

  test "maps briefing sections to matching outline sections by word overlap" do
    @formatter.research_briefing = full_briefing
    @formatter.outline = outline_with_sections
    output = @formatter.format_research_briefing

    # "Water Infrastructure Failures" should match "The Water Infrastructure Crisis"
    assert_includes output, "Evidence for Section 1: The Water Infrastructure Crisis"
    assert_includes output, "142 hydrants"

    # "Budget and Fiscal Analysis" should match "Budget Priorities and Fiscal Mismanagement"
    assert_includes output, "Evidence for Section 2: Budget Priorities and Fiscal Mismanagement"
    assert_includes output, "$200M diverted"
  end

  test "unmatched briefing sections go in Additional Evidence" do
    briefing = full_briefing
    # Add a section that won't match any outline section
    briefing["sections"] << {
      "title" => "Community Response and Activism",
      "summary" => "Grassroots organizing emerged after the fires.",
      "items" => [{ "type" => "story", "content" => "Neighbors formed bucket brigades", "source_url" => "https://example.com", "source_label" => "Example" }]
    }
    @formatter.research_briefing = briefing
    @formatter.outline = outline_with_sections
    output = @formatter.format_research_briefing

    assert_includes output, "Additional Evidence (not matched to outline sections)"
    assert_includes output, "Community Response and Activism"
  end

  test "formats all sections when no outline present" do
    @formatter.research_briefing = full_briefing
    @formatter.outline = nil
    output = @formatter.format_research_briefing

    assert_includes output, "Water Infrastructure Failures"
    assert_includes output, "Budget and Fiscal Analysis"
    # Should NOT have "Evidence for Section" headers
    refute_includes output, "Evidence for Section"
  end

  # ─────────────────────────────────────────────────────────
  # format_figure_profiles
  # ─────────────────────────────────────────────────────────

  test "formats key figures with role, facts, quotes, and sources" do
    @formatter.research_briefing = full_briefing
    output = @formatter.format_research_briefing

    assert_includes output, "**Anselmo Collins** — DWP Chief of Water Operations"
    assert_includes output, "Oversaw water infrastructure during the fires"
    assert_includes output, "We knew the pipes were failing"
  end

  test "skips figures with missing name" do
    briefing = full_briefing
    briefing["key_figures"] << { "name" => nil, "role" => "Ghost", "key_facts" => [], "source_urls" => [] }
    @formatter.research_briefing = briefing
    output = @formatter.format_research_briefing

    refute_includes output, "Ghost"
  end

  test "skips key_figures section when empty" do
    briefing = full_briefing
    briefing["key_figures"] = []
    @formatter.research_briefing = briefing
    output = @formatter.format_research_briefing

    refute_includes output, "### Key Figures"
  end

  # ─────────────────────────────────────────────────────────
  # format_gap_guards
  # ─────────────────────────────────────────────────────────

  test "formats open questions as gap guards" do
    @formatter.research_briefing = full_briefing
    output = @formatter.format_research_briefing

    assert_includes output, "### Research Gaps (DO NOT overstate these areas)"
    assert_includes output, "How much of the $200M was discretionary vs mandated?"
    assert_includes output, "Budget categorization is disputed"
  end

  test "skips gap guards when open_questions nil" do
    briefing = full_briefing
    briefing.delete("open_questions")
    @formatter.research_briefing = briefing
    output = @formatter.format_research_briefing

    refute_includes output, "### Research Gaps"
  end

  test "skips gap guards when open_questions empty" do
    briefing = full_briefing
    briefing["open_questions"] = []
    @formatter.research_briefing = briefing
    output = @formatter.format_research_briefing

    refute_includes output, "### Research Gaps"
  end

  # ─────────────────────────────────────────────────────────
  # format_narrative_threads
  # ─────────────────────────────────────────────────────────

  test "formats narrative threads with strength ratings" do
    @formatter.research_briefing = full_briefing
    output = @formatter.format_research_briefing

    assert_includes output, "[STRONG] Infrastructure neglect directly caused fire deaths"
    assert_includes output, "assert confidently"
    assert_includes output, "[SPECULATIVE] DEI spending came at the cost of safety"
    assert_includes output, "hedge"
  end

  test "includes supporting evidence for narrative threads" do
    @formatter.research_briefing = full_briefing
    output = @formatter.format_research_briefing

    assert_includes output, "142 hydrants failed"
    assert_includes output, "Maintenance backlog of $3B"
  end

  test "skips narrative threads when nil" do
    briefing = full_briefing
    briefing.delete("narrative_threads")
    @formatter.research_briefing = briefing
    output = @formatter.format_research_briefing

    refute_includes output, "### Narrative Threads"
  end

  # ─────────────────────────────────────────────────────────
  # Evidence item formatting
  # ─────────────────────────────────────────────────────────

  test "formats items with type tags, source URLs, and speaker" do
    @formatter.research_briefing = full_briefing
    @formatter.outline = outline_with_sections
    output = @formatter.format_research_briefing

    assert_includes output, "[statistic] 142 hydrants"
    assert_includes output, "(Source: LA Times)"
    assert_includes output, "[quote] We knew the pipes were failing"
    assert_includes output, "Anselmo Collins"
  end

  # ─────────────────────────────────────────────────────────
  # Advocacy organization flagging
  # ─────────────────────────────────────────────────────────

  test "flags advocacy org source URL in formatted output" do
    briefing = full_briefing
    briefing["sections"][0]["items"] << {
      "type" => "claim",
      "content" => "GrowSF endorsed the measure",
      "source_url" => "https://growsf.org/endorsements",
      "source_label" => "GrowSF"
    }
    @formatter.research_briefing = briefing
    @formatter.outline = outline_with_sections
    output = @formatter.format_research_briefing

    assert_includes output, "ADVOCACY: GrowSF (center-right political committee)"
  end

  test "does not flag non-advocacy source URL" do
    @formatter.research_briefing = full_briefing
    @formatter.outline = outline_with_sections
    output = @formatter.format_research_briefing

    refute_includes output, "ADVOCACY"
  end

  test "does not crash on malformed source URL" do
    briefing = full_briefing
    briefing["sections"][0]["items"] << {
      "type" => "claim",
      "content" => "Some fact",
      "source_url" => "not a url at all ://",
      "source_label" => "Unknown"
    }
    @formatter.research_briefing = briefing
    output = @formatter.format_research_briefing

    assert_kind_of String, output
    refute_includes output, "ADVOCACY"
  end

  test "flags subdomain of advocacy org" do
    briefing = full_briefing
    briefing["sections"][0]["items"] << {
      "type" => "claim",
      "content" => "Blog post from GrowSF",
      "source_url" => "https://blog.growsf.org/some-post",
      "source_label" => "GrowSF Blog"
    }
    @formatter.research_briefing = briefing
    @formatter.outline = outline_with_sections
    output = @formatter.format_research_briefing

    assert_includes output, "ADVOCACY: GrowSF"
  end

  test "does not flag similar domain that is not advocacy org" do
    briefing = full_briefing
    briefing["sections"][0]["items"] << {
      "type" => "claim",
      "content" => "Not actually GrowSF",
      "source_url" => "https://notgrowsf.org/article",
      "source_label" => "Not GrowSF"
    }
    @formatter.research_briefing = briefing
    @formatter.outline = outline_with_sections
    output = @formatter.format_research_briefing

    refute_includes output, "ADVOCACY: GrowSF"
  end

  # ─────────────────────────────────────────────────────────
  # Briefing usage instructions
  # ─────────────────────────────────────────────────────────

  test "includes usage instructions" do
    @formatter.research_briefing = full_briefing
    output = @formatter.format_research_briefing

    assert_includes output, "Every statistic or factual claim MUST be cited using"
    assert_includes output, "Research Gaps listed above"
    assert_includes output, "Use ALL matched evidence"
  end

  # ─────────────────────────────────────────────────────────
  # Integration: format_research_context prefers briefing
  # ─────────────────────────────────────────────────────────

  test "PostPromptBuilder format_research_context uses briefing when present" do
    bundle = content_bundles(:thread_bundle)
    builder = PostPromptBuilder.new(
      bundle,
      research: { prior_takes: [{ topic: "test", position: "test" }] },
      research_briefing: full_briefing
    )

    output = builder.send(:format_research_context)
    assert_includes output, "## Research Briefing (Structured Evidence from Phase 1b)"
    refute_includes output, "## Research Context (from Phase 1)"
  end

  test "PostPromptBuilder format_research_context falls back to flat when briefing nil" do
    bundle = content_bundles(:thread_bundle)
    builder = PostPromptBuilder.new(
      bundle,
      research: { prior_takes: [{ topic: "Housing", position: "Build more" }] },
      research_briefing: nil
    )

    output = builder.send(:format_research_context)
    assert_includes output, "## Research Context (from Phase 1)"
    refute_includes output, "## Research Briefing"
  end

  test "PostPromptBuilder format_research_context falls back when briefing is invalid type" do
    bundle = content_bundles(:thread_bundle)
    builder = PostPromptBuilder.new(
      bundle,
      research: { prior_takes: [{ topic: "Housing", position: "Build more" }] },
      research_briefing: "invalid string"
    )

    output = builder.send(:format_research_context)
    assert_includes output, "## Research Context (from Phase 1)"
    refute_includes output, "## Research Briefing"
  end
end
