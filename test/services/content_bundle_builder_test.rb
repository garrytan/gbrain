require "test_helper"

# Tests for ContentBundleBuilder - simplified for new architecture where
# complex bundle building happens in ThreadIngestionService during ingestion
class ContentBundleBuilderTest < ActiveSupport::TestCase
  setup do
    @garry_tweet = content_sources(:garry_tweet)
    @growsf_article = content_sources(:growsf_article)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # NON-TWEET CONTENT (simple bundles)
  # ═══════════════════════════════════════════════════════════════════════════

  test "creates bundle for article sources" do
    builder = ContentBundleBuilder.new(@growsf_article)
    bundle = builder.build

    assert_not_nil bundle
    assert_equal :single, bundle.bundle_type.to_sym
    assert bundle.feed_eligible
  end

  test "creates bundle for blog posts" do
    source = content_sources(:unscored_article)
    builder = ContentBundleBuilder.new(source)
    bundle = builder.build

    assert_not_nil bundle
    assert_equal :single, bundle.bundle_type.to_sym
  end

  test "creates bundle for news articles" do
    source = content_sources(:news_article)
    builder = ContentBundleBuilder.new(source)
    bundle = builder.build

    assert_not_nil bundle
    assert_equal :single, bundle.bundle_type.to_sym
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # EXISTING BUNDLE LOOKUP
  # ═══════════════════════════════════════════════════════════════════════════

  test "returns existing bundle if one exists for the tweet" do
    # Create a fresh tweet that has no fixture bundles
    tweet = ContentSource.create!(
      source_url: "https://x.com/testuser/status/existing_bundle_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { tweet_id: "existing_bundle_test", author_username: "testuser" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: tweet,
      position: 0,
      role: :root
    )

    builder = ContentBundleBuilder.new(tweet)
    result = builder.build

    assert_equal bundle.id, result.id
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # SIMPLE TWEET BUNDLES
  # ═══════════════════════════════════════════════════════════════════════════

  test "creates bundle for single tweet (needed for feed)" do
    # A simple tweet with no thread or quoted content
    simple_tweet = ContentSource.create!(
      source_url: "https://x.com/testuser/status/999",
      source_type: :tweet,
      title: "Simple tweet",
      raw_content: "Just a simple tweet",
      metadata: { tweet_id: "999", author_username: "testuser" }
    )

    builder = ContentBundleBuilder.new(simple_tweet)
    result = builder.build

    # Should now create a bundle for feed display
    assert_not_nil result
    assert_equal :single, result.bundle_type.to_sym
    assert result.feed_eligible
  end

  test "sets feed metadata on bundle" do
    # Create a fresh tweet that has no fixture bundles
    tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/metadata_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Test tweet",
      raw_content: "Test content",
      published_at: 1.day.ago,
      metadata: { tweet_id: "metadata_test", author_username: "garrytan" }
    )

    bundle = ContentBundleBuilder.new(tweet).build

    assert bundle.feed_eligible
    assert_equal "garrytan", bundle.primary_author
    assert_not_nil bundle.published_at
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TWEET ALREADY IN BUNDLE
  # ═══════════════════════════════════════════════════════════════════════════

  test "returns nil for tweet already in another bundle" do
    # Create a quote bundle
    quote = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/quote1",
      source_type: :tweet,
      title: "Quote",
      raw_content: "My take on this",
      metadata: { tweet_id: "quote1", author_username: "garrytan" }
    )

    original = ContentSource.create!(
      source_url: "https://x.com/someone/status/orig1",
      source_type: :tweet,
      title: "Original",
      raw_content: "The original tweet",
      metadata: { tweet_id: "orig1", author_username: "someone" }
    )

    # Create bundle with quote as root and original as quoted
    bundle = ContentBundle.create!(
      root_content_source: quote,
      bundle_type: :quote_thread,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: quote, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: original, role: :quoted, position: 1)

    # Try to build bundle for original - should return nil (already in bundle)
    result = ContentBundleBuilder.new(original).build

    assert_nil result, "Should not create bundle for tweet already in another bundle"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # THREAD ROOT REDIRECT
  # ═══════════════════════════════════════════════════════════════════════════

  test "redirects to thread root when building for non-root tweet" do
    conv_id = "redirect_conv"

    # Create thread with tweet 1 (root) and tweet 2 (reply)
    tweet1 = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/redirect1",
      source_type: :tweet,
      title: "Thread root",
      raw_content: "First tweet in thread",
      conversation_id: conv_id,
      thread_position: 1,
      metadata: { tweet_id: "redirect1", author_username: "garrytan" }
    )

    tweet2 = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/redirect2",
      source_type: :tweet,
      title: "Thread reply",
      raw_content: "Second tweet in thread",
      conversation_id: conv_id,
      thread_position: 2,
      metadata: { tweet_id: "redirect2", author_username: "garrytan" }
    )

    # Build bundle starting from tweet2 (NOT the thread root)
    # Should redirect and create bundle with tweet1 as root
    bundle = ContentBundleBuilder.new(tweet2).build

    assert_not_nil bundle
    assert_equal tweet1.id, bundle.root_content_source_id, "Thread root should be bundle root"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # REBUILD METADATA
  # ═══════════════════════════════════════════════════════════════════════════

  test "rebuild_metadata updates bundle metadata" do
    tweet = ContentSource.create!(
      source_url: "https://x.com/testuser/status/rebuild1",
      source_type: :tweet,
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { tweet_id: "rebuild1", author_username: "testuser" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: tweet, role: :root, position: 0)

    ContentBundleBuilder.rebuild_metadata(bundle)

    assert_not_nil bundle.metadata
    assert_equal 1, bundle.metadata["total_sources"]
    assert_equal "testuser", bundle.primary_author
  end
end
