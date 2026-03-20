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
    assert_includes result, "tweet-card-header"
    assert_includes result, "tweet-card-footer"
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
    assert_includes result, "tweet-card-header"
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
    assert_includes result, 'data-controller="text-clamp tweet-lightbox"'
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

    # white-space: pre-wrap is now in CSS via .tweet-card-body class
    assert_includes result, "tweet-card-body"
  end

  test "nil cached data falls to Twitter widget" do
    # No ContentSource, no XPost — should render bare widget
    result = TweetEmbedRenderer.render("https://x.com/nobody/status/999999999999")

    assert_includes result, "twitter-tweet"
    assert_includes result, "twitter.com/nobody/status/999999999999"
  end

  # ─────────────────────────────────────────────────────────
  # Engagement bar (full 4-icon)
  # ─────────────────────────────────────────────────────────

  test "engagement bar shows reply/retweet/like/views when all non-zero" do
    text = "A" * 300
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/666",
      raw_content: text,
      metadata: {
        "tweet_id" => "666",
        "author_username" => "testuser",
        "public_metrics" => {
          "reply_count" => 12,
          "retweet_count" => 45,
          "like_count" => 12500,
          "impression_count" => 50000
        }
      }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/666")

    assert_includes result, "12.5K"  # likes
    assert_includes result, "50K"    # views
    assert_includes result, "45"     # retweets
    assert_includes result, "12"     # replies
    # Should have SVG icons
    assert_includes result, "<svg"
  end

  test "engagement bar hidden when all counts are 0" do
    text = "A" * 300
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/777",
      raw_content: text,
      metadata: {
        "tweet_id" => "777",
        "author_username" => "testuser",
        "public_metrics" => { "like_count" => 0, "reply_count" => 0, "retweet_count" => 0, "impression_count" => 0 }
      }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/777")

    # No engagement bar icons when all zero
    refute_includes result, "viewBox=\"0 0 24 24\" width=\"16\""
  end

  test "engagement bar hidden when public_metrics is nil" do
    text = "A" * 300
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/888",
      raw_content: text,
      metadata: { "tweet_id" => "888", "author_username" => "testuser" }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/888")

    refute_includes result, "viewBox=\"0 0 24 24\" width=\"16\""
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

  test "find_cached_tweet returns new fields (verified, public_metrics, entities)" do
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/9990",
      raw_content: "A tweet",
      metadata: {
        "tweet_id" => "9990",
        "author_username" => "testuser",
        "author_verified" => true,
        "public_metrics" => { "like_count" => 100 },
        "entities_urls" => [{ "url" => "https://t.co/abc", "expanded_url" => "https://example.com" }],
        "entities_mentions" => [{ "username" => "bob" }]
      }
    )

    result = TweetEmbedRenderer.find_cached_tweet("9990")

    assert_equal true, result[:author_verified]
    assert_equal({ "like_count" => 100 }, result[:public_metrics])
    assert_equal 1, result[:entities_urls].length
    assert_equal 1, result[:entities_mentions].length
    assert_equal cs.id, result[:content_source_id]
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
    # Date should be inside a <time> element with ISO datetime, wrapped in a link
    assert_match(/href="https:\/\/x\.com\/garrytan\/status\/123"[^>]*><time datetime="2024-06-15T00:00:00Z"/, result)
    assert_match(/>Jun 15, 2024<\/time><\/a>/, result)
  end

  test "render_tweet_aside with truncated flag adds text-clamp controller" do
    tweet_data = { author_username: "user", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside("Long text", tweet_data, "https://x.com/user/status/1", truncated: true)

    assert_includes result, 'data-controller="text-clamp tweet-lightbox"'
    assert_includes result, "data-text-clamp-target=\"text\""
    assert_includes result, "data-text-clamp-target=\"toggle\""
  end

  test "render_tweet_aside without truncation has no text-clamp" do
    tweet_data = { author_username: "user", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside("Short text", tweet_data, "https://x.com/user/status/1")

    refute_includes result, "text-clamp"
  end

  # ─────────────────────────────────────────────────────────
  # Avatar rendering (render_avatar)
  # ─────────────────────────────────────────────────────────

  test "render_avatar renders 40px img with CDN URL and onerror fallback" do
    result = TweetEmbedRenderer.send(:render_avatar,
      size: 40, cdn_url: "https://cdn.example.com/author_avatars/garrytan.jpg",
      username: "garrytan", name: "Garry Tan")

    assert_includes result, 'src="https://cdn.example.com/author_avatars/garrytan.jpg"'
    assert_includes result, "onerror"
    assert_includes result, "width: 40px"
    assert_includes result, "border-radius: 50%"
    # Fallback div should be hidden when CDN URL present
    assert_includes result, "display:none"
    assert_includes result, ">G</div>"
  end

  test "render_avatar renders 20px quote avatar" do
    result = TweetEmbedRenderer.send(:render_avatar,
      size: 20, cdn_url: "https://cdn.example.com/author_avatars/bob.jpg",
      username: "bob", name: "Bob")

    assert_includes result, "width: 20px"
    assert_includes result, "font-size: 11px"
  end

  test "render_avatar renders initial-letter fallback when no CDN URL" do
    result = TweetEmbedRenderer.send(:render_avatar,
      size: 40, cdn_url: nil, username: "garrytan", name: "Garry Tan")

    refute_includes result, "<img"
    assert_includes result, "background-color: #000"
    assert_includes result, "display:flex"
    assert_includes result, ">G</div>"
  end

  test "render_avatar uses username initial when name is blank" do
    result = TweetEmbedRenderer.send(:render_avatar,
      size: 40, cdn_url: nil, username: "someone", name: "")

    assert_includes result, ">S</div>"
  end

  test "render_avatar defaults to X when both name and username blank" do
    result = TweetEmbedRenderer.send(:render_avatar,
      size: 40, cdn_url: nil, username: "", name: "")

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

  test "quote tweet card has 40px avatar matching parent card" do
    text = "Great thread\n\n[Quoting @someuser]:\nSome quoted content."
    tweet_data = { author_username: "garrytan", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # Quote card uses same 40px avatar as parent for visual consistency
    quote_card = result[result.index("tweet-quote-card")..]
    assert_includes quote_card, "width: 40px"
    assert_includes quote_card, ">S</div>"
    # Two-line header structure
    assert_includes quote_card, "tweet-quote-header"
  end

  test "media renders before quote card (matching X layout order)" do
    text = "Check this out\n\n[Quoting @sebkrier]:\nQuoted text here."
    tweet_data = {
      author_username: "garrytan",
      author_name: "Garry Tan",
      likes: nil,
      content_source_id: nil,
      preloaded_media: [
        stub(
          photo?: true, media_type: "photo", metadata: {},
          display_image_url: "https://cdn.example.com/photo.jpg",
          public_url: "https://cdn.example.com/photo_full.jpg"
        )
      ]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # Media should appear BEFORE the quote card in the HTML
    media_pos = result.index("photo.jpg")
    quote_pos = result.index("tweet-quote-card")
    assert media_pos, "Expected media to be present"
    assert quote_pos, "Expected quote card to be present"
    assert media_pos < quote_pos, "Media should render before quote card (X layout order)"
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

  # ─────────────────────────────────────────────────────────
  # Quote card: display name + handle + linking
  # ─────────────────────────────────────────────────────────

  test "quote card shows display name and handle when author_name differs from username" do
    quoted_cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/sf_safetynews/status/99999",
      raw_content: "Breaking news about safety.",
      published_at: Time.zone.parse("2026-01-20"),
      metadata: { "tweet_id" => "99999", "author_username" => "sf_safetynews", "author_name" => "SF Safety News" }
    )

    text = "Look at this\n\n[Quoting @sf_safetynews]:\nBreaking news about safety."
    tweet_data = {
      author_username: "garrytan", likes: nil,
      referenced_tweets: [{ "id" => "99999", "type" => "quoted" }]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # Display name should appear in a <span>
    assert_includes result, "SF Safety News"
    # Handle should also appear
    assert_includes result, "@sf_safetynews"
  ensure
    quoted_cs&.destroy
  end

  test "quote card shows username as display name when author_name is nil" do
    text = "Parent tweet\n\n[Quoting @someone]:\nQuoted text."
    tweet_data = { author_username: "garrytan", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    assert_includes result, "@someone"
    # Username appears as display name in two-line header
    quote_card = result[result.index("tweet-quote-card")..]
    assert_match(/<span>someone<\/span>/, quote_card)
    assert_includes quote_card, "tweet-quote-header"
  end

  test "quote card shows username as display name when author_name matches username" do
    quoted_cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/someone/status/11111",
      raw_content: "Some text.",
      published_at: Time.zone.parse("2026-01-20"),
      metadata: { "tweet_id" => "11111", "author_username" => "someone", "author_name" => "someone" }
    )

    text = "Parent tweet\n\n[Quoting @someone]:\nSome text."
    tweet_data = {
      author_username: "garrytan", likes: nil,
      referenced_tweets: [{ "id" => "11111", "type" => "quoted" }]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    assert_includes result, "@someone"
    # Username used as display name (matching parent card behavior)
    quote_card = result[result.index("tweet-quote-card")..]
    assert_match(/<span>someone<\/span>/, quote_card)
    assert_includes quote_card, "tweet-quote-header"
  ensure
    quoted_cs&.destroy
  end

  test "quote card handle links to X profile" do
    text = "Parent tweet\n\n[Quoting @testuser]:\nSome quoted text."
    tweet_data = { author_username: "garrytan", likes: nil }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    assert_includes result, 'href="https://x.com/testuser"'
    assert_includes result, "tweet-quote-handle"
  end

  test "quote card date links to X post URL when url is available" do
    quoted_cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/quoteduser/status/55555",
      raw_content: "Dated text.",
      published_at: Time.zone.parse("2026-03-01"),
      metadata: { "tweet_id" => "55555", "author_username" => "quoteduser" }
    )

    text = "Parent tweet\n\n[Quoting @quoteduser]:\nDated text."
    tweet_data = {
      author_username: "garrytan", likes: nil,
      referenced_tweets: [{ "id" => "55555", "type" => "quoted" }]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # The date in the quote footer should be wrapped in a link to the quoted tweet
    quote_footer = result[result.index("tweet-quote-footer")..]
    assert_match(/href="https:\/\/x\.com\/quoteduser\/status\/55555"/, quote_footer)
    assert_includes quote_footer, "Mar 1, 2026"
  ensure
    quoted_cs&.destroy
  end

  test "quote card date is not linked when url is nil" do
    text = "Parent tweet\n\n[Quoting @someone]:\nQuoted text."
    tweet_data = {
      author_username: "garrytan", likes: nil,
      quoted_tweet_dates: { "no_match" => Time.zone.parse("2026-01-01") }
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # No date footer at all when no referenced_tweets and no matching date
    refute_includes result, "tweet-quote-footer"
  end

  test "parent card handle links to X profile" do
    tweet_data = {
      text: "Just a normal tweet.",
      author_username: "garrytan",
      author_name: "Garry Tan",
      tweeted_at: Time.zone.parse("2026-02-15"),
      likes: 42
    }

    result = TweetEmbedRenderer.render_tweet_aside("Just a normal tweet.", tweet_data, "https://x.com/garrytan/status/1")

    assert_includes result, 'href="https://x.com/garrytan"'
    assert_includes result, "@garrytan</a>"
  end

  test "quote card has no outer link wrapper (avoids nested <a> bug)" do
    quoted_cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/someone/status/44444",
      raw_content: "Some text.",
      published_at: Time.zone.parse("2026-01-20"),
      metadata: { "tweet_id" => "44444", "author_username" => "someone", "author_name" => "Someone" }
    )

    text = "Parent tweet\n\n[Quoting @someone]:\nSome text."
    tweet_data = {
      author_username: "garrytan", likes: nil,
      referenced_tweets: [{ "id" => "44444", "type" => "quoted" }]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")

    # The quote card should NOT have a wrapping <a> immediately around tweet-quote-content
    # (that causes nested <a> tags which break browser DOM/flex layout)
    quote_section = result[result.index("tweet-quote-card")..]
    refute_match(/<a[^>]*>\s*<div class="tweet-quote-content">/m, quote_section)
    # But the text body SHOULD be linked
    assert_includes quote_section, "tweet-quote-text-link"
  ensure
    quoted_cs&.destroy
  end

  test "quote card skips text-link wrapper when entities have links (avoids nested <a>)" do
    quoted_cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/someone/status/55555",
      raw_content: "Check out @friend and https://example.com",
      published_at: Time.zone.parse("2026-01-20"),
      metadata: {
        "tweet_id" => "55555", "author_username" => "someone", "author_name" => "Someone",
        "entities_mentions" => [{ "username" => "friend", "start" => 10, "end" => 17 }],
        "entities_urls" => [{ "url" => "https://t.co/abc", "expanded_url" => "https://example.com", "display_url" => "example.com", "start" => 22, "end" => 42 }]
      }
    )

    text = "Parent tweet\n\n[Quoting @someone]:\nCheck out @friend and https://example.com"
    tweet_data = {
      author_username: "garrytan", likes: nil,
      referenced_tweets: [{ "id" => "55555", "type" => "quoted" }]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/1")
    quote_section = result[result.index("tweet-quote-card")..]

    # Text must NOT be wrapped in tweet-quote-text-link (would nest <a> inside <a>)
    refute_includes quote_section, "tweet-quote-text-link"
  ensure
    quoted_cs&.destroy
  end

  test "engagement bar items link to tweet url when url provided" do
    result = TweetEmbedRenderer.send(:render_engagement_bar,
      { "reply_count" => 5, "like_count" => 100 },
      url: "https://x.com/user/status/123")

    assert_includes result, 'href="https://x.com/user/status/123"'
    assert_includes result, "<a "
    assert_includes result, "5"
    assert_includes result, "100"
  end

  test "engagement bar items are plain spans when url is nil" do
    result = TweetEmbedRenderer.send(:render_engagement_bar,
      { "reply_count" => 5, "like_count" => 100 },
      url: nil)

    refute_includes result, "<a "
    refute_includes result, "href="
    assert_includes result, "<span>"
    assert_includes result, "5"
    assert_includes result, "100"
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

  test "card uses CSS classes for X-faithful styling" do
    tweet_data = { author_username: "user", author_name: "User", tweeted_at: Time.zone.now, likes: 100 }
    result = TweetEmbedRenderer.render_tweet_aside("Text", tweet_data, "https://x.com/user/status/1")

    # Font stack, colors, borders are in CSS (application.css .tweet-card rules)
    # Verify the anchor classes are applied so CSS takes effect
    assert_includes result, "tweet-card"
    assert_includes result, "tweet-card-header"
    assert_includes result, "tweet-card-footer"
  end

  test "format_count formats thousands" do
    assert_equal "1.2K", TweetEmbedRenderer.send(:format_count, 1234)
    assert_equal "12.5K", TweetEmbedRenderer.send(:format_count, 12500)
    assert_equal "1.2M", TweetEmbedRenderer.send(:format_count, 1_234_567)
    assert_equal "500", TweetEmbedRenderer.send(:format_count, 500)
  end

  test "format_likes still works (backward compat alias)" do
    assert_equal "1.2K", TweetEmbedRenderer.send(:format_likes, 1234)
  end

  # ─────────────────────────────────────────────────────────
  # t.co URL expansion / linkification
  # ─────────────────────────────────────────────────────────

  test "linkify_tweet_text expands t.co URLs to clickable links" do
    text = "Check this out https://t.co/abc123"
    entities_urls = [{ "url" => "https://t.co/abc123", "expanded_url" => "https://example.com/article", "display_url" => "example.com/article" }]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text, entities_urls: entities_urls)

    assert_includes result, 'href="https://example.com/article"'
    assert_includes result, "example.com/article"
    refute_includes result, "t.co/abc123"
  end

  test "linkify_tweet_text hides quote tweet t.co URL" do
    text = "My thoughts https://t.co/quotetco"
    entities_urls = [{ "url" => "https://t.co/quotetco", "expanded_url" => "https://x.com/other/status/777" }]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text,
      entities_urls: entities_urls, hide_quote_url: "https://t.co/quotetco")

    refute_includes result, "t.co"
    refute_includes result, "other/status/777"
    assert_includes result, "My thoughts"
  end

  test "linkify_tweet_text expands non-quote t.co but hides quote t.co" do
    text = "Read this https://t.co/article and https://t.co/quotetco"
    entities_urls = [
      { "url" => "https://t.co/article", "expanded_url" => "https://example.com/news", "display_url" => "example.com/news" },
      { "url" => "https://t.co/quotetco", "expanded_url" => "https://x.com/other/status/777" }
    ]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text,
      entities_urls: entities_urls, hide_quote_url: "https://t.co/quotetco")

    # Article link should be expanded and clickable
    assert_includes result, 'href="https://example.com/news"'
    assert_includes result, "example.com/news"
    # Quote URL should be stripped entirely
    refute_includes result, "quotetco"
  end

  test "linkify_tweet_text strips photo media URLs from text" do
    text = "Wait til you hear about the $921M machine https://t.co/photolink"
    entities_urls = [{ "url" => "https://t.co/photolink", "expanded_url" => "https://x.com/garrytan/status/2032170445404078514/photo/1", "display_url" => "pic.x.com/photolink" }]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text, entities_urls: entities_urls)

    assert_includes result, "Wait til you hear about the $921M machine"
    refute_includes result, "photo"
    refute_includes result, "t.co"
  end

  test "linkify_tweet_text strips video media URLs from text" do
    text = "Check this clip https://t.co/videolink"
    entities_urls = [{ "url" => "https://t.co/videolink", "expanded_url" => "https://x.com/garrytan/status/123456/video/1", "display_url" => "pic.x.com/videolink" }]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text, entities_urls: entities_urls)

    assert_includes result, "Check this clip"
    refute_includes result, "video"
    refute_includes result, "t.co"
  end

  test "linkify_tweet_text strips photo URL but preserves real x.com links" do
    text = "Read this https://t.co/reallink and https://t.co/photolink"
    entities_urls = [
      { "url" => "https://t.co/reallink", "expanded_url" => "https://x.com/elonmusk/status/999", "display_url" => "x.com/elonmusk/statu…" },
      { "url" => "https://t.co/photolink", "expanded_url" => "https://x.com/garrytan/status/123/photo/1", "display_url" => "pic.x.com/photolink" }
    ]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text, entities_urls: entities_urls)

    # Real x.com link should be expanded and clickable
    assert_includes result, 'href="https://x.com/elonmusk/status/999"'
    # Photo URL should be stripped entirely
    refute_includes result, "photolink"
    refute_includes result, "photo/1"
  end

  test "linkify_tweet_text linkifies @mentions" do
    text = "Great thread by @RoKhanna on California taxes"
    entities_mentions = [{ "username" => "RoKhanna" }]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text, entities_mentions: entities_mentions)

    assert_includes result, 'href="https://x.com/RoKhanna"'
    assert_includes result, "@RoKhanna</a>"
    # Should be inside a link, not standalone plain text
    assert_match(%r{<a href="https://x\.com/RoKhanna"[^>]*>@RoKhanna</a>}, result)
  end

  test "linkify_tweet_text falls back to plain escaped text when no entities" do
    text = "Just a tweet with <script>alert('xss')</script>"

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text)

    assert_includes result, "&lt;script&gt;"
    refute_includes result, "<script>"
  end

  test "linkify_tweet_text decodes HTML entities from X API before escaping" do
    # X API returns text with pre-encoded entities (&gt;, &amp;, etc.)
    text = "&gt; @RoKhanna\n&gt; &quot;anti-elite&quot;\n&gt; $609M of trades &amp; more"

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text)

    # Entities should be decoded then re-escaped (not double-escaped)
    assert_includes result, "&gt;"
    refute_includes result, "&amp;gt;"
    assert_includes result, "&amp;"
    refute_includes result, "&amp;amp;"
    assert_includes result, "&quot;"
    refute_includes result, "&amp;quot;"
  end

  test "linkify_tweet_text HTML-escapes text segments between entities" do
    text = "Hello <b>world</b> https://t.co/abc"
    entities_urls = [{ "url" => "https://t.co/abc", "expanded_url" => "https://example.com", "display_url" => "example.com" }]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text, entities_urls: entities_urls)

    assert_includes result, "&lt;b&gt;"
    assert_includes result, "example.com"
  end

  # ─────────────────────────────────────────────────────────
  # Verified badge
  # ─────────────────────────────────────────────────────────

  test "verified badge shown when author_verified is true" do
    text = "A" * 300
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/5550",
      raw_content: text,
      metadata: {
        "tweet_id" => "5550",
        "author_username" => "testuser",
        "author_name" => "Test User",
        "author_verified" => true
      }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/5550")

    # Should contain the verified badge SVG with unique gradient IDs
    assert_match(/id="vb_[0-9a-f]{8}"/, result)
    assert_match(/id="vc_[0-9a-f]{8}"/, result)
  end

  test "verified badge not shown when author_verified is nil" do
    text = "A" * 300
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/5551",
      raw_content: text,
      metadata: {
        "tweet_id" => "5551",
        "author_username" => "testuser"
      }
    )

    result = TweetEmbedRenderer.render("https://x.com/testuser/status/5551")

    refute_match(/id="vb_[0-9a-f]{8}"/, result)
  end

  test "verified badge SVG has self-consistent gradient IDs" do
    svg = TweetEmbedRenderer.verified_badge_svg

    # Extract the linearGradient IDs and the fill url(#...) references
    gradient_ids = svg.scan(/id="(v[bc]_[0-9a-f]+)"/).flatten
    fill_refs = svg.scan(/url\(#(v[bc]_[0-9a-f]+)\)/).flatten

    assert_equal 2, gradient_ids.length, "Expected 2 gradient definitions (vb_ and vc_)"
    assert_equal 2, fill_refs.length, "Expected 2 fill references"
    # Every fill reference must match a defined gradient ID
    fill_refs.each do |ref|
      assert_includes gradient_ids, ref, "fill url(##{ref}) has no matching linearGradient id"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Recursive quote tweets
  # ─────────────────────────────────────────────────────────

  test "recursive 2-level quote tweet renders 2 nested cards" do
    text = "Parent tweet\n\n[Quoting @level1]:\nFirst level quote\n\n[Quoting @level2]:\nSecond level quote"

    main, quote = TweetEmbedRenderer.send(:extract_quote_tweet, text, tweet_data: {}, depth: 0)

    assert_equal "Parent tweet", main.strip
    assert_includes quote, "@level1"
    assert_includes quote, "First level quote"
    assert_includes quote, "@level2"
    assert_includes quote, "Second level quote"
  end

  test "recursive quotes capped at depth 3 (MAX_QUOTE_DEPTH=2)" do
    text = "Level 0\n\n[Quoting @l1]:\nLevel 1\n\n[Quoting @l2]:\nLevel 2\n\n[Quoting @l3]:\nLevel 3 should be dropped"

    main, quote = TweetEmbedRenderer.send(:extract_quote_tweet, text, tweet_data: {}, depth: 0)

    assert_includes quote, "@l1"
    assert_includes quote, "@l2"
    # Level 3 (depth 2's inner quote at depth 3) should not have its own card
    refute_includes quote, "@l3"
  end

  # ─────────────────────────────────────────────────────────
  # Lightbox data attribute
  # ─────────────────────────────────────────────────────────

  test "card includes tweet-lightbox controller data attribute" do
    tweet_data = { author_username: "user", likes: nil }
    result = TweetEmbedRenderer.render_tweet_aside("Text", tweet_data, "https://x.com/user/status/1")

    assert_includes result, 'data-controller="tweet-lightbox"'
  end

  # ─────────────────────────────────────────────────────────
  # Card spacing (not-prose class)
  # ─────────────────────────────────────────────────────────

  test "card has not-prose class for CSS spacing" do
    tweet_data = { author_username: "user", likes: nil }
    result = TweetEmbedRenderer.render_tweet_aside("Text", tweet_data, "https://x.com/user/status/1")

    assert_includes result, "not-prose"
  end

  # ─────────────────────────────────────────────────────────
  # Media rendering
  # ─────────────────────────────────────────────────────────

  test "render_tweet_media returns empty string for nil media" do
    result = TweetEmbedRenderer.send(:render_tweet_media, nil)
    assert_equal "", result
  end

  test "render_tweet_media returns empty string for empty array" do
    result = TweetEmbedRenderer.send(:render_tweet_media, [])
    assert_equal "", result
  end

  test "render_photo_grid renders single image" do
    photo = stub(
      photo?: true,
      media_type: "photo",
      metadata: {},
      display_image_url: "https://cdn.example.com/photo1.jpg",
      public_url: "https://cdn.example.com/photo1_full.jpg"
    )

    result = TweetEmbedRenderer.send(:render_photo_grid, [photo])

    assert_includes result, 'src="https://cdn.example.com/photo1.jpg"'
    assert_includes result, "tweet-lightbox-src-param"
    assert_includes result, "photo1_full.jpg"
    assert_includes result, "onerror"
  end

  test "render_photo_grid renders 2 images side by side" do
    photos = 2.times.map { |i|
      stub(
        photo?: true,
        media_type: "photo",
        metadata: {},
        display_image_url: "https://cdn.example.com/photo#{i}.jpg",
        public_url: "https://cdn.example.com/photo#{i}_full.jpg"
      )
    }

    result = TweetEmbedRenderer.send(:render_photo_grid, photos)

    assert_includes result, "display: flex"
    assert_includes result, "photo0.jpg"
    assert_includes result, "photo1.jpg"
  end

  test "render_tweet_video renders video element with poster" do
    video = stub(
      media_type: "video",
      public_url: "https://cdn.example.com/video.mp4",
      thumbnail: stub(display_image_url: "https://cdn.example.com/thumb.jpg"),
      metadata: { "width" => 1920, "height" => 1080 }
    )

    result = TweetEmbedRenderer.send(:render_tweet_video, video)

    assert_includes result, "<video"
    assert_includes result, "controls"
    assert_includes result, "playsinline"
    assert_includes result, 'poster="https://cdn.example.com/thumb.jpg"'
    assert_includes result, "video.mp4"
    assert_includes result, "aspect-ratio: 1920/1080"
  end

  test "render_tweet_media rescues errors and returns empty string" do
    # Pass something that will cause an error
    bad_media = [stub(photo?: true, media_type: "photo", metadata: nil)]
    bad_media[0].stubs(:display_image_url).raises(StandardError.new("boom"))

    result = TweetEmbedRenderer.send(:render_tweet_media, bad_media)

    assert_equal "", result
  end

  # ─────────────────────────────────────────────────────────
  # Empty wrapper quote tweet unwrapping
  # ─────────────────────────────────────────────────────────

  test "render_tweet_aside unwraps empty quote tweet wrapper as full card (t.co URL only)" do
    # Create inner tweet in DB so find_cached_tweet can re-render as full card
    ContentSource.create!(
      source_url: "https://x.com/originalposter/status/999",
      source_type: :tweet,
      raw_content: "This is the real content of the tweet.",
      metadata: { "author_username" => "originalposter", "author_name" => "Original Poster", "tweet_id" => "999" }
    )

    text = "https://t.co/abc123\n\n[Quoting @originalposter]:\nThis is the real content of the tweet."
    tweet_data = {
      author_username: "wrapper_user", author_name: "Wrapper", likes: nil,
      content_source_id: nil, entities_urls: nil, entities_mentions: nil,
      referenced_tweets: [{ "type" => "quoted", "id" => "999" }]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/wrapper_user/status/1")

    # Should render the inner tweet as a full card (not a quote card)
    assert_includes result, "tweet-card not-prose"
    assert_includes result, "originalposter"
    assert_includes result, "real content"
    # Should NOT have the wrapper user's name
    refute_includes result, "wrapper_user"
  end

  test "render_tweet_aside unwraps blank wrapper with fallback to quote card (inner tweet not in DB)" do
    # No ContentSource for tweet "888" — falls back to returning quote_html as-is
    text = "\n\n[Quoting @someone]:\nQuoted text here."
    tweet_data = {
      author_username: "quoter", author_name: "Quoter", likes: nil,
      content_source_id: nil, entities_urls: nil, entities_mentions: nil,
      referenced_tweets: [{ "type" => "quoted", "id" => "888" }]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/quoter/status/2")

    # Falls back to quote card when inner tweet can't be looked up
    assert_includes result, "tweet-quote-card"
    assert_includes result, "someone"
    refute_includes result, "quoter"
  end

  test "render_tweet_aside does NOT unwrap quote tweet with real commentary" do
    text = "This is my actual take on things\n\n[Quoting @other]:\nTheir original tweet."
    tweet_data = {
      author_username: "garrytan", author_name: "Garry Tan", likes: nil,
      content_source_id: nil, entities_urls: nil, entities_mentions: nil,
      referenced_tweets: [{ "type" => "quoted", "id" => "777" }]
    }

    result = TweetEmbedRenderer.render_tweet_aside(text, tweet_data, "https://x.com/garrytan/status/3")

    # Should render the full card with wrapper text + nested quote
    assert_includes result, "tweet-card"
    assert_includes result, "actual take"
    assert_includes result, "tweet-quote-card"
  end

  # ─────────────────────────────────────────────────────────
  # Link display length (100 chars)
  # ─────────────────────────────────────────────────────────

  test "linkify_tweet_text uses expanded URL for display instead of truncated display_url" do
    text = "Read this https://t.co/xyz"
    entities_urls = [{
      "url" => "https://t.co/xyz",
      "expanded_url" => "https://example.com/very/long/path/to/article",
      "display_url" => "example.com/very/lo…"  # X API truncates this
    }]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text, entities_urls: entities_urls)

    # Should show the full expanded URL (sans protocol), not the truncated display_url
    assert_includes result, "example.com/very/long/path/to/article"
    refute_includes result, "example.com/very/lo…"
  end

  test "linkify_tweet_text falls back to display_url when expanded_url is nil" do
    text = "Check https://t.co/nil"
    entities_urls = [{
      "url" => "https://t.co/nil",
      "expanded_url" => nil,
      "display_url" => "example.com/some/pa…"
    }]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text, entities_urls: entities_urls)

    # Should use display_url as fallback (protocol already stripped by X API)
    assert_includes result, "example.com/some/pa…"
  end

  # ─────────────────────────────────────────────────────────
  # Multi-media → native widget
  # ─────────────────────────────────────────────────────────

  test "expanded tweet with multiple media uses native Twitter widget" do
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/5001",
      raw_content: "A long tweet with multiple photos that exceeds the 280 char threshold for tier 1. " * 5,
      metadata: {
        "tweet_id" => "5001",
        "author_username" => "testuser",
        "author_name" => "Test User"
      }
    )
    photo1 = ContentMedia.create!(content_source: cs, media_type: "photo", original_url: "https://example.com/1.jpg", s3_key: "media/test1.jpg", metadata: {})
    photo2 = ContentMedia.create!(content_source: cs, media_type: "photo", original_url: "https://example.com/2.jpg", s3_key: "media/test2.jpg", metadata: {})

    result = TweetEmbedRenderer.render(
      "https://x.com/testuser/status/5001",
      preloaded_source: cs,
      preloaded_media: [photo1, photo2]
    )

    # Should use native Twitter widget (blockquote), not custom card
    assert_includes result, "twitter-tweet"
    refute_includes result, "tweet-card"
  ensure
    ContentMedia.unscoped.where(content_source_id: cs&.id).delete_all
    cs&.destroy
  end

  test "expanded tweet with single media uses custom card for long text" do
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/5002",
      raw_content: "A long tweet with a single photo that exceeds the 280 char threshold. " * 5,
      metadata: {
        "tweet_id" => "5002",
        "author_username" => "testuser",
        "author_name" => "Test User"
      }
    )
    photo1 = ContentMedia.create!(content_source: cs, media_type: "photo", original_url: "https://example.com/1.jpg", s3_key: "media/test1.jpg", metadata: {})

    result = TweetEmbedRenderer.render(
      "https://x.com/testuser/status/5002",
      preloaded_source: cs,
      preloaded_media: [photo1]
    )

    # Should use custom card (long text, single media)
    assert_includes result, "tweet-card"
  ensure
    ContentMedia.unscoped.where(content_source_id: cs&.id).delete_all
    cs&.destroy
  end

  test "compact tweet with multiple media still uses custom card" do
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/5003",
      raw_content: "A long tweet in compact mode with multiple photos that needs to exceed the 280 character threshold. " * 4,
      metadata: {
        "tweet_id" => "5003",
        "author_username" => "testuser",
        "author_name" => "Test User"
      }
    )
    photo1 = ContentMedia.create!(content_source: cs, media_type: "photo", original_url: "https://example.com/1.jpg", s3_key: "media/test1.jpg", metadata: {})
    photo2 = ContentMedia.create!(content_source: cs, media_type: "photo", original_url: "https://example.com/2.jpg", s3_key: "media/test2.jpg", metadata: {})

    result = TweetEmbedRenderer.render(
      "https://x.com/testuser/status/5003",
      compact: true,
      preloaded_source: cs,
      preloaded_media: [photo1, photo2]
    )

    # Compact mode should NOT switch to native widget — uses custom card for long text
    assert_includes result, "tweet-card"
    refute_includes result, "twitter-tweet"
  ensure
    ContentMedia.unscoped.where(content_source_id: cs&.id).delete_all
    cs&.destroy
  end

  test "tweet with quoted tweet having multiple media uses native widget" do
    # Parent tweet with no own media but a quoted tweet with multiple photos
    parent_cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/parent/status/5004",
      raw_content: "Check this out! https://t.co/abc\n\n[Quoting @quoted_user]:\nGreat event with photos! " * 4,
      metadata: {
        "tweet_id" => "5004",
        "author_username" => "parent",
        "author_name" => "Parent User",
        "referenced_tweets" => [{ "type" => "quoted", "id" => "5005" }]
      }
    )
    quoted_cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/quoted_user/status/5005",
      raw_content: "Great event with photos!",
      metadata: {
        "tweet_id" => "5005",
        "author_username" => "quoted_user",
        "author_name" => "Quoted User"
      }
    )
    qp1 = ContentMedia.create!(content_source: quoted_cs, media_type: "photo", original_url: "https://example.com/q1.jpg", s3_key: "media/q1.jpg", metadata: {})
    qp2 = ContentMedia.create!(content_source: quoted_cs, media_type: "photo", original_url: "https://example.com/q2.jpg", s3_key: "media/q2.jpg", metadata: {})

    result = TweetEmbedRenderer.render(
      "https://x.com/parent/status/5004",
      preloaded_source: parent_cs,
      preloaded_media: [],
      preloaded_quoted_sources: { "5005" => quoted_cs },
      preloaded_media_by_source: { quoted_cs.id => [qp1, qp2] }
    )

    # Should use native widget because quoted tweet has multiple media
    assert_includes result, "twitter-tweet"
    refute_includes result, "tweet-card"
  ensure
    ContentMedia.unscoped.where(content_source_id: quoted_cs&.id).delete_all
    quoted_cs&.destroy
    parent_cs&.destroy
  end

  test "video thumbnail media is excluded from multi-media count" do
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/testuser/status/5006",
      raw_content: "A tweet with a video. " * 20,
      metadata: {
        "tweet_id" => "5006",
        "author_username" => "testuser",
        "author_name" => "Test User"
      }
    )
    video = ContentMedia.create!(content_source: cs, media_type: "video", original_url: "https://example.com/v.mp4", s3_key: "media/v.mp4", metadata: {})
    thumb = ContentMedia.create!(content_source: cs, media_type: "photo", original_url: "https://example.com/thumb.jpg", s3_key: "media/thumb.jpg", metadata: { "source" => "video_thumbnail" })

    result = TweetEmbedRenderer.render(
      "https://x.com/testuser/status/5006",
      preloaded_source: cs,
      preloaded_media: [video, thumb]
    )

    # Video + its thumbnail = 1 effective media item, should use custom card
    assert_includes result, "tweet-card"
  ensure
    ContentMedia.unscoped.where(content_source_id: cs&.id).delete_all
    cs&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Compact mode + quote tweet truncation
  # ─────────────────────────────────────────────────────────

  test "compact quote tweet truncates long quoted text in custom card" do
    long_quoted = "This is a very long quoted tweet. " * 20  # ~680 chars
    raw_content = "My short take on this\n\n[Quoting @longtweeter]: #{long_quoted.strip}"

    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/garrytan/status/9001",
      raw_content: raw_content,
      metadata: {
        "tweet_id" => "9001",
        "author_username" => "garrytan",
        "author_name" => "Garry Tan",
        "referenced_tweets" => [{ "type" => "quoted", "id" => "9002" }]
      }
    )

    result = TweetEmbedRenderer.render(
      "https://x.com/garrytan/status/9001",
      compact: true,
      preloaded_source: cs
    )

    # Should render as custom card (not native widget)
    assert_includes result, "tweet-card"
    refute_includes result, "twitter-tweet"
    # Quoted text should be truncated (ellipsis present)
    assert_includes result, "\u2026"
    # Full quoted text should NOT appear
    refute_includes result, long_quoted.strip
  ensure
    cs&.destroy
  end

  test "compact short quote tweet routes to custom card instead of native widget" do
    # Short wrapper text (<280 chars) would normally go to Tier 1 (native widget).
    # With compact + quote tweet, it should route to custom card for truncation.
    long_quoted = "Announcing our massive product launch with tons of details. " * 12  # ~720 chars
    raw_content = "Wow cool\n\n[Quoting @launcher]: #{long_quoted.strip}"

    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/garrytan/status/9003",
      raw_content: raw_content,
      metadata: {
        "tweet_id" => "9003",
        "author_username" => "garrytan",
        "author_name" => "Garry Tan",
        "referenced_tweets" => [{ "type" => "quoted", "id" => "9004" }]
      }
    )

    result = TweetEmbedRenderer.render(
      "https://x.com/garrytan/status/9003",
      compact: true,
      preloaded_source: cs
    )

    # Should be custom card, not native widget
    assert_includes result, "tweet-card"
    refute_includes result, "twitter-tweet"
    # Quoted text should be truncated
    assert_includes result, "\u2026"
  ensure
    cs&.destroy
  end

  test "expanded quote tweet renders full quoted text (regression)" do
    long_quoted = "This is important evidence that supports the argument. " * 15
    raw_content = "Key point here\n\n[Quoting @expert]: #{long_quoted.strip}"

    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/garrytan/status/9005",
      raw_content: raw_content,
      metadata: {
        "tweet_id" => "9005",
        "author_username" => "garrytan",
        "author_name" => "Garry Tan",
        "referenced_tweets" => [{ "type" => "quoted", "id" => "9006" }]
      }
    )

    result = TweetEmbedRenderer.render(
      "https://x.com/garrytan/status/9005",
      compact: false,
      preloaded_source: cs
    )

    # Should NOT be truncated — full quoted text rendered
    refute_includes result, "\u2026"
    # Should contain the quoted text
    assert_includes result, "important evidence that supports the argument"
  ensure
    cs&.destroy
  end

  test "compact non-quote tweet behavior unchanged" do
    cs = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/someone/status/9007",
      raw_content: "Just a regular tweet with no quotes",
      metadata: {
        "tweet_id" => "9007",
        "author_username" => "someone",
        "author_name" => "Someone"
      }
    )

    result = TweetEmbedRenderer.render(
      "https://x.com/someone/status/9007",
      compact: true,
      preloaded_source: cs
    )

    # Short non-quote tweet with compact → native widget with data-cards="hidden"
    assert_includes result, "twitter-tweet"
    assert_includes result, 'data-cards="hidden"'
  ensure
    cs&.destroy
  end

  test "linkify_tweet_text truncates display URL at 100 chars" do
    long_path = "a" * 120
    text = "Link https://t.co/abc"
    entities_urls = [{
      "url" => "https://t.co/abc",
      "expanded_url" => "https://example.com/#{long_path}",
      "display_url" => "example.com/aaa…"
    }]

    result = TweetEmbedRenderer.send(:linkify_tweet_text, text, entities_urls: entities_urls)

    # href should have the full URL (for clicking)
    assert_includes result, "href=\"https://example.com/#{long_path}\""
    # Displayed text (between > and </a>) should be truncated with ellipsis
    assert_includes result, "\u2026</a>"
    # Displayed text should NOT contain the full 120-char path
    display_text = result.match(/>([^<]+)<\/a>/)[1]
    assert_operator display_text.length, :<=, 101  # 100 chars + ellipsis
  end
end
