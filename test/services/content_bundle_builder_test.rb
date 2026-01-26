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
  test "returns nil for tweet already in another bundle as thread_item" do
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

    # Now try to build a bundle for the reply - should return nil
    reply_builder = ContentBundleBuilder.new(reply_tweet)
    result = reply_builder.build

    assert_nil result, "Should not create bundle for tweet already in another bundle"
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
end
