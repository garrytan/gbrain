require "test_helper"

class TweetBlockquoteRendererTest < ActiveSupport::TestCase
  setup do
    @url = "https://x.com/garrytan/status/123456789"
    @bundle = content_bundles(:thread_bundle)
  end

  test "renders X-style card with tweet text" do
    result = TweetBlockquoteRenderer.render("The key insight here", url: @url, bundle: @bundle)

    assert_includes result, "tweet-card"
    assert_includes result, "border-radius: 16px"
    assert_includes result, "The key insight here"
  end

  test "renders author attribution from cached tweet" do
    result = TweetBlockquoteRenderer.render("Some text", url: @url, bundle: @bundle)

    assert_includes result, "garrytan"
  end

  test "strips leading and trailing quotes from text" do
    result = TweetBlockquoteRenderer.render('"Quoted text here"', url: @url, bundle: @bundle)

    # Should render the text without outer quotes
    assert_includes result, "Quoted text here"
    # The card should not contain double-quoted wrapping
    refute_match(/"Quoted text here"/, result)
  end

  test "handles missing cached tweet data gracefully" do
    url = "https://x.com/unknown/status/999999999"
    result = TweetBlockquoteRenderer.render("Fallback text", url: url)

    assert_includes result, "tweet-card"
    assert_includes result, "Fallback text"
    # Should extract username from URL
    assert_includes result, "unknown"
  end

  test "renders inline markdown in text without double-escaping" do
    result = TweetBlockquoteRenderer.render("This is **bold** text", url: @url, bundle: @bundle)

    assert_includes result, "<strong>bold</strong>"
    refute_includes result, "&lt;strong&gt;"
  end

  test "uses render_tweet_aside for consistent X-style card design" do
    result = TweetBlockquoteRenderer.render("Test", url: @url, bundle: @bundle)

    # X-style card — white bg, rounded border, system font, not amber/serif
    assert_includes result, "tweet-card"
    assert_includes result, "#cfd9de"
    assert_includes result, "border-radius: 16px"
    refute_includes result, "bg-amber"
    refute_includes result, "font-serif"
  end

  test "blockquote handler registered in EmbedRegistry" do
    EmbedRegistry.reset!
    handler = EmbedRegistry.handlers.find { |h| h[:name] == :blockquote }

    assert handler, "blockquote handler should be registered"
    refute handler[:needs_twitter_widgets]
  end

  test "blockquote pattern extracts URL and text" do
    EmbedRegistry.reset!
    text = '{{blockquote:https://x.com/user/status/123|The quoted text}}'
    _, extractions = EmbedRegistry.extract_all(text)

    assert_equal 1, extractions.length
    assert_equal :blockquote, extractions[0][:handler][:name]
    assert_equal "https://x.com/user/status/123", extractions[0][:entry][:url]
    assert_equal "The quoted text", extractions[0][:entry][:text]
  end

  test "blockquote pattern matches both twitter.com and x.com" do
    EmbedRegistry.reset!
    handler = EmbedRegistry.handlers.find { |h| h[:name] == :blockquote }

    assert_match handler[:pattern], "{{blockquote:https://twitter.com/user/status/123|text}}"
    assert_match handler[:pattern], "{{blockquote:https://x.com/user/status/456|text}}"
  end
end
