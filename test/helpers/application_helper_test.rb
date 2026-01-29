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

  test "markdown_with_citations converts citations to superscript text" do
    sources = [
      MockSource.new("Article One", "https://example.com/1", "news"),
      MockSource.new("Article Two", "https://example.com/2", "news")
    ]
    result = markdown_with_citations("This is a fact[1].", sources)

    assert_includes result, "<sup"
    assert_includes result, "text-hills"  # Subtle gray styling
    assert_includes result, ">1</sup>"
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
    assert_includes result, ">1</sup>"
    assert_includes result, ">2</sup>"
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
    assert_match(/>1<\/sup>,/, result)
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

  test "markdown_with_citations produces valid superscript citations" do
    sources = [MockSource.new("Article One", "https://example.com/1", "news")]
    result = markdown_with_citations("Test[1].", sources)

    # Verify it produces valid superscript markup
    assert_includes result, "<sup"
    assert_includes result, ">1</sup>"
  end

  test "markdown_with_citations renumbers citations sequentially" do
    sources = (1..10).map { |i| MockSource.new("Article #{i}", "https://example.com/#{i}", "news") }

    # Only use citations 3 and 8 - they should become 1 and 2
    result = markdown_with_citations("First fact.[3] Second fact.[8]", sources)

    # Should display as 1 and 2, not 3 and 8
    assert_includes result, ">1</sup>"
    assert_includes result, ">2</sup>"
    refute_includes result, ">3</sup>"
    refute_includes result, ">8</sup>"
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

  # markdown_with_embeds media caption tests
  test "markdown_with_embeds parses media placeholder without caption" do
    result = markdown_with_embeds("Hello {{media:123}} world")
    # Media 123 doesn't exist so placeholder should be removed
    assert_includes result, "Hello"
    assert_includes result, "world"
    refute_includes result, "{{media:123}}"
  end

  test "markdown_with_embeds parses media placeholder with caption" do
    result = markdown_with_embeds("Hello {{media:123|This is the caption}} world")
    # Media 123 doesn't exist so placeholder should be removed
    assert_includes result, "Hello"
    assert_includes result, "world"
    refute_includes result, "{{media:123"
  end

  test "build_media_caption renders caption text in italics" do
    caption_html = build_media_caption(
      caption: "Mayor Breed speaks at City Hall",
      stored_caption: nil,
      photo_credit: nil,
      source_url: "https://sfchronicle.com/article",
      source_domain: "sfchronicle.com"
    )

    assert_includes caption_html, "italic"
    assert_includes caption_html, "text-gray-600"  # Darker text for caption
    assert_includes caption_html, "Mayor Breed speaks at City Hall"
  end

  test "build_media_caption renders photo credit" do
    caption_html = build_media_caption(
      caption: nil,
      stored_caption: nil,
      photo_credit: "Photo: Jane Smith / SF Chronicle",
      source_url: "https://sfchronicle.com/article",
      source_domain: "sfchronicle.com"
    )

    assert_includes caption_html, "Photo: Jane Smith / SF Chronicle"
    assert_includes caption_html, "text-gray-400"
  end

  test "build_media_caption renders all parts with separators" do
    caption_html = build_media_caption(
      caption: "The mayor announces the plan",
      stored_caption: nil,
      photo_credit: "Photo: Jane Smith",
      source_url: "https://example.com/article",
      source_domain: "example.com"
    )

    assert_includes caption_html, "The mayor announces the plan"
    assert_includes caption_html, "Photo: Jane Smith"
    assert_includes caption_html, "Source:"
    assert_includes caption_html, "·"  # Separator
  end

  test "build_media_caption uses stored caption as fallback" do
    caption_html = build_media_caption(
      caption: nil,  # No user-provided caption
      stored_caption: "Stored caption from ingestion",
      photo_credit: nil,
      source_url: "https://example.com/article",
      source_domain: "example.com"
    )

    assert_includes caption_html, "Stored caption from ingestion"
    assert_includes caption_html, "italic"
  end

  test "build_media_caption prefers user caption over stored caption" do
    caption_html = build_media_caption(
      caption: "User-provided caption",
      stored_caption: "Stored caption from ingestion",
      photo_credit: nil,
      source_url: "https://example.com/article",
      source_domain: "example.com"
    )

    assert_includes caption_html, "User-provided caption"
    refute_includes caption_html, "Stored caption from ingestion"
  end

  test "build_media_caption returns empty string when no content" do
    caption_html = build_media_caption(
      caption: nil,
      stored_caption: nil,
      photo_credit: nil,
      source_url: nil,
      source_domain: nil
    )

    assert_equal "", caption_html
  end

  # render_excerpt_cutout tests
  test "render_excerpt_cutout renders highlighter-style quote" do
    result = render_excerpt_cutout("This is a key finding from the article.")

    assert_includes result, "aside"
    assert_includes result, "bg-amber-50"  # Highlighter yellow background
    assert_includes result, "border-amber-300"  # Amber left border
    assert_includes result, "This is a key finding from the article."
    assert_includes result, "italic"  # Italic text
  end

  test "render_excerpt_cutout escapes HTML in text" do
    result = render_excerpt_cutout("Quote with <script>alert('xss')</script> injection")

    assert_includes result, "&lt;script&gt;"
    refute_includes result, "<script>alert"
  end

  # markdown_with_embeds excerpt tests
  test "markdown_with_embeds parses excerpt placeholder" do
    result = markdown_with_embeds("Hello {{excerpt:1|This is the quoted text.}} world")

    assert_includes result, "Hello"
    assert_includes result, "world"
    assert_includes result, "This is the quoted text."
    assert_includes result, "bg-amber-50"  # Highlighter styling
    refute_includes result, "{{excerpt:"
  end

  test "markdown_with_embeds handles excerpt with special characters" do
    result = markdown_with_embeds('Text {{excerpt:2|"Small businesses will see costs increase from $12,000 to $47,000 annually."}} more')

    assert_includes result, "$12,000"
    assert_includes result, "$47,000"
    assert_includes result, "bg-amber-50"
  end

  # markdown_with_chat_embeds tweet embed tests
  test "markdown_with_chat_embeds handles standard tweet format" do
    result = markdown_with_chat_embeds("Here's a tweet:\n\n{{tweet:https://x.com/user/status/123456789}}", [])

    assert_includes result, "twitter-tweet"
    assert_includes result, "twitter.com/user/status/123456789"
    refute_includes result, "{{tweet"
    refute_includes result, "}}"
  end

  test "markdown_with_chat_embeds handles tweet format with space after colon" do
    result = markdown_with_chat_embeds("Here's a tweet:\n\n{{tweet: https://x.com/user/status/123456789}}", [])

    assert_includes result, "twitter-tweet"
    assert_includes result, "twitter.com/user/status/123456789"
    refute_includes result, "{{tweet"
    refute_includes result, "}}"
  end

  test "markdown_with_chat_embeds handles tweet format with newlines" do
    text = <<~TEXT
      Here's a tweet:

      {{tweet
      https://x.com/user/status/123456789
      }}
    TEXT

    result = markdown_with_chat_embeds(text, [])

    assert_includes result, "twitter-tweet"
    assert_includes result, "twitter.com/user/status/123456789"
    refute_includes result, "{{tweet"
    # The closing }} should be cleaned up
    refute_match(/^\s*\}\}\s*$/, result)
  end

  test "markdown_with_chat_embeds handles tweet format missing colon" do
    result = markdown_with_chat_embeds("{{tweet https://x.com/user/status/123456789}}", [])

    assert_includes result, "twitter-tweet"
    assert_includes result, "twitter.com/user/status/123456789"
    refute_includes result, "{{tweet"
  end

  test "markdown_with_chat_embeds auto-embeds plain twitter URLs on their own line" do
    text = "Check out this post:\n\nhttps://x.com/user/status/123456789\n\nIt's great."

    result = markdown_with_chat_embeds(text, [])

    assert_includes result, "twitter-tweet"
    assert_includes result, "twitter.com/user/status/123456789"
  end

  test "markdown_with_chat_embeds does not auto-embed URLs inline with text" do
    # URLs that are part of a sentence should not get auto-embedded
    text = "See https://x.com/user/status/123456789 for details."

    result = markdown_with_chat_embeds(text, [])

    # URL should be a link but not a tweet embed
    assert_includes result, "href=\"https://x.com/user/status/123456789\""
    refute_includes result, "twitter-tweet"
  end

  test "markdown_with_chat_embeds handles multiple tweets" do
    text = <<~TEXT
      First tweet:
      {{tweet:https://x.com/user1/status/111}}

      Second tweet:
      {{tweet:https://x.com/user2/status/222}}
    TEXT

    result = markdown_with_chat_embeds(text, [])

    # Should have two twitter embeds
    assert_equal 2, result.scan("twitter-tweet").count
    assert_includes result, "user1/status/111"
    assert_includes result, "user2/status/222"
    refute_includes result, "{{tweet"
  end

  test "markdown_with_chat_embeds cleans up orphaned markers" do
    # Simulate malformed output where {{tweet and }} got separated and URL was elsewhere
    text = "Some text\n\n{{tweet\n\nMore text\n\n}}\n\nEnd"

    result = markdown_with_chat_embeds(text, [])

    # Should not contain orphaned markers
    refute_includes result, "{{tweet"
    refute_match(/^\s*\}\}\s*$/, result)
    assert_includes result, "Some text"
    assert_includes result, "End"
  end

  test "markdown_with_chat_embeds normalizes x.com to twitter.com" do
    result = markdown_with_chat_embeds("{{tweet:https://x.com/user/status/123}}", [])

    assert_includes result, "twitter.com/user/status/123"
    refute_includes result, "x.com/user/status"
  end

  test "markdown_with_chat_embeds wraps twitter-tweet in p tag" do
    result = markdown_with_chat_embeds("{{tweet:https://x.com/user/status/123}}", [])

    assert_match %r{<p[^>]*>.*<blockquote class="twitter-tweet".*</blockquote>.*</p>}m, result
  end

  test "render_tweet_embed_with_fallback wraps blockquote in p tag without cached data" do
    result = render_tweet_embed_with_fallback("https://twitter.com/user/status/999999999")

    assert_match %r{<p>.*<blockquote class="twitter-tweet".*</blockquote>.*</p>}m, result
  end

  test "render_tweet_embed_with_fallback wraps blockquote in p tag with cached data" do
    # Create a ContentSource with tweet metadata
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://twitter.com/testuser/status/12345",
      title: "Test tweet",
      raw_content: "This is a test tweet",
      metadata: {
        "tweet_id" => "12345",
        "author_username" => "testuser",
        "author_name" => "Test User"
      },
      published_at: Time.current
    )

    result = render_tweet_embed_with_fallback("https://twitter.com/testuser/status/12345")

    assert_match %r{<p>.*<blockquote class="twitter-tweet".*</blockquote>.*</p>}m, result
  ensure
    source&.destroy
  end

  # Compact tweet embed tests (hides media cards)
  test "markdown_with_embeds parses tweet without mode (default)" do
    result = markdown_with_embeds("Here: {{tweet:https://x.com/user/status/123456789}}")

    assert_includes result, "twitter-tweet"
    refute_includes result, "data-cards"  # No cards attribute = default behavior
  end

  test "markdown_with_embeds parses tweet with compact mode" do
    result = markdown_with_embeds("Here: {{tweet:https://x.com/user/status/123456789|compact}}")

    assert_includes result, "twitter-tweet"
    assert_includes result, 'data-cards="hidden"'  # Hides media cards
  end

  test "markdown_with_embeds handles multiple tweets with mixed modes" do
    text = <<~TEXT
      Default mode:
      {{tweet:https://x.com/user/status/111}}

      Compact mode:
      {{tweet:https://x.com/user/status/222|compact}}
    TEXT

    result = markdown_with_embeds(text)

    # Should have two twitter embeds
    assert_equal 2, result.scan("twitter-tweet").count
    # Only one should have data-cards hidden
    assert_equal 1, result.scan('data-cards="hidden"').count
  end

  test "render_tweet_embed_with_fallback supports compact mode" do
    result = render_tweet_embed_with_fallback("https://twitter.com/user/status/123", compact: true)

    assert_includes result, "twitter-tweet"
    assert_includes result, 'data-cards="hidden"'
  end

  test "render_tweet_embed_with_fallback default mode does not hide cards" do
    result = render_tweet_embed_with_fallback("https://twitter.com/user/status/123", compact: false)

    assert_includes result, "twitter-tweet"
    refute_includes result, "data-cards"
  end
end
