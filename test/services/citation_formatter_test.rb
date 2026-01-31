require "test_helper"

class CitationFormatterTest < ActiveSupport::TestCase
  setup do
    @formatter = CitationFormatter.new
    @sources = [
      { title: "Source 1", url: "https://example.com/1" },
      { title: "Source 2", url: "https://example.com/2" },
      { title: "Source 3", url: "https://example.com/3" }
    ]
  end

  # ─────────────────────────────────────────────────────────
  # Basic formatting
  # ─────────────────────────────────────────────────────────

  test "format returns empty string for blank text" do
    assert_equal "", @formatter.format(nil, @sources)
    assert_equal "", @formatter.format("", @sources)
  end

  test "format renders markdown" do
    result = @formatter.format("**Bold text**", @sources)

    assert_includes result, "<strong>"
    assert_includes result, "Bold text"
  end

  test "format converts citation to superscript" do
    result = @formatter.format("Some fact[1] here.", @sources)

    assert_includes result, "<sup"
    assert_includes result, "1"
    assert_includes result, "</sup>"
  end

  # ─────────────────────────────────────────────────────────
  # Citation renumbering
  # ─────────────────────────────────────────────────────────

  test "format renumbers sparse citations" do
    # If only [3] is used, it should become [1]
    result = @formatter.format("A fact[3] from source 3.", @sources)

    assert_includes result, ">1<"
    refute_includes result, ">3<"
  end

  test "format renumbers multiple sparse citations in order of appearance" do
    result = @formatter.format("First[3] then second[1].", @sources)

    # [3] appears first, becomes [1]; [1] appears second, becomes [2]
    # Order of appearance matters
    assert @formatter.citation_display_map[3] == 1
    assert @formatter.citation_display_map[1] == 2
  end

  # ─────────────────────────────────────────────────────────
  # Citation placement
  # ─────────────────────────────────────────────────────────

  test "format moves citation after punctuation" do
    result = @formatter.format("A fact[1].", @sources)

    # Should become "A fact.<sup>1</sup>" not "A fact<sup>1</sup>."
    # Check that the period appears before the citation
    assert_match(/fact\.\s*<sup/, result)
  end

  test "format handles multiple citations before punctuation" do
    result = @formatter.format("A fact[1][2]:", @sources)

    # Both citations should move after the colon
    assert_match(/:.*<sup.*1.*<\/sup>.*<sup.*2.*<\/sup>/m, result)
  end

  # ─────────────────────────────────────────────────────────
  # Adjacent citations
  # ─────────────────────────────────────────────────────────

  test "format comma-delimits adjacent citations" do
    result = @formatter.format("Multiple sources[1][2][3].", @sources)

    # Should have commas between the superscripts
    assert_includes result, ", "
  end

  # ─────────────────────────────────────────────────────────
  # Invalid citations
  # ─────────────────────────────────────────────────────────

  test "format removes citations out of range" do
    result = @formatter.format("Invalid citation[99].", @sources)

    refute_includes result, "99"
    refute_includes result, "[99]"
  end

  test "format removes zero citations" do
    result = @formatter.format("Bad citation[0].", @sources)

    refute_includes result, "[0]"
  end

  # ─────────────────────────────────────────────────────────
  # No sources
  # ─────────────────────────────────────────────────────────

  test "format preserves bracket notation when no sources" do
    result = @formatter.format("A fact[1] here.", nil)

    assert_includes result, "[1]"
  end

  test "format preserves bracket notation when sources empty" do
    result = @formatter.format("A fact[1] here.", [])

    assert_includes result, "[1]"
  end

  # ─────────────────────────────────────────────────────────
  # Citation tracking
  # ─────────────────────────────────────────────────────────

  test "used_citation_numbers tracks all used citations" do
    @formatter.format("Uses[1] and[3] only.", @sources)

    assert @formatter.citation_used?(1)
    refute @formatter.citation_used?(2)
    assert @formatter.citation_used?(3)
  end

  test "cited_sources_with_numbers returns sources in display order" do
    @formatter.format("Uses[3] first, then[1].", @sources)

    pairs = @formatter.cited_sources_with_numbers(@sources)

    assert_equal 2, pairs.length
    # Display number 1 should be source 3 (appeared first)
    assert_equal 1, pairs[0][0]
    assert_equal @sources[2], pairs[0][1]
    # Display number 2 should be source 1 (appeared second)
    assert_equal 2, pairs[1][0]
    assert_equal @sources[0], pairs[1][1]
  end

  test "used_citations returns cited sources in original order" do
    @formatter.format("Uses[3] and[1].", @sources)

    used = @formatter.used_citations(@sources)

    assert_equal 2, used.length
    # Returns in original source order, not appearance order
    assert_includes used, @sources[0]
    assert_includes used, @sources[2]
  end

  test "cited_sources_with_numbers returns empty for no sources" do
    @formatter.format("Some text.", @sources)

    pairs = @formatter.cited_sources_with_numbers(nil)
    assert_equal [], pairs

    pairs = @formatter.cited_sources_with_numbers([])
    assert_equal [], pairs
  end

  test "citation_used? returns false for unused citations" do
    @formatter.format("Only uses[1].", @sources)

    assert @formatter.citation_used?(1)
    refute @formatter.citation_used?(2)
    refute @formatter.citation_used?(3)
  end

  # ─────────────────────────────────────────────────────────
  # HTML safety
  # ─────────────────────────────────────────────────────────

  test "format returns html_safe string" do
    result = @formatter.format("Test[1].", @sources)

    assert result.html_safe?
  end
end
