require "test_helper"

class ContentBundleBuilderTest < ActiveSupport::TestCase
  setup do
    @garry_tweet = content_sources(:garry_tweet)
    @growsf_article = content_sources(:growsf_article)
  end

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

  test "returns existing bundle if one exists for the tweet" do
    bundle = ContentBundle.create!(
      root_content_source: @garry_tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: @garry_tweet,
      position: 0,
      role: :root
    )

    builder = ContentBundleBuilder.new(@garry_tweet)
    result = builder.build

    assert_equal bundle.id, result.id
  end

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
    bundle = ContentBundleBuilder.new(@garry_tweet).build

    assert bundle.feed_eligible
    assert_equal "garrytan", bundle.primary_author
    assert_not_nil bundle.published_at
  end

  test "builds thread bundle for tweet with conversation_id and siblings" do
    # Create tweets in a thread
    conv_id = "conv123"

    tweet1 = ContentSource.create!(
      source_url: "https://x.com/testuser/status/1001",
      source_type: :tweet,
      title: "Tweet 1",
      raw_content: "First tweet in thread",
      conversation_id: conv_id,
      thread_position: 1,
      metadata: { tweet_id: "1001", author_username: "testuser" }
    )

    tweet2 = ContentSource.create!(
      source_url: "https://x.com/testuser/status/1002",
      source_type: :tweet,
      title: "Tweet 2",
      raw_content: "Second tweet in thread",
      conversation_id: conv_id,
      thread_position: 2,
      metadata: { tweet_id: "1002", author_username: "testuser" }
    )

    builder = ContentBundleBuilder.new(tweet1)
    bundle = builder.build

    assert_not_nil bundle
    assert_equal :thread, bundle.bundle_type.to_sym
    assert bundle.content_sources.include?(tweet1)
    assert bundle.content_sources.include?(tweet2)
  end

  test "builds quote_thread bundle for quote tweet" do
    # Create a quoted tweet (the original being quoted)
    quoted_tweet = ContentSource.create!(
      source_url: "https://x.com/quoteduser/status/2001",
      source_type: :tweet,
      title: "Quoted tweet",
      raw_content: "This is the original tweet",
      metadata: { tweet_id: "2001", author_username: "quoteduser" }
    )

    # Create a quote tweet that quotes it
    # Note: The quote_tweet is the parent, and quoted_tweet becomes its child
    # with relationship_type "quoted" indicating it's quoted content
    quote_tweet = ContentSource.create!(
      source_url: "https://x.com/testuser/status/2002",
      source_type: :tweet,
      title: "Quote tweet",
      raw_content: "My commentary on this",
      metadata: { tweet_id: "2002", author_username: "testuser" }
    )

    # Set the quoted tweet as a child of the quote tweet with "quoted" relationship
    quoted_tweet.update!(
      parent_content_source: quote_tweet,
      relationship_type: "quoted"
    )

    builder = ContentBundleBuilder.new(quote_tweet)
    bundle = builder.build

    assert_not_nil bundle
    assert_equal :quote_thread, bundle.bundle_type.to_sym
    assert bundle.content_sources.include?(quote_tweet)
    assert bundle.content_sources.include?(quoted_tweet)
  end

  # Thread deduplication tests
  test "returns existing bundle when building for thread reply after root bundled" do
    conv_id = "thread_dedup_conv"

    # Create root tweet and bundle it first
    root_tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/dedup1",
      source_type: :tweet,
      title: "Root tweet",
      raw_content: "Start of thread",
      conversation_id: conv_id,
      thread_position: 1,
      metadata: { tweet_id: "dedup1", author_username: "garrytan" }
    )

    reply_tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/dedup2",
      source_type: :tweet,
      title: "Reply tweet",
      raw_content: "Reply in thread",
      conversation_id: conv_id,
      thread_position: 2,
      metadata: { tweet_id: "dedup2", author_username: "garrytan" }
    )

    # Build bundle for root - this should include reply as thread_item
    root_bundle = ContentBundleBuilder.new(root_tweet).build
    assert_not_nil root_bundle
    assert root_bundle.content_sources.include?(reply_tweet), "Reply should be in root's bundle"

    # Now try to build a bundle for the reply - should return the existing root bundle
    # (redirects to thread root, finds existing bundle)
    reply_builder = ContentBundleBuilder.new(reply_tweet)
    result = reply_builder.build

    assert_equal root_bundle.id, result.id, "Should return existing bundle for thread root"
  end

  test "returns nil for tweet already in another bundle as quoted content" do
    # Create original tweet and its quote
    original = ContentSource.create!(
      source_url: "https://x.com/someone/status/orig1",
      source_type: :tweet,
      title: "Original",
      raw_content: "The original tweet",
      metadata: { tweet_id: "orig1", author_username: "someone" }
    )

    quote = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/quote1",
      source_type: :tweet,
      title: "Quote",
      raw_content: "My take on this",
      metadata: { tweet_id: "quote1", author_username: "garrytan" }
    )

    original.update!(parent_content_source: quote, relationship_type: "quoted")

    # Build bundle for quote - this should include original as quoted
    quote_bundle = ContentBundleBuilder.new(quote).build
    assert_not_nil quote_bundle
    assert quote_bundle.content_sources.include?(original), "Original should be in quote's bundle"

    # Now try to build a bundle for the original - should return nil
    original_builder = ContentBundleBuilder.new(original)
    result = original_builder.build

    assert_nil result, "Should not create bundle for tweet already in another bundle as quoted"
  end

  # Thread root always becomes bundle root
  test "building bundle for non-root thread tweet redirects to thread root" do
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
    assert_equal :thread, bundle.bundle_type.to_sym

    # Both tweets should be in the bundle
    assert bundle.content_sources.include?(tweet1), "Thread root should be in bundle"
    assert bundle.content_sources.include?(tweet2), "Thread reply should be in bundle"

    # The root item should have role :root
    root_item = bundle.content_bundle_items.find_by(content_source: tweet1)
    assert_equal "root", root_item.role
  end

  test "building bundle for thread root works normally" do
    conv_id = "normal_conv"

    tweet1 = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/normal1",
      source_type: :tweet,
      title: "Thread root",
      raw_content: "First tweet",
      conversation_id: conv_id,
      thread_position: 1,
      metadata: { tweet_id: "normal1", author_username: "garrytan" }
    )

    tweet2 = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/normal2",
      source_type: :tweet,
      title: "Thread reply",
      raw_content: "Second tweet",
      conversation_id: conv_id,
      thread_position: 2,
      metadata: { tweet_id: "normal2", author_username: "garrytan" }
    )

    # Build bundle starting from tweet1 (the thread root)
    bundle = ContentBundleBuilder.new(tweet1).build

    assert_not_nil bundle
    assert_equal tweet1.id, bundle.root_content_source_id
    assert_equal :thread, bundle.bundle_type.to_sym
  end

  test "no duplicate bundles when thread tweets processed in any order" do
    conv_id = "no_dup_conv"

    # Create 3 tweets in a thread
    tweet1 = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/nodup1",
      source_type: :tweet,
      title: "First",
      raw_content: "First tweet",
      conversation_id: conv_id,
      thread_position: 1,
      metadata: { tweet_id: "nodup1", author_username: "garrytan" }
    )

    tweet2 = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/nodup2",
      source_type: :tweet,
      title: "Second",
      raw_content: "Second tweet",
      conversation_id: conv_id,
      thread_position: 2,
      metadata: { tweet_id: "nodup2", author_username: "garrytan" }
    )

    tweet3 = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/nodup3",
      source_type: :tweet,
      title: "Third",
      raw_content: "Third tweet",
      conversation_id: conv_id,
      thread_position: 3,
      metadata: { tweet_id: "nodup3", author_username: "garrytan" }
    )

    # Process in reverse order (newest first, like X API returns)
    bundle_from_3 = ContentBundleBuilder.new(tweet3).build
    bundle_from_2 = ContentBundleBuilder.new(tweet2).build
    bundle_from_1 = ContentBundleBuilder.new(tweet1).build

    # All should return the same bundle
    assert_equal bundle_from_3.id, bundle_from_2.id, "Should return same bundle"
    assert_equal bundle_from_3.id, bundle_from_1.id, "Should return same bundle"

    # Only one bundle should exist for this thread
    bundle_count = ContentBundle.where(root_content_source_id: [tweet1.id, tweet2.id, tweet3.id]).count
    assert_equal 1, bundle_count, "Should only create one bundle for the thread"

    # Tweet 1 should be the root
    assert_equal tweet1.id, bundle_from_3.root_content_source_id, "Thread root should be bundle root"
  end
end
