require "test_helper"

class ApplicationHelperTest < ActionView::TestCase
  # safe_external_url tests (prevents XSS via javascript: URLs)
  test "safe_external_url allows http URLs" do
    assert_equal "http://example.com", safe_external_url("http://example.com")
  end

  test "safe_external_url allows https URLs" do
    assert_equal "https://example.com/path?query=1", safe_external_url("https://example.com/path?query=1")
  end

  test "safe_external_url rejects javascript URLs" do
    assert_nil safe_external_url("javascript:alert('xss')")
  end

  test "safe_external_url rejects data URLs" do
    assert_nil safe_external_url("data:text/html,<script>alert('xss')</script>")
  end

  test "safe_external_url returns nil for blank URLs" do
    assert_nil safe_external_url(nil)
    assert_nil safe_external_url("")
  end

  test "safe_external_url returns nil for invalid URLs" do
    assert_nil safe_external_url("not a valid url ://")
  end

  test "safe_external_url handles case insensitively" do
    assert_equal "HTTPS://EXAMPLE.COM", safe_external_url("HTTPS://EXAMPLE.COM")
    assert_nil safe_external_url("JAVASCRIPT:alert(1)")
  end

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

  # safe_simple_format tests (paragraphs, bold, italic, no images/links)
  test "safe_simple_format wraps plain text in <p> tags" do
    result = safe_simple_format("Hello world")
    assert_includes result, "<p>Hello world</p>"
  end

  test "safe_simple_format returns 'Not provided' for blank text" do
    assert_equal "Not provided", safe_simple_format(nil)
    assert_equal "Not provided", safe_simple_format("")
    assert_equal "Not provided", safe_simple_format("   ")
  end

  test "safe_simple_format converts double newlines to separate paragraphs" do
    result = safe_simple_format("First paragraph\n\nSecond paragraph")
    assert_includes result, "<p>First paragraph</p>"
    assert_includes result, "<p>Second paragraph</p>"
  end

  test "safe_simple_format converts single newlines to <br>" do
    result = safe_simple_format("Line one\nLine two")
    assert_includes result, "Line one\n<br />Line two"
  end

  test "safe_simple_format renders **bold** as <strong>" do
    result = safe_simple_format("This is **bold** text")
    assert_includes result, "<strong>bold</strong>"
  end

  test "safe_simple_format renders *italic* as <em>" do
    result = safe_simple_format("This is *italic* text")
    assert_includes result, "<em>italic</em>"
  end

  test "safe_simple_format renders bold and italic together" do
    result = safe_simple_format("**bold** and *italic*")
    assert_includes result, "<strong>bold</strong>"
    assert_includes result, "<em>italic</em>"
  end

  test "safe_simple_format escapes HTML to prevent XSS" do
    result = safe_simple_format('<script>alert("xss")</script>')
    refute_includes result, "<script>"
    assert_includes result, "&lt;script&gt;"
  end

  test "safe_simple_format does not render images" do
    result = safe_simple_format("![alt](http://evil.com/img.png)")
    refute_includes result, "<img"
    assert_includes result, "![alt]"
  end

  test "safe_simple_format does not render links" do
    result = safe_simple_format("[click me](http://evil.com)")
    refute_includes result, "<a"
    assert_includes result, "[click me]"
  end

  test "safe_simple_format handles complex multi-paragraph text with formatting" do
    text = "I grew up in **San Francisco**.\n\nThe *housing crisis* made me angry.\n\nWe need to do better."
    result = safe_simple_format(text)
    assert_includes result, "<strong>San Francisco</strong>"
    assert_includes result, "<em>housing crisis</em>"
    # Should have 3 paragraphs
    assert_equal 3, result.scan("<p>").count
  end

  test "safe_simple_format returns html_safe string" do
    result = safe_simple_format("Hello **world**")
    assert result.html_safe?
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

  test "markdown_with_embeds renders nothing for error media" do
    source = ContentSource.create!(
      source_url: "https://example.com/broken-article-#{SecureRandom.hex(4)}",
      source_type: :article, title: "Broken Article"
    )
    error_media = ContentMedia.create!(
      content_source: source, media_type: :photo, position: 0,
      original_url: "https://example.com/404-image.jpg",
      processing_status: :error, error_count: 3, last_error: "HTTP 404",
      source_id: SecureRandom.uuid
    )

    result = markdown_with_embeds("Before {{media:#{error_media.id}|Caption}} After")
    assert_includes result, "Before"
    assert_includes result, "After"
    refute_includes result, "<img"
    refute_includes result, "404-image.jpg"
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

  test "render_excerpt_cutout sanitizes HTML in text" do
    result = render_excerpt_cutout("Quote with <script>alert('xss')</script> injection")

    refute_includes result, "<script>"
    refute_includes result, "</script>"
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

  # markdown_with_embeds excerpt with speaker override tests
  test "markdown_with_embeds parses excerpt with speaker override" do
    result = markdown_with_embeds("Hello {{excerpt:1|some quote text|Speaker Name}} world")

    assert_includes result, "Hello"
    assert_includes result, "world"
    assert_includes result, "some quote text"
    assert_includes result, "Speaker Name"
    assert_includes result, "bg-amber-50"
    refute_includes result, "{{excerpt:"
  end

  test "markdown_with_embeds parses excerpt without speaker (backward compat)" do
    result = markdown_with_embeds("Hello {{excerpt:1|some quote text}} world")

    assert_includes result, "Hello"
    assert_includes result, "world"
    assert_includes result, "some quote text"
    assert_includes result, "bg-amber-50"
    refute_includes result, "{{excerpt:"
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

  test "markdown_with_chat_embeds handles youtube embed syntax" do
    result = markdown_with_chat_embeds("Check out this video:\n\n{{youtube:dQw4w9WgXcQ}}", [])

    assert_includes result, "youtube.com/embed/dQw4w9WgXcQ"
    assert_includes result, "<iframe"
    refute_includes result, "{{youtube"
  end

  test "markdown_with_chat_embeds handles youtube URL syntax" do
    result = markdown_with_chat_embeds("{{youtube:https://www.youtube.com/watch?v=dQw4w9WgXcQ}}", [])

    assert_includes result, "youtube.com/embed/dQw4w9WgXcQ"
    assert_includes result, "<iframe"
  end

  test "markdown_with_chat_embeds handles card with title override" do
    result = markdown_with_chat_embeds("{{card:https://nytimes.com/2025/article-slug|Real Article Title}}", [])

    assert_includes result, "Real Article Title"
    refute_includes result, "{{card:"
    # Title in the card should be our override, not the URL-slug-derived "Article Slug"
    refute_includes result, ">Article Slug<"
  end

  test "markdown_with_chat_embeds handles card without title (backward compat)" do
    result = markdown_with_chat_embeds("{{card:https://example.com/article}}", [])

    assert_includes result, "example.com"
    refute_includes result, "{{card:"
  end

  test "markdown_with_chat_embeds handles pdf embed syntax" do
    result = markdown_with_chat_embeds("Check out this document:\n\n{{pdf:https://example.com/doc.pdf}}", [])

    # Should render a PDF card (link to the PDF)
    assert_includes result, "example.com/doc.pdf"
    refute_includes result, "{{pdf"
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

  # Blockquote attribution tests
  test "build_excerpt_attribution renders full attribution with author, title, and domain" do
    source_info = {
      author: "Paul Graham",
      title: "How to Do Great Work",
      url: "https://paulgraham.com/greatwork.html",
      domain: "paulgraham.com"
    }

    result = build_excerpt_attribution(source_info)

    assert_includes result, "Paul Graham"
    assert_includes result, "How to Do Great Work"
    assert_includes result, "paulgraham.com"
    assert_includes result, 'href="https://paulgraham.com/greatwork.html"'
    assert_includes result, "—"  # Em dash
  end

  test "build_excerpt_attribution gracefully degrades without author" do
    source_info = {
      author: nil,
      title: "Test Article Title",
      url: "https://example.com/article",
      domain: "example.com"
    }

    result = build_excerpt_attribution(source_info)

    refute_includes result, "nil"
    assert_includes result, "Test Article Title"
    assert_includes result, "(example.com)"
    assert_includes result, 'href="https://example.com/article"'
  end

  test "build_excerpt_attribution gracefully degrades without title" do
    source_info = {
      author: "Jane Smith",
      title: nil,
      url: "https://example.com/article",
      domain: "example.com"
    }

    result = build_excerpt_attribution(source_info)

    assert_includes result, "Jane Smith"
    refute_includes result, "nil"
    # Domain should be linked since title isn't available
    assert_includes result, 'href="https://example.com/article"'
    assert_includes result, "example.com"
  end

  test "build_excerpt_attribution shows domain-only when no author or title" do
    source_info = {
      author: nil,
      title: nil,
      url: "https://example.com/article",
      domain: "example.com"
    }

    result = build_excerpt_attribution(source_info)

    assert_includes result, "example.com"
    assert_includes result, 'href="https://example.com/article"'
    refute_includes result, "nil"
  end

  test "build_excerpt_attribution returns empty string with no info" do
    result = build_excerpt_attribution(nil)
    assert_equal "", result

    result = build_excerpt_attribution({})
    assert_equal "", result
  end

  test "build_excerpt_attribution escapes HTML in author and title" do
    source_info = {
      author: "<script>alert('xss')</script>",
      title: "Title with <b>HTML</b>",
      url: "https://example.com/article",
      domain: "example.com"
    }

    result = build_excerpt_attribution(source_info)

    assert_includes result, "&lt;script&gt;"
    refute_includes result, "<script>alert"
    assert_includes result, "&lt;b&gt;"
    refute_includes result, "<b>HTML</b>"
  end

  test "build_excerpt_attribution includes correct CSS classes" do
    source_info = {
      author: "Author Name",
      title: "Title",
      url: "https://example.com",
      domain: "example.com"
    }

    result = build_excerpt_attribution(source_info)

    assert_includes result, "text-gray-600"
    assert_includes result, "text-sm"
    assert_includes result, "not-italic"
    assert_includes result, "block"
  end

  test "build_excerpt_attribution links title but not domain when title present" do
    source_info = {
      author: "Author",
      title: "Article Title",
      url: "https://example.com/article",
      domain: "example.com"
    }

    result = build_excerpt_attribution(source_info)

    # Title should be linked
    assert_includes result, '<a href="https://example.com/article"'
    assert_includes result, ">Article Title</a>"

    # Domain should be in parentheses, not linked
    assert_includes result, "(example.com)"
    # There should only be one link (the title)
    assert_equal 1, result.scan("<a href=").count
  end

  test "build_excerpt_attribution links domain when no title" do
    source_info = {
      author: "Author",
      title: nil,
      url: "https://example.com/article",
      domain: "example.com"
    }

    result = build_excerpt_attribution(source_info)

    # Domain should be linked since there's no title
    assert_includes result, '<a href="https://example.com/article"'
    assert_includes result, ">example.com</a>"
  end

  # Multi-bundle attribution tests using fixtures
  test "render_excerpt_cutout finds article 1 from main bundle" do
    post = posts(:multi_bundle_post)

    result = render_excerpt_cutout("Test quote.", article_id: 1, post: post)

    assert_includes result, "aside"
    assert_includes result, "Test quote."
    # Article 1 is paul_graham_great_work with author "Paul Graham" and title "How to Do Great Work"
    assert_includes result, "Paul Graham"
    assert_includes result, "How to Do Great Work"
    assert_includes result, "paulgraham.com"
  end

  test "render_excerpt_cutout finds article 2 from main bundle (no author)" do
    post = posts(:multi_bundle_post)

    result = render_excerpt_cutout("Test quote.", article_id: 2, post: post)

    # Article 2 is article_without_author - has title but no author
    assert_includes result, "Test Article Without Author"
    assert_includes result, "example.com"
    refute_includes result, "nil"
  end

  test "render_excerpt_cutout finds article 3 from associated bundle (no title)" do
    post = posts(:multi_bundle_post)

    result = render_excerpt_cutout("Test quote.", article_id: 3, post: post)

    # Article 3 is article_without_title - has author but no title
    assert_includes result, "Jane Smith"
    assert_includes result, "example.com"
    refute_includes result, "nil"
  end

  test "markdown_with_embeds renders all excerpts with correct attribution" do
    post = posts(:multi_bundle_post)

    result = markdown_with_embeds(post.body, post: post)

    # Should have 3 aside blocks (one per excerpt)
    assert_equal 3, result.scan("<aside").count

    # First excerpt should have Paul Graham attribution
    assert_includes result, "Paul Graham"
    assert_includes result, "How to Do Great Work"

    # Second excerpt should have title but no author
    assert_includes result, "Test Article Without Author"

    # Third excerpt should have author but no title (domain linked)
    assert_includes result, "Jane Smith"
  end

  test "PostPromptBuilder formats linked articles from multiple bundles" do
    post = posts(:multi_bundle_post)
    builder = PostPromptBuilder.new(post.content_bundle, associated_bundles: post.associated_bundles.to_a)

    json = builder.format_linked_articles_json
    articles = JSON.parse(json)

    # Should have 3 articles total (2 from main, 1 from associated)
    assert_equal 3, articles.length

    # Find articles by their unique attributes (order-independent to avoid parallel test flakiness)
    paul_graham = articles.find { |a| a["author"] == "Paul Graham" }
    no_author = articles.find { |a| a["title"] == "Test Article Without Author" }
    no_title = articles.find { |a| a["author"] == "Jane Smith" }

    # Article: Paul Graham
    assert_not_nil paul_graham, "Expected to find Paul Graham article"
    assert_equal "How to Do Great Work", paul_graham["title"]
    assert_equal "Paul Graham", paul_graham["author"]

    # Article: No author
    assert_not_nil no_author, "Expected to find article without author"
    assert_equal "Test Article Without Author", no_author["title"]
    assert_nil no_author["author"]

    # Article: No title (from associated bundle)
    assert_not_nil no_title, "Expected to find Jane Smith article"
    assert_equal "Jane Smith", no_title["author"]
  end

  # ============================================
  # YouTube embed tests
  # ============================================

  test "markdown_with_embeds parses youtube placeholder with URL" do
    result = markdown_with_embeds("Here's a video: {{youtube:https://www.youtube.com/watch?v=dQw4w9WgXcQ}}")

    assert_includes result, "<iframe"
    assert_includes result, "youtube.com/embed/dQw4w9WgXcQ"
    assert_includes result, "allowfullscreen"
    refute_includes result, "{{youtube:"
  end

  test "markdown_with_embeds parses youtube placeholder with short URL" do
    result = markdown_with_embeds("{{youtube:https://youtu.be/dQw4w9WgXcQ}}")

    assert_includes result, "<iframe"
    assert_includes result, "youtube.com/embed/dQw4w9WgXcQ"
  end

  test "markdown_with_embeds parses youtube placeholder with video ID only" do
    result = markdown_with_embeds("{{youtube:dQw4w9WgXcQ}}")

    assert_includes result, "<iframe"
    assert_includes result, "youtube.com/embed/dQw4w9WgXcQ"
  end

  test "markdown_with_embeds parses youtube placeholder with caption" do
    result = markdown_with_embeds("{{youtube:dQw4w9WgXcQ|Never Gonna Give You Up by Rick Astley}}")

    assert_includes result, "<iframe"
    assert_includes result, "figcaption"
    assert_includes result, "Never Gonna Give You Up by Rick Astley"
  end

  test "markdown_with_embeds handles youtube video from ContentMedia" do
    unique_video_id = "vid#{SecureRandom.hex(4)}"

    # Create a ContentSource and ContentMedia for YouTube
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      title: "Test Tweet"
    )
    media = ContentMedia.create!(
      content_source: source,
      media_type: :youtube,
      source_id: unique_video_id,
      original_url: "https://www.youtube.com/watch?v=#{unique_video_id}",
      position: 1,
      metadata: { "title" => "Test Video Title" }
    )

    result = markdown_with_embeds("{{youtube:#{unique_video_id}}}")

    assert_includes result, "<iframe"
    assert_includes result, "youtube.com/embed/#{unique_video_id}"
    # Should use stored title from metadata
    assert_includes result, "Test Video Title"
  ensure
    # Must delete in correct order due to foreign key constraints
    if defined?(media) && media
      media.destroy!
    end
    if defined?(source) && source
      source.reload.destroy! rescue nil
    end
  end

  test "extract_youtube_video_id handles various URL formats" do
    assert_equal "dQw4w9WgXcQ", extract_youtube_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
    assert_equal "dQw4w9WgXcQ", extract_youtube_video_id("https://youtu.be/dQw4w9WgXcQ")
    assert_equal "dQw4w9WgXcQ", extract_youtube_video_id("https://youtube.com/embed/dQw4w9WgXcQ")
    assert_equal "dQw4w9WgXcQ", extract_youtube_video_id("dQw4w9WgXcQ")  # Direct ID
    assert_nil extract_youtube_video_id("https://example.com/not-youtube")
    assert_nil extract_youtube_video_id(nil)
    assert_nil extract_youtube_video_id("")
  end

  test "render_youtube_fallback creates responsive iframe" do
    result = render_youtube_fallback("dQw4w9WgXcQ")

    assert_includes result, "<figure"
    assert_includes result, "<iframe"
    assert_includes result, 'src="https://www.youtube.com/embed/dQw4w9WgXcQ"'
    assert_includes result, "padding-bottom: 56.25%"  # 16:9 aspect ratio
    assert_includes result, "relative"  # CSS class for positioning
    assert_includes result, "allowfullscreen"
  end

  test "render_youtube_fallback includes caption when provided" do
    result = render_youtube_fallback("dQw4w9WgXcQ", caption: "Great music video")

    assert_includes result, "<figcaption"
    assert_includes result, "Great music video"
    assert_includes result, "italic"  # Caption is italicized
  end

  test "render_youtube_fallback escapes special characters" do
    result = render_youtube_fallback("dQw4w9WgXcQ", caption: '<script>alert("xss")</script>')

    refute_includes result, '<script>'
    assert_includes result, "&lt;script&gt;"
  end

  # ============================================
  # PDF embed tests
  # ============================================

  test "markdown_with_embeds parses pdf placeholder" do
    result = markdown_with_embeds("Here's a PDF: {{pdf:https://example.com/document.pdf}}")

    assert_includes result, "<figure"
    assert_includes result, "PDF Document"  # Default title
    assert_includes result, "href=\"https://example.com/document.pdf\""
    refute_includes result, "{{pdf:"
  end

  test "markdown_with_embeds renders pdf with ContentSource data" do
    source = ContentSource.create!(
      source_url: "https://senate.gov/report-#{SecureRandom.hex(4)}.pdf",
      source_type: :pdf_document,
      title: "Annual Budget Report 2025",
      pdf_page_count: 24,
      word_count: 15000,
      crawl_status: :crawl_complete
    )

    result = markdown_with_embeds("{{pdf:#{source.source_url}}}")

    assert_includes result, "Annual Budget Report 2025"
    assert_includes result, "24 pages"
    assert_includes result, "senate.gov"
  ensure
    source&.destroy
  end

  test "markdown_with_embeds handles pdf without ContentSource" do
    result = markdown_with_embeds("{{pdf:https://unknown.com/new.pdf}}")

    assert_includes result, "PDF Document"  # Fallback title
    assert_includes result, "unknown.com"
    assert_includes result, "href=\"https://unknown.com/new.pdf\""
  end

  test "render_pdf_card renders card with metadata" do
    source = ContentSource.create!(
      source_url: "https://city.gov/budget-#{SecureRandom.hex(4)}.pdf",
      source_type: :pdf_document,
      title: "City Budget Overview",
      pdf_page_count: 42,
      word_count: 25000,
      crawl_status: :crawl_complete
    )

    result = render_pdf_card(source.source_url)

    assert_includes result, "City Budget Overview"
    assert_includes result, "42 pages"
    assert_includes result, "25.0k words"  # Word count formatted
    assert_includes result, "city.gov"
    assert_includes result, "<svg"  # PDF icon
  ensure
    source&.destroy
  end

  test "render_pdf_fallback_card renders basic card" do
    result = render_pdf_fallback_card("https://docs.example.com/manual.pdf")

    assert_includes result, "PDF Document"
    assert_includes result, "docs.example.com"
    assert_includes result, "href=\"https://docs.example.com/manual.pdf\""
    assert_includes result, "<svg"  # PDF icon
  end

  test "markdown_with_embeds handles multiple youtube and pdf embeds" do
    text = <<~TEXT
      Check out this video:
      {{youtube:dQw4w9WgXcQ}}

      And this document:
      {{pdf:https://example.com/report.pdf}}

      And another video:
      {{youtube:abcdef12345}}
    TEXT

    result = markdown_with_embeds(text)

    assert_equal 2, result.scan("<iframe").count  # 2 YouTube embeds
    assert_equal 1, result.scan("PDF Document").count  # 1 PDF embed
    refute_includes result, "{{youtube:"
    refute_includes result, "{{pdf:"
  end

  # tool_display_name tests
  test "tool_display_name returns friendly name for known tools" do
    assert_equal "Searching knowledge base", tool_display_name("search_knowledge")
    assert_equal "Browsing news", tool_display_name("browse_news")
    assert_equal "Looking up candidate", tool_display_name("lookup_candidate")
    assert_equal "Saving to memory", tool_display_name("save_memory")
    assert_equal "Checking endorsements", tool_display_name("get_endorsements")
  end

  test "tool_display_name falls back to humanize for unknown tools" do
    assert_equal "Some custom tool", tool_display_name("some_custom_tool")
  end

  # ─── inline_markdown tests ──────────────────────────────────

  test "inline_markdown converts markdown link to anchor tag" do
    result = inline_markdown("[click here](https://example.com)")
    assert_includes result, '<a href="https://example.com"'
    assert_includes result, 'target="_blank"'
    assert_includes result, 'rel="noopener"'
    assert_includes result, ">click here</a>"
  end

  test "inline_markdown strips outer p wrapper" do
    result = inline_markdown("Hello world")
    refute_match(/\A<p>/, result)
    refute_match(/<\/p>\z/, result)
    assert_includes result, "Hello world"
  end

  test "inline_markdown returns empty string for nil and blank" do
    assert_equal "", inline_markdown(nil)
    assert_equal "", inline_markdown("")
    assert_equal "", inline_markdown("   ")
  end

  test "inline_markdown sanitizes script tags" do
    result = inline_markdown("<script>alert('xss')</script>Hello")
    assert_no_match(/<script/, result)
    assert_includes result, "Hello"
  end

  test "inline_markdown handles plain text with smart quotes" do
    result = inline_markdown("It's a \"test\"")
    # SmartyPants should convert quotes
    assert_includes result, "\u2019" # curly apostrophe
  end

  test "inline_markdown handles multiline text with br instead of nested p" do
    result = inline_markdown("Line one.\n\nLine two.")
    assert_includes result, "Line one."
    assert_includes result, "Line two."
    assert_includes result, "<br>"
    refute_match(/<p>/, result)
  end

  # ─── XSS defense: markdown sanitization ────────────────────

  test "markdown strips script tags" do
    result = markdown("<script>alert('xss')</script>Hello")
    assert_no_match(/<script/, result)
    assert_match(/Hello/, result)
  end

  test "markdown strips onerror attribute but keeps img tag" do
    result = markdown('<img onerror="alert(\'xss\')" src="ok.jpg">')
    assert_no_match(/onerror/, result)
    assert_match(/<img/, result)
    assert_match(/src="ok\.jpg"/, result)
  end

  test "markdown strips iframe tags entirely" do
    result = markdown('<iframe src="https://evil.com"></iframe>')
    assert_no_match(/<iframe/, result)
  end

  test "markdown strips onclick but keeps link" do
    result = markdown('<a onclick="steal()" href="https://ok.com">click</a>')
    assert_no_match(/onclick/, result)
    assert_match(/href="https:\/\/ok\.com"/, result)
    assert_match(/>click</, result)
  end

  test "markdown strips onmouseover but keeps div" do
    result = markdown('<div onmouseover="bad()">content</div>')
    assert_no_match(/onmouseover/, result)
    assert_match(/<div>content<\/div>/, result)
  end

  # ─── HTML blockquote markdown rendering ─────────────────────

  test "markdown renders links inside HTML blockquote tags" do
    input = '<blockquote>Here is a [link](https://example.com) in a blockquote</blockquote>'
    result = markdown(input)
    assert_match(/<blockquote>/, result)
    assert_match(/<a href="https:\/\/example\.com"/, result)
    assert_match(/>link</, result)
  end

  test "markdown renders bold and italic inside HTML blockquote tags" do
    input = '<blockquote>Some **bold** and *italic* text</blockquote>'
    result = markdown(input)
    assert_match(/<strong>bold<\/strong>/, result)
    assert_match(/<em>italic<\/em>/, result)
  end

  test "markdown blockquote with > syntax still works" do
    input = "> Here is a [link](https://example.com) in a blockquote"
    result = markdown(input)
    assert_match(/<blockquote>/, result)
    assert_match(/<a href="https:\/\/example\.com"/, result)
  end

  # ── comment_markdown ──

  test "comment_markdown returns empty string for blank input" do
    assert_equal "", comment_markdown(nil)
    assert_equal "", comment_markdown("")
  end

  test "comment_markdown renders bold" do
    result = comment_markdown("this is **bold** text")
    assert_includes result, "<strong>bold</strong>"
  end

  test "comment_markdown renders italic" do
    result = comment_markdown("this is *italic* text")
    assert_includes result, "<em>italic</em>"
  end

  test "comment_markdown renders links with nofollow" do
    result = comment_markdown("[click here](https://example.com)")
    assert_includes result, 'rel="nofollow noopener"'
    assert_includes result, 'target="_blank"'
    assert_includes result, 'href="https://example.com"'
  end

  test "comment_markdown auto-links bare URLs with nofollow" do
    result = comment_markdown("visit https://example.com/page today")
    assert_includes result, 'href="https://example.com/page"'
    assert_includes result, 'rel="nofollow noopener"'
  end

  test "comment_markdown escapes script tags" do
    result = comment_markdown('<script>alert("xss")</script>')
    assert_not_includes result, "<script>"
    assert_includes result, "&lt;script&gt;"
  end

  test "comment_markdown strips image tags" do
    result = comment_markdown('![evil](http://evil.com/img.png)')
    assert_not_includes result, "<img"
    assert_not_includes result, "evil.com"
  end

  test "comment_markdown strips headings" do
    result = comment_markdown("# Big Heading")
    assert_not_includes result, "<h1"
    assert_not_includes result, "<h1>"
  end

  test "comment_markdown produces hard wraps" do
    result = comment_markdown("line one\nline two")
    assert_includes result, "<br>"
  end

  test "comment_markdown escapes raw HTML to prevent nofollow bypass" do
    result = comment_markdown('<a href="https://evil.com" rel="dofollow">click</a>')
    assert_not_includes result, 'rel="dofollow"'
    assert_includes result, "&lt;a"
  end

  # ─── Admin timestamp helpers ────────────────────────────────
  include LocalTimeHelper

  test "admin_datetime returns time tag with correct format" do
    t = Time.utc(2026, 3, 8, 22, 30, 0)
    result = admin_datetime(t)
    assert_includes result, "<time"
    assert_includes result, 'data-format="%b %-d, %Y %-l:%M%P"'
    assert_includes result, 'datetime="2026-03-08T22:30:00Z"'
  end

  test "admin_date returns time tag with date-only format" do
    t = Time.utc(2026, 3, 8, 22, 30, 0)
    result = admin_date(t)
    assert_includes result, "<time"
    assert_includes result, 'data-format="%b %-d, %Y"'
  end

  test "admin_short_datetime returns time tag with short format" do
    t = Time.utc(2026, 3, 8, 22, 30, 0)
    result = admin_short_datetime(t)
    assert_includes result, "<time"
    assert_includes result, 'data-format="%b %-d %-l:%M%P"'
  end

  test "admin_time returns time tag with time-only format" do
    t = Time.utc(2026, 3, 8, 22, 30, 0)
    result = admin_time(t)
    assert_includes result, "<time"
    assert_includes result, 'data-format="%-l:%M%P"'
  end

  test "admin timestamp helpers return em-dash for nil" do
    assert_equal "—", admin_datetime(nil)
    assert_equal "—", admin_date(nil)
    assert_equal "—", admin_short_datetime(nil)
    assert_equal "—", admin_time(nil)
  end
end
