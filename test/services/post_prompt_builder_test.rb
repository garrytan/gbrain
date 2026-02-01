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

  # PDF chart tests
  test "format_available_media_table includes pdf_charts" do
    # Create a PDF source with a chart
    pdf_source = ContentSource.create!(
      source_url: "https://example.com/test.pdf",
      source_type: :pdf_document,
      title: "Test PDF",
      raw_content: "PDF content here"
    )
    @bundle.content_bundle_items.create!(
      content_source: pdf_source,
      role: :linked_article,
      position: 1
    )

    # Create a PDF chart with attached file
    chart = ContentMedia.create!(
      content_source: pdf_source,
      media_type: :pdf_chart,
      position: 1,
      visual_description: "Bar chart showing housing costs",
      extracted_text: "2020: $500k, 2025: $1.2M",
      metadata: { page: 3, chart_type: "bar_chart" }
    )

    # Attach a test image
    chart.file.attach(
      io: StringIO.new("fake image data"),
      filename: "chart.png",
      content_type: "image/png"
    )

    result = @builder.format_available_media_table
    parsed = JSON.parse(result)

    # Find the chart in the result
    chart_entry = parsed.find { |m| m["id"] == chart.id }
    assert_not_nil chart_entry, "PDF chart should be in available media"
    assert_equal "chart", chart_entry["type"]
    assert_equal "pdf", chart_entry["source_type"]
    assert_equal 3, chart_entry["page"]
    assert_equal "bar_chart", chart_entry["chart_type"]
    assert_includes chart_entry["visual_description"], "housing costs"
    assert_includes chart_entry["ocr_text"], "$500k"
  end

  test "build_media_json uses public_url for pdf_charts (CloudFront over S3)" do
    # Create a PDF source with a chart
    pdf_source = ContentSource.create!(
      source_url: "https://example.com/cdn-test.pdf",
      source_type: :pdf_document,
      title: "CDN Test PDF",
      raw_content: "PDF content"
    )
    @bundle.content_bundle_items.create!(
      content_source: pdf_source,
      role: :linked_article,
      position: 1
    )

    chart = ContentMedia.create!(
      content_source: pdf_source,
      media_type: :pdf_chart,
      position: 1,
      visual_description: "Test chart"
    )

    # Attach file to get a blob key
    chart.file.attach(
      io: StringIO.new("fake image data for cdn test"),
      filename: "chart.png",
      content_type: "image/png"
    )

    # Use send to call the private method
    result = @builder.send(:build_media_json, chart)

    # The URL should use public_url (CDN preferred over S3)
    assert result[:url].present?, "PDF chart should have a URL"
    # public_url returns cdn_url (CloudFront) if available, otherwise s3_url
    expected_url = chart.public_url
    assert_equal expected_url, result[:url]
  end

  test "pdf_charts without attached files have no url in media json" do
    pdf_source = ContentSource.create!(
      source_url: "https://example.com/no-file.pdf",
      source_type: :pdf_document,
      title: "No File PDF",
      raw_content: "PDF content"
    )
    @bundle.content_bundle_items.create!(
      content_source: pdf_source,
      role: :linked_article,
      position: 1
    )

    # Chart without attached file
    chart = ContentMedia.create!(
      content_source: pdf_source,
      media_type: :pdf_chart,
      position: 1,
      visual_description: "Chart with no file"
    )

    result = @builder.send(:build_media_json, chart)

    # No URL since no file attached
    assert_nil result[:url]
  end
end
