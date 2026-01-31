require "test_helper"

class TweetEmbedRendererTest < ActiveSupport::TestCase
  setup do
    @bundle = content_bundles(:thread_bundle)
    @tweet = content_sources(:garry_tweet)
  end

  # ─────────────────────────────────────────────────────────
  # Basic rendering
  # ─────────────────────────────────────────────────────────

  test "render returns blockquote for valid tweet URL" do
    result = TweetEmbedRenderer.render("https://x.com/garrytan/status/123456789")

    assert_includes result, "<blockquote"
    assert_includes result, "twitter-tweet"
  end

  test "render normalizes x.com to twitter.com" do
    result = TweetEmbedRenderer.render("https://x.com/user/status/123")

    assert_includes result, "twitter.com"
  end

  test "render with compact mode adds data-cards hidden" do
    result = TweetEmbedRenderer.render("https://x.com/user/status/123", compact: true)

    assert_includes result, 'data-cards="hidden"'
  end

  test "render without compact mode does not add data-cards hidden" do
    result = TweetEmbedRenderer.render("https://x.com/user/status/123", compact: false)

    refute_includes result, 'data-cards="hidden"'
    assert_includes result, 'data-conversation="none"'
  end

  # ─────────────────────────────────────────────────────────
  # Cached tweet lookup
  # ─────────────────────────────────────────────────────────

  test "render includes cached tweet content when available" do
    # Use the fixture tweet URL
    result = TweetEmbedRenderer.render(@tweet.source_url, bundle: @bundle)

    # Should include the tweet text as fallback content
    assert_includes result, "Building the future"
  end

  test "find_cached_tweet returns nil for blank tweet_id" do
    result = TweetEmbedRenderer.find_cached_tweet(nil)
    assert_nil result

    result = TweetEmbedRenderer.find_cached_tweet("")
    assert_nil result
  end

  test "find_cached_tweet finds tweet by tweet_id in metadata" do
    result = TweetEmbedRenderer.find_cached_tweet("123456789")

    assert result.present?
    assert_equal "garrytan", result[:author_username]
  end

  test "find_cached_tweet returns tweet data with expected keys" do
    result = TweetEmbedRenderer.find_cached_tweet("123456789")

    assert result.key?(:text)
    assert result.key?(:author_name)
    assert result.key?(:author_username)
    assert result.key?(:tweeted_at)
  end

  test "find_cached_tweet falls back to XPost table" do
    # Create an XPost that doesn't have a ContentSource
    xpost = XPost.create!(
      tweet_id: "999999888",
      text: "Test XPost tweet",
      author_username: "testuser",
      tweeted_at: 1.day.ago,
      x_account: x_accounts(:garrytan)
    )

    result = TweetEmbedRenderer.find_cached_tweet("999999888")

    assert result.present?
    assert_equal "Test XPost tweet", result[:text]
    assert_equal "testuser", result[:author_username]
  ensure
    xpost&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Extract tweet text
  # ─────────────────────────────────────────────────────────

  test "extract_tweet_text returns raw content for regular tweets" do
    result = TweetEmbedRenderer.extract_tweet_text(@tweet)

    assert_includes result, "Building the future"
  end

  test "extract_tweet_text extracts reposted content" do
    source = stub(raw_content: "[Reposted from @other]: The reposted content here\n\nSome other text")

    result = TweetEmbedRenderer.extract_tweet_text(source)

    assert_equal "The reposted content here", result
  end

  test "extract_tweet_text removes RT prefix" do
    source = stub(raw_content: "RT @someone: The original tweet text")

    result = TweetEmbedRenderer.extract_tweet_text(source)

    assert_equal "The original tweet text", result
  end

  # ─────────────────────────────────────────────────────────
  # Fallback card rendering
  # ─────────────────────────────────────────────────────────

  test "render_fallback_card renders all fields" do
    tweet_data = {
      text: "Test tweet content",
      author_name: "Test Author",
      author_username: "testauthor",
      tweeted_at: Time.zone.parse("2024-01-15")
    }

    result = TweetEmbedRenderer.render_fallback_card(tweet_data, "https://x.com/testauthor/status/123")

    assert_includes result, "Test tweet content"
    assert_includes result, "Test Author"
    assert_includes result, "@testauthor"
    assert_includes result, "Jan 15, 2024"
    assert_includes result, "Archived tweet"
  end

  test "render_fallback_card handles missing author_name" do
    tweet_data = {
      text: "Test tweet",
      author_name: nil,
      author_username: "user",
      tweeted_at: nil
    }

    result = TweetEmbedRenderer.render_fallback_card(tweet_data, "https://x.com/user/status/123")

    # Should show @username when author_name is missing
    assert_includes result, "@user"
  end

  test "render_fallback_card handles missing text" do
    tweet_data = {
      text: nil,
      author_username: "user"
    }

    result = TweetEmbedRenderer.render_fallback_card(tweet_data, "https://x.com/user/status/123")

    assert_includes result, "Tweet unavailable"
  end

  # ─────────────────────────────────────────────────────────
  # URL normalization
  # ─────────────────────────────────────────────────────────

  test "render handles both x.com and twitter.com URLs" do
    result1 = TweetEmbedRenderer.render("https://x.com/user/status/123")
    result2 = TweetEmbedRenderer.render("https://twitter.com/user/status/123")

    # Both should produce similar output (with twitter.com in the URL)
    assert_includes result1, "twitter.com"
    assert_includes result2, "twitter.com"
  end
end
