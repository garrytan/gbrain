require "test_helper"

class ApplicationHelperTest < ActionView::TestCase
  # format_district_label tests
  test "formats sf_supervisor" do
    assert_equal "SF Supervisor", format_district_label("sf_supervisor")
  end

  test "formats us_congress" do
    assert_equal "US Congress", format_district_label("us_congress")
  end

  test "formats state assembly with state prefix" do
    assert_equal "CA Assembly", format_district_label("ca_assembly")
    assert_equal "TX Assembly", format_district_label("tx_assembly")
  end

  test "formats state senate with state prefix" do
    assert_equal "CA Senate", format_district_label("ca_senate")
    assert_equal "NY Senate", format_district_label("ny_senate")
  end

  test "formats county with state prefix" do
    assert_equal "CA County", format_district_label("ca_county")
  end

  test "formats special districts" do
    assert_equal "DCCC", format_district_label("dccc")
    assert_equal "BART", format_district_label("bart")
    assert_equal "School Board", format_district_label("school_board")
    assert_equal "Oakland City Council", format_district_label("oakland_city_council")
  end

  test "handles nil and blank" do
    assert_equal "Unknown", format_district_label(nil)
    assert_equal "Unknown", format_district_label("")
  end

  test "titleizes unknown types" do
    assert_equal "Water District", format_district_label("water_district")
  end

  # markdown_with_citations tests
  MockSource = Struct.new(:title, :source_url, :source_type)

  test "markdown_with_citations converts citations to superscript links" do
    sources = [
      MockSource.new("Article One", "https://example.com/1", "news"),
      MockSource.new("Article Two", "https://example.com/2", "news")
    ]
    result = markdown_with_citations("This is a fact[1].", sources)

    assert_includes result, "<sup"
    assert_includes result, "text-gray-400"  # Light gray styling
    assert_includes result, 'title="Article One"'
    assert_includes result, ">1</a>"
  end

  test "markdown_with_citations tracks used citations" do
    sources = [
      MockSource.new("Article One", "https://example.com/1", "news"),
      MockSource.new("Article Two", "https://example.com/2", "news"),
      MockSource.new("Article Three", "https://example.com/3", "news")
    ]
    markdown_with_citations("This is a fact[1][2].", sources)

    assert citation_used?(1)
    assert citation_used?(2)
    refute citation_used?(3)
  end

  test "markdown_with_citations comma-delimits adjacent citations" do
    sources = [
      MockSource.new("Article One", "https://example.com/1", "news"),
      MockSource.new("Article Two", "https://example.com/2", "news")
    ]
    result = markdown_with_citations("Multiple sources.[1][2]", sources)

    # Comma should be present between adjacent citations (inside sup for styling)
    assert_includes result, ", "
    assert_includes result, ">1</a>"
    assert_includes result, ">2</a>"
  end

  test "markdown_with_citations moves citations from before punctuation to after" do
    sources = [
      MockSource.new("Article One", "https://example.com/1", "news"),
      MockSource.new("Article Two", "https://example.com/2", "news")
    ]

    # Single citation before period
    result = markdown_with_citations("This is a fact[1].", sources)
    assert_match(/fact\.<sup/, result.gsub(/<\/?p>/, ""))

    # Multiple citations before period
    result = markdown_with_citations("This is a fact[1][2].", sources)
    assert_match(/fact\.<sup/, result.gsub(/<\/?p>/, ""))

    # Citation before colon
    result = markdown_with_citations("Here's the thing[1]:", sources)
    assert_match(/thing:<sup/, result.gsub(/<\/?p>/, ""))
  end

  test "markdown_with_citations keeps citations before commas" do
    sources = [MockSource.new("Article One", "https://example.com/1", "news")]
    result = markdown_with_citations("First point[1], and second point.", sources)

    # Citation should stay BEFORE the comma
    assert_match(/>1<\/a><\/sup>,/, result)
  end

  test "markdown_with_citations removes invalid citation numbers" do
    sources = [MockSource.new("Article One", "https://example.com/1", "news")]
    result = markdown_with_citations("Valid[1] and invalid[99].", sources)

    assert_includes result, "<sup"
    refute_includes result, "[99]"  # Invalid citations are removed
    assert_includes result, "and invalid."  # Text remains, citation removed
    assert citation_used?(1)
    refute citation_used?(99)
  end

  test "markdown_with_citations returns empty string for blank text" do
    assert_equal "", markdown_with_citations(nil, [])
    assert_equal "", markdown_with_citations("", [])
  end

  test "markdown_with_citations escapes HTML in titles" do
    sources = [MockSource.new("<script>alert('xss')</script>", "https://example.com/1", "news")]
    result = markdown_with_citations("Test[1].", sources)

    refute_includes result, "<script>"
    assert_includes result, "&lt;script&gt;"
  end

  test "markdown_with_citations renumbers citations sequentially" do
    sources = (1..10).map { |i| MockSource.new("Article #{i}", "https://example.com/#{i}", "news") }

    # Only use citations 3 and 8 - they should become 1 and 2
    result = markdown_with_citations("First fact.[3] Second fact.[8]", sources)

    # Should display as 1 and 2, not 3 and 8
    assert_includes result, ">1</a>"
    assert_includes result, ">2</a>"
    refute_includes result, ">3</a>"
    refute_includes result, ">8</a>"
  end

  test "cited_sources_with_numbers returns sources in display order" do
    sources = (1..10).map { |i| MockSource.new("Article #{i}", "https://example.com/#{i}", "news") }

    # Use citations 5 and 2 (in that order)
    markdown_with_citations("From source 5.[5] From source 2.[2]", sources)

    cited = cited_sources_with_numbers(sources)

    # Should return [[1, source_5], [2, source_2]] - renumbered in order of appearance
    assert_equal 2, cited.length
    assert_equal 1, cited[0][0]
    assert_equal "Article 5", cited[0][1].title
    assert_equal 2, cited[1][0]
    assert_equal "Article 2", cited[1][1].title
  end

  test "cited_sources_with_numbers handles single citation" do
    sources = (1..10).map { |i| MockSource.new("Article #{i}", "https://example.com/#{i}", "news") }

    # Only use citation 8 - should become 1
    markdown_with_citations("Only this source.[8]", sources)

    cited = cited_sources_with_numbers(sources)

    assert_equal 1, cited.length
    assert_equal 1, cited[0][0]
    assert_equal "Article 8", cited[0][1].title
  end
end
