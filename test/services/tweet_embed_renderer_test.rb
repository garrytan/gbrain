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

  test "find_cached_tweet returns tweet data with expected keys including likes and avatar" do
    result = TweetEmbedRenderer.find_cached_tweet("123456789")

    assert result.key?(:text)
    assert result.key?(:author_name)
    assert result.key?(:author_username)
    assert result.key?(:author_avatar_cdn_url)
    assert result.key?(:tweeted_at)
    assert result.key?(:likes)
  end

  test "find_cached_tweet returns author_avatar_cdn_url from metadata" do
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/900",
      raw_content: "A tweet",
      metadata: {
        "tweet_id" => "900",
        "author_username" => "testuser",
        "author_avatar_cdn_url" => "https://cdn.example.com/author_avatars/testuser.jpg"
      }
    )

    result = TweetEmbedRenderer.find_cached_tweet("900")

    assert_equal "https://cdn.example.com/author_avatars/testuser.jpg", result[:author_avatar_cdn_url]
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
    assert_includes result, "tweet-card"
    assert_includes result, "border-radius: 16px"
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

  # ─────────────────────────────────────────────────────────
  # Three-tier rendering
  # ─────────────────────────────────────────────────────────

  test "tier 1: short tweet renders Twitter widget blockquote" do
    short_text = "Short tweet under 280 chars."
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/111",
      raw_content: short_text,
      metadata: { "tweet_id" => "111", "author_username" => "testuser", "author_name" => "Test" }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/111")

    # Tier 1: should use Twitter widget (blockquote with twitter-tweet class)
    assert_includes result, "twitter-tweet"
    assert_includes result, "<blockquote"
  end

  test "tier 2: medium tweet renders X-style card" do
    medium_text = "A" * 300
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/222",
      raw_content: medium_text,
      metadata: { "tweet_id" => "222", "author_username" => "testuser", "author_name" => "Test" }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/222")

    # Tier 2: X-style card, NOT a Twitter widget
    assert_includes result, "tweet-card"
    assert_includes result, "border-radius: 16px"
    assert_includes result, "border: 1px solid #cfd9de"
    refute_includes result, "twitter-tweet"
    # Should show full text
    assert_includes result, medium_text
    # Should NOT have text-clamp controller
    refute_includes result, "text-clamp"
  end

  test "tier 2: 3499-char tweet renders full card without truncation" do
    text = "A" * 3499
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/333",
      raw_content: text,
      metadata: { "tweet_id" => "333", "author_username" => "testuser" }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/333")

    assert_includes result, "tweet-card"
    refute_includes result, "text-clamp"
  end

  test "tier 3: 3501-char tweet renders with text-clamp controller" do
    text = "A" * 3501
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/444",
      raw_content: text,
      metadata: { "tweet_id" => "444", "author_username" => "testuser" }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/444")

    assert_includes result, "tweet-card"
    assert_includes result, 'data-controller="text-clamp"'
    assert_includes result, "Show more"
  end

  test "tier 2 preserves newlines with white-space pre-wrap" do
    text = "Line one.\n\nLine two.\n\nLine three." + ("x" * 260)
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/555",
      raw_content: text,
      metadata: { "tweet_id" => "555", "author_username" => "testuser" }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/555")

    assert_includes result, "white-space: pre-wrap"
  end

  test "nil cached data falls to Twitter widget" do
    # No ContentSource, no XPost — should render bare widget
    result = TweetEmbedRenderer.render("https://x.com/nobody/status/999999999999")

    assert_includes result, "twitter-tweet"
    assert_includes result, "twitter.com/nobody/status/999999999999"
  end

  # ─────────────────────────────────────────────────────────
  # Engagement stats
  # ─────────────────────────────────────────────────────────

  test "engagement stats shown when likes > 0" do
    text = "A" * 300
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/666",
      raw_content: text,
      metadata: {
        "tweet_id" => "666",
        "author_username" => "testuser",
        "public_metrics" => { "like_count" => 12500 }
      }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/666")

    assert_includes result, "12.5K likes"
  end

  test "engagement stats hidden when likes is 0" do
    text = "A" * 300
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/777",
      raw_content: text,
      metadata: {
        "tweet_id" => "777",
        "author_username" => "testuser",
        "public_metrics" => { "like_count" => 0 }
      }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/777")

    refute_includes result, "likes"
  end

  test "engagement stats hidden when likes is nil" do
    text = "A" * 300
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/888",
      raw_content: text,
      metadata: { "tweet_id" => "888", "author_username" => "testuser" }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/888")

    refute_includes result, "likes"
  end

  test "find_cached_tweet returns likes from ContentSource metadata" do
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/999",
      raw_content: "A tweet",
      metadata: {
        "tweet_id" => "999",
        "author_username" => "testuser",
        "public_metrics" => { "like_count" => 42 }
      }
    )

    result = TweetEmbedRenderer.find_cached_tweet("999")

    assert_equal 42, result[:likes]
  end

  # ─────────────────────────────────────────────────────────
  # Sentence truncation
  # ─────────────────────────────────────────────────────────

  test "truncate_at_sentence finds last sentence boundary" do
    text = "First sentence. Second sentence. Third sentence that goes on."
    result = TweetEmbedRenderer.truncate_at_sentence(text, 35)

    assert_equal "First sentence. Second sentence.", result
  end

  test "truncate_at_sentence falls back to space when no sentence boundary" do
    text = "One long word followed by another and another"
    result = TweetEmbedRenderer.truncate_at_sentence(text, 30)

    assert_equal "One long word followed by", result
  end

  test "truncate_at_sentence returns text unchanged if under max" do
    text = "Short text."
    result = TweetEmbedRenderer.truncate_at_sentence(text, 100)

    assert_equal text, result
  end

  # ─────────────────────────────────────────────────────────
  # render_tweet_aside (shared method)
  # ─────────────────────────────────────────────────────────

  test "render_tweet_aside renders card with author and date" do
    tweet_data = {
      author_name: "Garry Tan",
      author_username: "garrytan",
      tweeted_at: Time.zone.parse("2024-06-15"),
      likes: nil
    }

    result = TweetEmbedRenderer.render_tweet_aside("Some text", tweet_data, "https://x.com/garrytan/status/123")

    assert_includes result, "tweet-card"
    assert_includes result, "Garry Tan"
    assert_includes result, "@garrytan"
    assert_includes result, "Jun 15, 2024"
    # Date should be a link to the tweet
    assert_match(/href="https:\/\/x\.com\/garrytan\/status\/123"[^>]*>Jun 15, 2024<\/a>/, result)
  end

  test "render_tweet_aside with truncated flag adds text-clamp controller" do
    tweet_data = { author_username: "user", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside("Long text", tweet_data, "https://x.com/user/status/1", truncated: true)

    assert_includes result, 'data-controller="text-clamp"'
    assert_includes result, "data-text-clamp-target=\"text\""
    assert_includes result, "data-text-clamp-target=\"toggle\""
  end

  test "render_tweet_aside without truncation has no text-clamp" do
    tweet_data = { author_username: "user", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside("Short text", tweet_data, "https://x.com/user/status/1")

    refute_includes result, "text-clamp"
  end

  # ─────────────────────────────────────────────────────────
  # Avatar rendering
  # ─────────────────────────────────────────────────────────

  test "avatar_html renders img with CDN URL and onerror fallback" do
    tweet_data = {
      author_username: "garrytan",
      author_name: "Garry Tan",
      author_avatar_cdn_url: "https://cdn.example.com/author_avatars/garrytan.jpg"
    }

    result = TweetEmbedRenderer.send(:avatar_html, tweet_data)

    assert_includes result, 'src="https://cdn.example.com/author_avatars/garrytan.jpg"'
    assert_includes result, "onerror"
    assert_includes result, "border-radius: 50%"
    # Fallback div should be hidden when CDN URL present
    assert_includes result, "display:none"
    assert_includes result, ">G</div>"
  end

  test "avatar_html renders initial-letter fallback when no CDN URL" do
    tweet_data = {
      author_username: "garrytan",
      author_name: "Garry Tan",
      author_avatar_cdn_url: nil
    }

    result = TweetEmbedRenderer.send(:avatar_html, tweet_data)

    # No <img> tag when no CDN URL
    refute_includes result, "<img"
    # Black circle with initial letter
    assert_includes result, "background-color: #000"
    assert_includes result, "display:flex"
    assert_includes result, ">G</div>"
  end

  test "avatar_html uses username initial when author_name is blank" do
    tweet_data = {
      author_username: "someone",
      author_name: nil,
      author_avatar_cdn_url: nil
    }

    result = TweetEmbedRenderer.send(:avatar_html, tweet_data)

    assert_includes result, ">S</div>"
  end

  test "avatar_html defaults to X when both name and username blank" do
    tweet_data = {
      author_username: "",
      author_name: nil,
      author_avatar_cdn_url: nil
    }

    result = TweetEmbedRenderer.send(:avatar_html, tweet_data)

    assert_includes result, ">X</div>"
  end

  # ─────────────────────────────────────────────────────────
  # Card structure
  # ─────────────────────────────────────────────────────────

  test "card includes X logo SVG linking to tweet URL" do
    tweet_data = { author_username: "user", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside("Text", tweet_data, "https://x.com/user/status/1")

    assert_includes result, "<svg"
    assert_includes result, 'href="https://x.com/user/status/1"'
  end

  # ─────────────────────────────────────────────────────────
  # Quote tweet rendering
  # ─────────────────────────────────────────────────────────

  test "quote tweet renders nested card inside parent card" do
    text = "Check this out https://t.co/abc\n\n[Quoting @sebkrier]:\nThe Moltbook stuff is mostly a nothingburger."
    tweet_data = { author_username: "garrytan", author_name: "Garry Tan", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # Main tweet text should NOT contain the [Quoting...] block
    refute_includes result, "[Quoting @sebkrier]"
    # Should have a nested quote card
    assert_includes result, "tweet-quote-card"
    assert_includes result, "@sebkrier"
    assert_includes result, "The Moltbook stuff is mostly a nothingburger."
    # Parent card should still have the main text
    assert_includes result, "Check this out"
  end

  test "quote tweet card has smaller avatar with initial" do
    text = "Great thread\n\n[Quoting @someuser]:\nSome quoted content."
    tweet_data = { author_username: "garrytan", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # Quote card should have a small 20px avatar
    assert_includes result, "width: 20px"
    assert_includes result, ">S</div>"
  end

  test "tweet without quote has no nested card" do
    text = "Just a regular tweet with no quote."
    tweet_data = { author_username: "user", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/user/status/1")

    refute_includes result, "tweet-quote-card"
  end

  test "extract_quote_tweet splits text and builds card" do
    text = "My thoughts https://t.co/xyz\n\n[Quoting @other]:\nQuoted text here"
    main, quote = TweetEmbedRenderer.send(:extract_quote_tweet, text, tweet_data: {})

    assert_equal "My thoughts https://t.co/xyz", main.strip
    assert_includes quote, "tweet-quote-card"
    assert_includes quote, "@other"
    assert_includes quote, "Quoted text here"
  end

  test "extract_quote_tweet returns nil quote for non-quote tweets" do
    text = "Just a normal tweet."
    main, quote = TweetEmbedRenderer.send(:extract_quote_tweet, text, tweet_data: {})

    assert_equal "Just a normal tweet.", main
    assert_nil quote
  end

  test "quote tweet card shows date and links to quoted tweet when referenced_tweets available" do
    # Create the quoted tweet's ContentSource so we can look up its date
    quoted_cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/sebkrier/status/77777",
      raw_content: "The Moltbook stuff is still mostly a nothingburger.",
      published_at: Time.zone.parse("2026-01-15"),
      metadata: { "tweet_id" => "77777", "author_username" => "sebkrier" }
    )

    text = "Short parent tweet\n\n[Quoting @sebkrier]:\nThe Moltbook stuff."
    tweet_data = {
      author_username: "garrytan",
      likes: nil,
      referenced_tweets: [{ "id" => "77777", "type" => "quoted" }]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # Quote card should link to the quoted tweet
    assert_includes result, "x.com/sebkrier/status/77777"
    # Quote card should show the date
    assert_includes result, "Jan 15, 2026"
  ensure
    quoted_cs&.destroy
  end

  test "quote tweet uses preloaded quoted_tweet_dates instead of DB query" do
    # No ContentSource created — the date comes from the preloaded hash, not the DB
    text = "Parent tweet\n\n[Quoting @sebkrier]:\nQuoted text here."
    tweet_data = {
      author_username: "garrytan",
      likes: nil,
      referenced_tweets: [{ "id" => "88888", "type" => "quoted" }],
      quoted_tweet_dates: { "88888" => Time.zone.parse("2026-02-20") }
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    assert_includes result, "x.com/sebkrier/status/88888"
    assert_includes result, "Feb 20, 2026"
  end

  test "quote tweet card works without referenced_tweets (no date, no link)" do
    text = "Parent tweet\n\n[Quoting @someone]:\nQuoted text."
    tweet_data = { author_username: "garrytan", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    assert_includes result, "tweet-quote-card"
    assert_includes result, "@someone"
    # No date or link when no referenced_tweets
    refute_match(/someone\/status/, result)
  end

  test "multi-paragraph quote tweet: ALL paragraphs go into quote card, not parent" do
    # This is the real-world bug: seb's multi-paragraph tweet was getting split,
    # with only the first paragraph in the quote card and the rest absorbed into
    # garrytan's parent tweet body — misattributing seb's words to garry.
    text = <<~TEXT.strip
      Short parent tweet https://t.co/abc

      [Quoting @sebkrier]:
      First paragraph of quoted tweet.

      Second paragraph of quoted tweet.

      Third paragraph with more detail.
    TEXT
    main, quote = TweetEmbedRenderer.send(:extract_quote_tweet, text)

    # Parent must ONLY contain garry's actual tweet
    assert_equal "Short parent tweet https://t.co/abc", main.strip
    refute_includes main, "First paragraph"
    refute_includes main, "Second paragraph"
    refute_includes main, "Third paragraph"

    # ALL paragraphs of the quoted tweet must be inside the quote card
    assert_includes quote, "First paragraph of quoted tweet."
    assert_includes quote, "Second paragraph of quoted tweet."
    assert_includes quote, "Third paragraph with more detail."
    assert_includes quote, "@sebkrier"
  end

  test "multi-paragraph quote: parent card body has no misattributed text" do
    text = <<~TEXT.strip
      My one-liner https://t.co/7EoDO9PwpX

      [Quoting @sebkrier]:
      The Moltbook stuff is still mostly a nothingburger.

      I'll concede that at least it's making multi-agent dynamics easier.

      So it's a good time to remind people of the Distributional AGI Safety paper.

      And risks aside - I think there's so much to be researched.
    TEXT
    tweet_data = { author_username: "garrytan", author_name: "Garry Tan", likes: 21 }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # The parent card body (outside the quote card) must only have garry's text
    # Split on the quote card boundary to check parent vs quote separately
    parts = result.split("tweet-quote-card")
    parent_html = parts[0]

    assert_includes parent_html, "My one-liner"
    refute_includes parent_html, "Moltbook"
    refute_includes parent_html, "multi-agent dynamics"
    refute_includes parent_html, "Distributional AGI Safety"
    refute_includes parent_html, "risks aside"
  end

  # ─────────────────────────────────────────────────────────
  # X-faithful styling
  # ─────────────────────────────────────────────────────────

  test "card uses X system font stack" do
    tweet_data = { author_username: "user", likes: nil }
    result = TweetEmbedRenderer.render_tweet_aside("Text", tweet_data, "https://x.com/user/status/1")

    assert_includes result, "-apple-system"
    assert_includes result, "BlinkMacSystemFont"
  end

  test "card uses X color palette" do
    tweet_data = { author_username: "user", author_name: "User", tweeted_at: Time.zone.now, likes: 100 }
    result = TweetEmbedRenderer.render_tweet_aside("Text", tweet_data, "https://x.com/user/status/1")

    # X primary text color
    assert_includes result, "#0f1419"
    # X secondary text color
    assert_includes result, "#536471"
    # X border color
    assert_includes result, "#cfd9de"
  end

  test "format_likes formats thousands" do
    assert_equal "1.2K", TweetEmbedRenderer.send(:format_likes, 1234)
    assert_equal "12.5K", TweetEmbedRenderer.send(:format_likes, 12500)
    assert_equal "1.2M", TweetEmbedRenderer.send(:format_likes, 1_234_567)
    assert_equal "500", TweetEmbedRenderer.send(:format_likes, 500)
  end
end
