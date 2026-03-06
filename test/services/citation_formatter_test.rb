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

  # ─────────────────────────────────────────────────────────
  # API citations: inline markers from streaming positions
  # ─────────────────────────────────────────────────────────

  test "API citations injects [N] AFTER the cited span, not before" do
    # citation_position = end_char_index = position AFTER the cited text
    # "Grass is green" ends at char 14, "Sky is blue" ends at char 27
    metadata = [
      { "document_title" => "Nature Facts", "cited_text" => "grass is green", "citation_position" => 14, "context" => "source_id:1" },
      { "document_title" => "Sky Facts", "cited_text" => "sky is blue", "citation_position" => 27, "context" => "source_id:2" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("Grass is green. Sky is blue.", nil)

    # Strip HTML tags to check text ordering
    text = result.gsub(/<[^>]+>/, "")

    # Superscript markers must appear AFTER the cited text, not before
    # "green" should come before "1", "blue" should come before "2"
    assert_match(/green.*1/, text, "Citation [1] should appear AFTER 'green', not before")
    assert_match(/blue.*2/, text, "Citation [2] should appear AFTER 'blue', not before")

    # And NOT at the beginning of the cited span
    refute_match(/1.*Grass is green/, text, "Citation [1] should NOT appear BEFORE the cited text")
    refute_match(/2.*Sky is blue/, text, "Citation [2] should NOT appear BEFORE the cited text")
  end

  test "API citations builds source_map with correct numbering" do
    metadata = [
      { "document_title" => "Source A", "cited_text" => "fact A", "citation_position" => 6, "context" => "source_id:10" },
      { "document_title" => "Source B", "cited_text" => "fact B", "citation_position" => 14, "context" => "url:https%3A%2F%2Fexample.com" },
      { "document_title" => "Source A", "cited_text" => "fact A2", "citation_position" => 20, "context" => "source_id:10" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    formatter.format("Fact A. Fact B. Fact A2.", nil)

    assert_equal 2, formatter.source_map.length
    assert_equal "Source A", formatter.source_map[1][:title]
    assert_equal "Source B", formatter.source_map[2][:title]
    # Source A cited twice, both texts collected
    assert_equal 2, formatter.source_map[1][:cited_texts].length
  end

  test "API citations groups adjacent markers with commas" do
    metadata = [
      { "document_title" => "A", "cited_text" => "x", "citation_position" => 10, "context" => "source_id:1" },
      { "document_title" => "B", "cited_text" => "y", "citation_position" => 10, "context" => "source_id:2" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("Some fact. More text.", nil)

    # Both citations at same position should be comma-delimited
    assert_includes result, ", "
  end

  test "API citations falls back to footnote-only without positions" do
    metadata = [
      { "document_title" => "Old Source", "cited_text" => "old fact", "context" => "source_id:1" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("Some text about old fact.", nil)

    # No superscripts injected (no position data)
    refute_includes result, "<sup"
    # But source_map is still built for footnotes
    assert_equal 1, formatter.source_map.length
  end

  test "API citations uses end_char_index as fallback and places marker after cited text" do
    # end_char_index=14 means the citation covers "Grass is green" (chars 0-13)
    # The marker should appear at position 14, i.e. AFTER "green"
    metadata = [
      { "document_title" => "Src", "cited_text" => "green", "end_char_index" => 14, "context" => "source_id:1" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("Grass is green. More text.", nil)

    text = result.gsub(/<[^>]+>/, "")
    assert_match(/green.*1/, text, "Citation should appear AFTER 'green' using end_char_index")
    refute_match(/1.*Grass/, text, "Citation should NOT appear before the cited span")
  end

  test "API citations marker numbers match source_map when some citations lack positions" do
    # Citation for title A has no position (skipped by inject_citation_markers),
    # citation for title B has a position. build_source_map assigns A=1, B=2.
    # inject_citation_markers must use source_map numbering (B=2), not its own (B=1).
    metadata = [
      { "document_title" => "Source A", "cited_text" => "fact A", "context" => "source_id:1" },
      { "document_title" => "Source B", "cited_text" => "fact B", "citation_position" => 10, "context" => "source_id:2" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("Some fact B. More text.", nil)

    text = result.gsub(/<[^>]+>/, "")
    # Marker should be [2] (matching source_map[2] = Source B), not [1]
    assert_match(/2/, text, "Marker should be numbered 2 to match source_map")
    refute_match(/<sup[^>]*>1<\/sup>/, result, "Should not inject marker [1] for Source B")
    # source_map should have both entries
    assert_equal "Source A", formatter.source_map[1][:title]
    assert_equal "Source B", formatter.source_map[2][:title]
  end

  test "API citations deduplicates consecutive identical markers" do
    # Same source cited 4 times at nearby positions should not produce "1, 1, 1, 1"
    metadata = [
      { "document_title" => "NYT Article", "cited_text" => "fact A", "citation_position" => 10, "context" => "source_id:1" },
      { "document_title" => "NYT Article", "cited_text" => "fact B", "citation_position" => 10, "context" => "source_id:1" },
      { "document_title" => "NYT Article", "cited_text" => "fact C", "citation_position" => 10, "context" => "source_id:1" },
      { "document_title" => "NYT Article", "cited_text" => "fact D", "citation_position" => 10, "context" => "source_id:1" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("Some fact. More text here.", nil)

    # Should have exactly one superscript "1", not "1, 1, 1, 1"
    assert_equal 1, result.scan(/<sup[^>]*>\d+<\/sup>/).length,
      "Same source cited multiple times at same position should produce single marker"
    refute_includes result, ", ", "Should not comma-delimit identical markers"
  end

  test "API citations deduplicates same source at different positions" do
    # Same source cited 3 times at different positions — only first occurrence gets marker
    metadata = [
      { "document_title" => "Source", "cited_text" => "a", "citation_position" => 5, "context" => "source_id:1" },
      { "document_title" => "Source", "cited_text" => "b", "citation_position" => 15, "context" => "source_id:1" },
      { "document_title" => "Source", "cited_text" => "c", "citation_position" => 25, "context" => "source_id:1" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("Some text here, facts. More text.", nil)

    sup_count = result.scan(/<sup[^>]*>\d+<\/sup>/).length
    assert_equal 1, sup_count, "Same source cited at different positions should produce only one marker"
  end

  test "API citations keeps first occurrence of each source at different positions" do
    # Source A at pos 5, Source B at pos 15, Source A again at pos 25
    # Should produce [1] at pos 5 and [2] at pos 15, but NOT [1] again at pos 25
    metadata = [
      { "document_title" => "Source A", "cited_text" => "a", "citation_position" => 5, "context" => "source_id:1" },
      { "document_title" => "Source B", "cited_text" => "b", "citation_position" => 15, "context" => "source_id:2" },
      { "document_title" => "Source A", "cited_text" => "c", "citation_position" => 25, "context" => "source_id:1" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("Some text here, facts. More text.", nil)

    sup_count = result.scan(/<sup[^>]*>\d+<\/sup>/).length
    assert_equal 2, sup_count, "Should have [1] and [2] but not a second [1]"
  end

  test "API citations handle multibyte characters correctly" do
    # Verify that citation_position is a character offset (Ruby's String#insert),
    # not a byte offset. "café" has 4 chars but 5 UTF-8 bytes.
    metadata = [
      { "document_title" => "T", "cited_text" => "café", "citation_position" => 4, "context" => "source_id:1" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("café is great.", nil)

    text = result.gsub(/<[^>]+>/, "")
    assert_match(/café.*1/, text, "Citation should appear AFTER 'café' with multibyte chars")
  end

  test "API citations handle emoji in text" do
    # 💡 is 1 Ruby char but 4 UTF-8 bytes / 2 UTF-16 code units
    metadata = [
      { "document_title" => "T", "cited_text" => "bright", "citation_position" => 9, "context" => "source_id:1" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    result = formatter.format("💡 bright idea.", nil)

    text = result.gsub(/<[^>]+>/, "")
    assert_match(/bright.*1/, text, "Citation should appear AFTER 'bright' with emoji in text")
    refute_match(/1.*bright/, text, "Citation should NOT appear before 'bright'")
  end

  test "API citations preserves context in source_map" do
    metadata = [
      { "document_title" => "Web Result", "cited_text" => "x", "citation_position" => 5, "context" => "url:https%3A%2F%2Fexample.com|source_type:web" }
    ]
    formatter = CitationFormatter.new(citation_metadata: metadata)
    formatter.format("Hello world.", nil)

    assert_includes formatter.source_map[1][:context], "url:"
  end
end
