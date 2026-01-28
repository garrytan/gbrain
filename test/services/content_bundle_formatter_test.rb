require "test_helper"

class ContentBundleFormatterTest < ActiveSupport::TestCase
  setup do
    @garry_tweet = content_sources(:garry_tweet)
  end

  test "formats root tweet with author and engagement" do
    bundle = ContentBundle.create!(
      root_content_source: @garry_tweet,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: @garry_tweet,
      position: 0,
      role: :root
    )

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    assert_equal 1, parsed["root_tweets"].length
    assert_equal "garrytan", parsed["root_tweets"][0]["username"]
    assert_equal @garry_tweet.raw_content, parsed["root_tweets"][0]["content"]
  end

  test "format includes author name and bio for root tweet" do
    source = ContentSource.create!(
      source_url: "https://x.com/minilek/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Important tweet about CS education",
      metadata: {
        tweet_id: SecureRandom.hex(8),
        author_username: "minilek",
        author_name: "Jelani Nelson",
        author_bio: "Professor and Department Chair @Berkeley_EECS. Amazon Scholar.",
        author_followers: 45200,
        author_verified: true,
        public_metrics: { "like_count" => 500, "retweet_count" => 50 }
      }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    root_tweet = parsed["root_tweets"][0]
    assert_equal "minilek", root_tweet["username"]
    assert_equal "Jelani Nelson", root_tweet["author"]["name"]
    assert_includes root_tweet["author"]["bio"], "Professor and Department Chair @Berkeley_EECS"
    assert_equal 45200, root_tweet["author"]["followers"]
    assert_equal true, root_tweet["author"]["verified"]
    assert_equal 500, root_tweet["engagement"]["likes"]
  end

  test "format includes author info for quoted tweets" do
    root = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Great thread",
      metadata: { tweet_id: SecureRandom.hex(8), author_username: "garrytan" }
    )

    quoted = ContentSource.create!(
      source_url: "https://x.com/elonmusk/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Something about innovation",
      metadata: {
        tweet_id: SecureRandom.hex(8),
        author_username: "elonmusk",
        author_name: "Elon Musk",
        author_bio: "Mars & Cars",
        author_followers: 180_000_000,
        author_verified: true,
        public_metrics: { "like_count" => 100000 }
      }
    )

    bundle = ContentBundle.create!(root_content_source: root, bundle_type: :quote_thread)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: quoted, position: 1, role: :quoted)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    quoted_content = parsed["quoted_content"][0]
    assert_equal "quoted_tweet", quoted_content["type"]
    assert_equal "elonmusk", quoted_content["username"]
    assert_equal "Elon Musk", quoted_content["author"]["name"]
    assert_equal 180_000_000, quoted_content["author"]["followers"]
  end

  test "format handles missing author info gracefully" do
    source = ContentSource.create!(
      source_url: "https://x.com/someuser/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "A tweet with minimal metadata",
      metadata: {
        tweet_id: SecureRandom.hex(8),
        author_username: "someuser"
      }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    root_tweet = parsed["root_tweets"][0]
    assert_equal "someuser", root_tweet["username"]
    assert_equal "A tweet with minimal metadata", root_tweet["content"]
    # Should not include author block when no author info
    assert_nil root_tweet["author"]
    # Should not crash or include "nil" in JSON
    refute_includes output, "\"nil\""
  end

  test "format falls back to XPost for author info" do
    tweet_id = "test_fallback_#{SecureRandom.hex(8)}"

    # Create XPost with full author info in raw_api_response
    x_post = XPost.create!(
      tweet_id: tweet_id,
      author_username: "professor_x",
      author_id: "123456",
      text: "Mutant rights matter",
      tweeted_at: 1.hour.ago,
      raw_api_response: {
        "id" => tweet_id,
        "author" => {
          "username" => "professor_x",
          "name" => "Charles Xavier",
          "description" => "Founder of Xavier's School for Gifted Youngsters",
          "verified" => true,
          "public_metrics" => { "followers_count" => 500000 }
        }
      }
    )

    # ContentSource without author_name in metadata (only username)
    source = ContentSource.create!(
      source_url: "https://x.com/professor_x/status/#{tweet_id}",
      source_type: :tweet,
      raw_content: "Mutant rights matter",
      metadata: {
        tweet_id: tweet_id,
        author_username: "professor_x"
      }
    )

    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    # Should pull from XPost fallback
    root_tweet = parsed["root_tweets"][0]
    assert_equal "Charles Xavier", root_tweet["author"]["name"]
    assert_includes root_tweet["author"]["bio"], "Xavier's School for Gifted Youngsters"
    assert_equal 500000, root_tweet["author"]["followers"]
  end

  test "formats thread with numbered positions" do
    conv_id = "conv456"

    tweet1 = ContentSource.create!(
      source_url: "https://x.com/author/status/3001",
      source_type: :tweet,
      title: "Thread tweet 1",
      raw_content: "First in the thread",
      conversation_id: conv_id,
      thread_position: 1,
      published_at: 2.hours.ago,
      metadata: {
        tweet_id: "3001",
        author_username: "author",
        public_metrics: { "like_count" => 100, "retweet_count" => 20 }
      }
    )

    tweet2 = ContentSource.create!(
      source_url: "https://x.com/author/status/3002",
      source_type: :tweet,
      title: "Thread tweet 2",
      raw_content: "Second in the thread",
      conversation_id: conv_id,
      thread_position: 2,
      published_at: 1.hour.ago,
      metadata: { tweet_id: "3002", author_username: "author" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet1,
      bundle_type: :thread
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet1, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet2, position: 1, role: :thread_item)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    assert_equal "author", parsed["root_tweets"][0]["username"]
    assert_equal "First in the thread", parsed["root_tweets"][0]["content"]
    assert_equal 1, parsed["thread_items"].length
    assert_equal "Second in the thread", parsed["thread_items"][0]["content"]
  end

  test "formats linked articles with full content" do
    full_article_content = "This is a comprehensive article about important policy matters. " \
      "It contains multiple paragraphs of detailed analysis that the AI needs to reference " \
      "when generating blog posts. The content should not be truncated because the AI " \
      "needs access to specific quotes and facts from the article."

    article = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(8)}",
      source_type: :blog_post,
      title: "Important Article",
      raw_content: full_article_content
    )

    bundle = ContentBundle.create!(
      root_content_source: @garry_tweet,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article, position: 1, role: :linked_article)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    assert_equal 1, parsed["linked_articles"].length
    article_json = parsed["linked_articles"][0]
    assert_equal "Important Article", article_json["title"]
    assert_includes article_json["url"], "example.com/article"
    # CRITICAL: Full content should be included, not truncated
    assert_equal full_article_content, article_json["content"]
  end
end
