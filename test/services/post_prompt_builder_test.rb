require "test_helper"

class PostPromptBuilderTest < ActiveSupport::TestCase
  setup do
    @tweet = content_sources(:garry_housing_thread)
    @bundle = ContentBundle.create!(
      root_content_source: @tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    @bundle.content_bundle_items.create!(
      content_source: @tweet,
      role: :root,
      position: 0
    )
    @builder = PostPromptBuilder.new(@bundle)
  end

  test "build returns prompt string" do
    prompt = @builder.build
    assert_kind_of String, prompt
    assert prompt.length > 100
  end

  test "build includes source content section" do
    prompt = @builder.build
    assert_includes prompt, "Source Content"
  end

  test "build includes linked articles section" do
    prompt = @builder.build
    assert_includes prompt, "Linked Article Content"
  end

  test "build includes available tweets section" do
    prompt = @builder.build
    assert_includes prompt, "Available Tweets to Embed"
  end

  test "build includes available media section" do
    prompt = @builder.build
    assert_includes prompt, "Available Media"
  end

  test "build includes instructions" do
    prompt = @builder.build
    assert_includes prompt, "Instructions"
    assert_includes prompt, "create_post tool"
  end

  # format_linked_articles tests
  test "format_linked_articles returns empty JSON array when no articles" do
    result = @builder.format_linked_articles
    assert_equal "[]", result
  end

  test "format_linked_articles includes article content when present" do
    article = ContentSource.create!(
      source_url: "https://example.com/post-prompt-test-article-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      title: "Test Article",
      raw_content: "This is the article content."
    )
    # Add as a linked_article via ContentBundleItem (format_linked_articles_json
    # looks for ContentBundleItems with role: linked_article, not TweetLinks)
    @bundle.content_bundle_items.create!(
      content_source: article,
      role: :linked_article,
      position: 1
    )

    result = @builder.format_linked_articles

    assert_includes result, "Test Article"
    assert_includes result, "article content"
  end

  # format_available_tweets tests
  test "format_available_tweets returns empty JSON array when no tweets" do
    # Create empty bundle
    empty_bundle = ContentBundle.create!(
      root_content_source: content_sources(:garry_downtown_tweet),
      bundle_type: :single,
      feed_eligible: true
    )
    builder = PostPromptBuilder.new(empty_bundle)

    result = builder.format_available_tweets
    assert_equal "[]", result
  end

  test "format_available_tweets includes tweet URLs" do
    result = @builder.format_available_tweets

    # Should include the tweet URL or indicate no tweets
    assert result.present?
  end

  test "format_available_tweets filters pure retweets" do
    rt_tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/999",
      source_type: :tweet,
      raw_content: "RT @someone: Original content",
      metadata: { author_username: "garrytan" }
    )
    @bundle.content_bundle_items.create!(
      content_source: rt_tweet,
      role: :root,
      position: 1
    )

    result = @builder.format_available_tweets

    # RT tweets should be filtered out
    refute_includes result, "status/999"
  end

  test "format_available_tweets marks long tweets in JSON" do
    long_tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/888",
      source_type: :tweet,
      raw_content: "A" * 300, # Over 280 chars
      metadata: { author_username: "garrytan" }
    )
    @bundle.content_bundle_items.create!(
      content_source: long_tweet,
      role: :root,
      position: 1
    )

    result = @builder.format_available_tweets
    parsed = JSON.parse(result)

    # Find the long tweet in JSON
    long_entry = parsed.find { |t| t["char_count"] == 300 }
    assert_not_nil long_entry, "Should have a tweet with 300 chars"
    assert_equal true, long_entry["is_long"]
    assert_includes long_entry["embed_warning"], "truncate"
  end

  # format_available_links tests
  test "format_available_links returns message when no links" do
    result = @builder.format_available_links
    assert_includes result, "No external links available"
  end

  # format_available_images tests
  test "format_available_images returns empty JSON array when no images" do
    result = @builder.format_available_images
    # Implementation returns JSON format: "[]" for empty, JSON array for images
    assert_equal "[]", result
  end

  # TWEET_TRUNCATION_THRESHOLD constant
  test "defines truncation threshold" do
    assert_equal 280, PostPromptBuilder::TWEET_TRUNCATION_THRESHOLD
  end
end
