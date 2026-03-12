require "test_helper"

class EmbedRegistryTest < ActiveSupport::TestCase
  setup do
    EmbedRegistry.reset!
  end

  teardown do
    EmbedRegistry.reset!
  end

  # ─────────────────────────────────────────────────────────
  # extract_all — individual handler patterns
  # ─────────────────────────────────────────────────────────

  test "extract_all extracts tweet embed" do
    text = "Hello {{tweet:https://x.com/garrytan/status/123}} world"
    protected, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :tweet, extractions[0][:handler][:name]
    assert_equal "https://x.com/garrytan/status/123", extractions[0][:entry][:url]
    assert_nil extractions[0][:entry][:mode]
    assert_includes protected, "EMBED_PLACEHOLDER_0"
    refute_includes protected, "{{tweet:"
  end

  test "extract_all extracts tweet with compact mode" do
    text = "{{tweet:https://x.com/user/status/456|compact}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal "compact", extractions[0][:entry][:mode]
  end

  test "extract_all extracts media embed" do
    text = "Check {{media:42|My caption}} out"
    protected, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :media, extractions[0][:handler][:name]
    assert_equal 42, extractions[0][:entry][:id]
    assert_equal "My caption", extractions[0][:entry][:caption]
    assert_includes protected, "EMBED_PLACEHOLDER_0"
  end

  test "extract_all extracts media without caption" do
    text = "{{media:99}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal 99, extractions[0][:entry][:id]
    assert_nil extractions[0][:entry][:caption]
  end

  test "extract_all extracts excerpt embed" do
    text = "{{excerpt:3|The quote text here}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :excerpt, extractions[0][:handler][:name]
    assert_equal 3, extractions[0][:entry][:article_id]
    assert_equal "The quote text here", extractions[0][:entry][:text]
    assert_nil extractions[0][:entry][:speaker]
  end

  test "extract_all extracts excerpt with speaker" do
    text = "{{excerpt:2|Some quote|John Doe}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal "John Doe", extractions[0][:entry][:speaker]
  end

  test "extract_all extracts youtube embed" do
    text = "{{youtube:dQw4w9WgXcQ|A great video}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :youtube, extractions[0][:handler][:name]
    assert_equal "dQw4w9WgXcQ", extractions[0][:entry][:url_or_id]
    assert_equal "A great video", extractions[0][:entry][:caption]
  end

  test "extract_all extracts pdf embed" do
    text = "{{pdf:https://example.com/doc.pdf|Read this}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :pdf, extractions[0][:handler][:name]
    assert_equal "https://example.com/doc.pdf", extractions[0][:entry][:url]
    assert_equal "Read this", extractions[0][:entry][:caption]
  end

  # ─────────────────────────────────────────────────────────
  # extract_all — mixed embeds
  # ─────────────────────────────────────────────────────────

  test "extract_all handles multiple embed types in one text" do
    text = <<~TEXT
      Start {{tweet:https://x.com/user/status/1}} middle
      {{media:5}} and {{excerpt:1|quote text}}
      {{youtube:abc12345678}} end
    TEXT
    protected, extractions = EmbedRegistry.extract_all(text)

    assert_equal 4, extractions.length
    assert_equal [:tweet, :media, :excerpt, :youtube], extractions.map { |e| e[:handler][:name] }
    # All placeholders should be numbered sequentially
    assert_includes protected, "EMBED_PLACEHOLDER_0"
    assert_includes protected, "EMBED_PLACEHOLDER_1"
    assert_includes protected, "EMBED_PLACEHOLDER_2"
    assert_includes protected, "EMBED_PLACEHOLDER_3"
    # No raw embed syntax should remain
    refute_match(/\{\{/, protected)
  end

  test "extract_all returns unchanged text when no embeds present" do
    text = "Just some plain text with no embeds."
    protected, extractions = EmbedRegistry.extract_all(text)

    assert_equal text, protected
    assert_empty extractions
  end

  # ─────────────────────────────────────────────────────────
  # preload — batching
  # ─────────────────────────────────────────────────────────

  test "preload calls handler preload lambda with grouped entries" do
    preload_calls = []
    handler = {
      name: :test_handler,
      pattern: /\{\{test:(\d+)\}\}/,
      extract: ->(md) { { id: md[1].to_i } },
      preload: ->(entries, bundle:) { preload_calls << entries.length },
      render: ->(entry, bundle:, post:, context:) { "<p>#{entry[:id]}</p>" },
      needs_twitter_widgets: false
    }

    extractions = [
      { handler: handler, entry: { id: 1 }, placeholder: "P_0" },
      { handler: handler, entry: { id: 2 }, placeholder: "P_1" }
    ]

    EmbedRegistry.preload(extractions, bundle: nil)
    assert_equal [2], preload_calls
  end

  test "preload skips handlers without preload lambda" do
    handler = {
      name: :no_preload,
      pattern: /x/,
      extract: ->(md) { {} },
      preload: nil,
      render: ->(entry, bundle:, post:, context:) { "" },
      needs_twitter_widgets: false
    }

    extractions = [{ handler: handler, entry: {}, placeholder: "P_0" }]
    # Should not raise — handler without preload is simply skipped
    EmbedRegistry.preload(extractions, bundle: nil)
    assert true # Verify no exception raised
  end

  test "preload rescues and logs errors" do
    handler = {
      name: :failing_preload,
      pattern: /x/,
      extract: ->(md) { {} },
      preload: ->(entries, bundle:) { raise "boom" },
      render: ->(entry, bundle:, post:, context:) { "" },
      needs_twitter_widgets: false
    }

    extractions = [{ handler: handler, entry: {}, placeholder: "P_0" }]
    # Should not raise — rescued with warning log
    assert_nothing_raised { EmbedRegistry.preload(extractions, bundle: nil) }
  end

  # ─────────────────────────────────────────────────────────
  # render_all — placeholder replacement
  # ─────────────────────────────────────────────────────────

  test "render_all replaces placeholder wrapped in p tags" do
    handler = {
      name: :test,
      render: ->(entry, bundle:, post:, context:) { "<div>Rendered</div>" },
      needs_twitter_widgets: false
    }

    html = "<p>EMBED_PLACEHOLDER_0</p>"
    extractions = [{ handler: handler, entry: {}, placeholder: "EMBED_PLACEHOLDER_0" }]

    result = EmbedRegistry.render_all(html, extractions, bundle: nil, post: nil)
    assert_equal "<div>Rendered</div>", result
  end

  test "render_all replaces inline placeholder" do
    handler = {
      name: :test,
      render: ->(entry, bundle:, post:, context:) { "<span>inline</span>" },
      needs_twitter_widgets: false
    }

    html = "Before EMBED_PLACEHOLDER_0 after"
    extractions = [{ handler: handler, entry: {}, placeholder: "EMBED_PLACEHOLDER_0" }]

    result = EmbedRegistry.render_all(html, extractions, bundle: nil, post: nil)
    assert_equal "Before <span>inline</span> after", result
  end

  test "render_all removes placeholder when render returns nil" do
    handler = {
      name: :test,
      render: ->(entry, bundle:, post:, context:) { nil },
      needs_twitter_widgets: false
    }

    html = "<p>EMBED_PLACEHOLDER_0</p>"
    extractions = [{ handler: handler, entry: {}, placeholder: "EMBED_PLACEHOLDER_0" }]

    result = EmbedRegistry.render_all(html, extractions, bundle: nil, post: nil)
    assert_equal "", result
  end

  test "render_all removes placeholder when render returns empty string" do
    handler = {
      name: :test,
      render: ->(entry, bundle:, post:, context:) { "" },
      needs_twitter_widgets: false
    }

    html = "<p>  EMBED_PLACEHOLDER_0  </p>"
    extractions = [{ handler: handler, entry: {}, placeholder: "EMBED_PLACEHOLDER_0" }]

    result = EmbedRegistry.render_all(html, extractions, bundle: nil, post: nil)
    assert_equal "", result
  end

  # ─────────────────────────────────────────────────────────
  # render_all — per-handler error rescue
  # ─────────────────────────────────────────────────────────

  test "render_all rescues per-handler render failure and removes placeholder" do
    good_handler = {
      name: :good,
      render: ->(entry, bundle:, post:, context:) { "<p>OK</p>" },
      needs_twitter_widgets: false
    }
    bad_handler = {
      name: :bad,
      render: ->(entry, bundle:, post:, context:) { raise "render exploded" },
      needs_twitter_widgets: false
    }

    html = "<p>EMBED_PLACEHOLDER_0</p>\n<p>EMBED_PLACEHOLDER_1</p>"
    extractions = [
      { handler: bad_handler, entry: {}, placeholder: "EMBED_PLACEHOLDER_0" },
      { handler: good_handler, entry: {}, placeholder: "EMBED_PLACEHOLDER_1" }
    ]

    result = EmbedRegistry.render_all(html, extractions, bundle: nil, post: nil)
    # Bad handler placeholder removed, good handler rendered
    assert_includes result, "<p>OK</p>"
    refute_includes result, "EMBED_PLACEHOLDER"
  end

  # ─────────────────────────────────────────────────────────
  # needs_twitter_widgets flag
  # ─────────────────────────────────────────────────────────

  test "tweet handler sets needs_twitter_widgets true" do
    handler = EmbedRegistry.handlers.find { |h| h[:name] == :tweet }
    assert handler[:needs_twitter_widgets]
  end

  test "non-tweet handlers set needs_twitter_widgets false" do
    EmbedRegistry.handlers.reject { |h| h[:name] == :tweet }.each do |handler|
      refute handler[:needs_twitter_widgets], "#{handler[:name]} should not need twitter widgets"
    end
  end

  # ─────────────────────────────────────────────────────────
  # register — custom handler
  # ─────────────────────────────────────────────────────────

  test "register adds a custom handler" do
    custom = {
      name: :custom,
      pattern: /\{\{custom:([^}]+)\}\}/,
      extract: ->(md) { { value: md[1] } },
      preload: nil,
      render: ->(entry, bundle:, post:, context:) { "<em>#{entry[:value]}</em>" },
      needs_twitter_widgets: false
    }
    EmbedRegistry.register(custom)

    text = "{{custom:hello}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :custom, extractions[0][:handler][:name]
    assert_equal "hello", extractions[0][:entry][:value]
  end

  # ─────────────────────────────────────────────────────────
  # Handler patterns — edge cases
  # ─────────────────────────────────────────────────────────

  test "tweet pattern matches both twitter.com and x.com" do
    tweet_handler = EmbedRegistry.handlers.find { |h| h[:name] == :tweet }

    assert_match tweet_handler[:pattern], "{{tweet:https://twitter.com/user/status/123}}"
    assert_match tweet_handler[:pattern], "{{tweet:https://x.com/user/status/456}}"
    refute_match tweet_handler[:pattern], "{{tweet:https://mastodon.social/@user/123}}"
  end

  test "pdf pattern requires http/https URL" do
    pdf_handler = EmbedRegistry.handlers.find { |h| h[:name] == :pdf }

    assert_match pdf_handler[:pattern], "{{pdf:https://example.com/doc.pdf}}"
    refute_match pdf_handler[:pattern], "{{pdf:file:///etc/passwd}}"
  end

  test "unknown embed syntax passes through unchanged" do
    text = "{{unknown:something}} stays intact"
    protected, extractions = EmbedRegistry.extract_all(text)

    assert_empty extractions
    assert_equal text, protected
  end

  # ─────────────────────────────────────────────────────────
  # Preload stores data in entries (no global state)
  # ─────────────────────────────────────────────────────────

  test "tweet preload stores content source in extraction entry" do
    tweet_id = "123456789012345"
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/#{tweet_id}",
      raw_content: "Test tweet content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "testuser" }
    )

    tweet_handler = EmbedRegistry.handlers.find { |h| h[:name] == :tweet }
    extractions = [{
      handler: tweet_handler,
      entry: { url: "https://x.com/testuser/status/#{tweet_id}", mode: nil },
      placeholder: "EMBED_PLACEHOLDER_0"
    }]

    EmbedRegistry.preload(extractions, bundle: nil)

    assert_equal cs, extractions[0][:entry][:preloaded_source]
  end

  test "media preload stores media records in extraction entries" do
    tweet_handler = EmbedRegistry.handlers.find { |h| h[:name] == :media }
    # Create test media
    source = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/test/status/111",
      raw_content: "test"
    )
    media = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      original_url: "https://example.com/test.jpg",
      source_id: "media_1"
    )

    extractions = [{
      handler: tweet_handler,
      entry: { id: media.id, caption: nil },
      placeholder: "EMBED_PLACEHOLDER_0"
    }]

    EmbedRegistry.preload(extractions, bundle: nil)
    assert_equal media, extractions[0][:entry][:media]
  end

  # ─────────────────────────────────────────────────────────
  # Social media handlers (Instagram, TikTok, Threads)
  # ─────────────────────────────────────────────────────────

  test "extract_all extracts Instagram embed" do
    text = "Check this out {{instagram:https://www.instagram.com/p/CxR7pNbO3Kw/}} wow"
    protected, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :instagram, extractions[0][:handler][:name]
    assert_equal "https://www.instagram.com/p/CxR7pNbO3Kw/", extractions[0][:entry][:url]
    assert_includes protected, "EMBED_PLACEHOLDER_0"
  end

  test "extract_all extracts TikTok embed" do
    text = "{{tiktok:https://www.tiktok.com/@garrytan/video/7312345678901234567}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :tiktok, extractions[0][:handler][:name]
    assert_equal "https://www.tiktok.com/@garrytan/video/7312345678901234567", extractions[0][:entry][:url]
  end

  test "extract_all extracts Threads embed" do
    text = "{{threads:https://www.threads.net/@garrytan/post/CxR7pNbO3Kw}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :threads, extractions[0][:handler][:name]
  end

  test "extract_all extracts social media embed with caption" do
    text = "{{instagram:https://www.instagram.com/p/CxR7pNbO3Kw/|My photo}}"
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal "My photo", extractions[0][:entry][:caption]
  end

  test "default_handlers includes all three social media platforms" do
    handler_names = EmbedRegistry.handlers.map { |h| h[:name] }
    assert_includes handler_names, :instagram
    assert_includes handler_names, :tiktok
    assert_includes handler_names, :threads
  end

  # ─────────────────────────────────────────────────────────
  # auto_expand_urls — bare URL to embed syntax conversion
  # ─────────────────────────────────────────────────────────

  test "auto_expand_urls wraps bare YouTube URL" do
    text = "Check this out:\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ\nNice!"
    result = EmbedRegistry.auto_expand_urls(text)

    assert_includes result, "{{youtube:https://www.youtube.com/watch?v=dQw4w9WgXcQ}}"
    assert_includes result, "Check this out:"  # Non-URL lines preserved
    assert_includes result, "Nice!"
  end

  test "auto_expand_urls wraps bare X/Twitter URL" do
    text = "https://x.com/garrytan/status/1234567890"
    result = EmbedRegistry.auto_expand_urls(text)

    assert_includes result, "{{tweet:https://x.com/garrytan/status/1234567890}}"
  end

  test "auto_expand_urls wraps bare Instagram URL" do
    text = "https://www.instagram.com/p/CxR7pNbO3Kw/"
    result = EmbedRegistry.auto_expand_urls(text)

    assert_includes result, "{{instagram:https://www.instagram.com/p/CxR7pNbO3Kw/}}"
  end

  test "auto_expand_urls wraps bare TikTok URL" do
    text = "https://www.tiktok.com/@garrytan/video/7312345678901234567"
    result = EmbedRegistry.auto_expand_urls(text)

    assert_includes result, "{{tiktok:https://www.tiktok.com/@garrytan/video/7312345678901234567}}"
  end

  test "auto_expand_urls wraps bare Threads URL" do
    text = "https://www.threads.net/@garrytan/post/CxR7pNbO3Kw"
    result = EmbedRegistry.auto_expand_urls(text)

    assert_includes result, "{{threads:https://www.threads.net/@garrytan/post/CxR7pNbO3Kw}}"
  end

  test "auto_expand_urls wraps bare threads.com URL" do
    text = "https://www.threads.com/@zuck/post/DVrwsE5EdSz?xmt=AQF0Nfygtfza"
    result = EmbedRegistry.auto_expand_urls(text)

    assert_includes result, "{{threads:https://www.threads.com/@zuck/post/DVrwsE5EdSz?xmt=AQF0Nfygtfza}}"
  end

  test "auto_expand_urls does not wrap URLs in code blocks" do
    text = "```\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ\n```"
    result = EmbedRegistry.auto_expand_urls(text)

    refute_includes result, "{{youtube:"
  end

  test "auto_expand_urls does not wrap already-embedded URLs" do
    text = "{{youtube:https://www.youtube.com/watch?v=dQw4w9WgXcQ}}"
    result = EmbedRegistry.auto_expand_urls(text)

    # Should not double-wrap
    assert_equal text, result
  end

  test "auto_expand_urls does not wrap URLs in middle of text" do
    text = "Check out https://www.youtube.com/watch?v=dQw4w9WgXcQ for more info"
    result = EmbedRegistry.auto_expand_urls(text)

    refute_includes result, "{{youtube:"
    assert_equal text, result
  end

  test "auto_expand_urls handles blank input" do
    assert_nil EmbedRegistry.auto_expand_urls(nil)
    assert_equal "", EmbedRegistry.auto_expand_urls("")
  end

  test "auto_expand_urls does not wrap non-matching URLs" do
    text = "https://example.com/article"
    result = EmbedRegistry.auto_expand_urls(text)

    assert_equal text, result
  end

  test "auto_expand_urls handles multiple URLs" do
    text = "https://www.youtube.com/watch?v=abc123abc12\nhttps://www.instagram.com/p/CxR7pNbO3Kw/"
    result = EmbedRegistry.auto_expand_urls(text)

    assert_includes result, "{{youtube:"
    assert_includes result, "{{instagram:"
  end
end
