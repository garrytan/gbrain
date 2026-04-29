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

  # ─────────────────────────────────────────────────────────
  # Associated bundle context tests
  # ─────────────────────────────────────────────────────────

  test "includes associated bundle content in prompt" do
    # Create an associated bundle with real content
    assoc_tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "UNIQUE_ASSOCIATED_BUNDLE_CONTENT_12345",
      metadata: { "author_username" => "garrytan" }
    )
    assoc_bundle = ContentBundle.create!(
      root_content_source: assoc_tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    assoc_bundle.content_bundle_items.create!(
      content_source: assoc_tweet,
      role: :root,
      position: 0
    )

    builder = PostPromptBuilder.new(@bundle, associated_bundles: [assoc_bundle])
    prompt = builder.build

    assert_includes prompt, "Associated Context"
    assert_includes prompt, "UNIQUE_ASSOCIATED_BUNDLE_CONTENT_12345"
  end

  test "prompt works without associated bundles" do
    builder = PostPromptBuilder.new(@bundle, associated_bundles: [])
    prompt = builder.build

    refute_includes prompt, "Associated Context"
    # Prompt should still work normally
    assert_includes prompt, "Source Content"
    assert_includes prompt, "Instructions"
  end

  # format_channels tests
  test "format_channels groups topic and region channels with headers" do
    output = @builder.send(:format_channels)

    assert_includes output, "**Topic channels (pick 1-3):**"
    # Issue channels should appear under topic header
    assert_includes output, "`housing`:"
    assert_includes output, "`public_safety`:"

    # Region channels should appear under region header
    assert_includes output, "**Region channels (pick 0-2 if geographically specific):**"
    assert_includes output, "`sf_bay_area`:"
  end

  test "format_channels excludes system channels" do
    output = @builder.send(:format_channels)
    refute_includes output, "`ignored`:"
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

  # ─────────────────────────────────────────────────────────
  # Affinity in Linked Articles JSON
  # ─────────────────────────────────────────────────────────

  test "format_linked_articles_json includes affinity_score and affinity_label" do
    org = Organization.create!(name: "Test Pub Org", gl_affinity_score: -50)
    pub = Publication.create!(name: "Test Pub", root_url: "https://testpub.com", slug: "testpub-#{SecureRandom.hex(4)}", organization: org, source_type: "article")
    article = ContentSource.create!(
      source_url: "https://testpub.com/affinity-test-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Affinity Test Article",
      raw_content: "Article about housing policy.",
      affinity_score: 75,
      publication: pub
    )
    @bundle.content_bundle_items.create!(content_source: article, role: :linked_article, position: 1)

    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)
    entry = parsed.find { |a| a["title"] == "Affinity Test Article" }

    assert_not_nil entry, "Article should appear in linked articles JSON"
    assert_equal 75, entry["affinity_score"]
    assert_equal "strongly aligned", entry["affinity_label"]
    assert_equal "Test Pub", entry["publisher"]
  end

  test "format_linked_articles_json uses inherited affinity from organization" do
    org = Organization.create!(name: "Inherited Org", gl_affinity_score: -30)
    article = ContentSource.create!(
      source_url: "https://example.com/inherited-affinity-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Inherited Affinity Article",
      raw_content: "Content here.",
      affinity_score: nil,
      organization: org
    )
    @bundle.content_bundle_items.create!(content_source: article, role: :linked_article, position: 1)

    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)
    entry = parsed.find { |a| a["title"] == "Inherited Affinity Article" }

    assert_not_nil entry
    assert_equal(-30, entry["affinity_score"])
    assert_equal "opposed", entry["affinity_label"]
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

  test "format_available_tweets unwraps empty quote tweet wrappers" do
    # Inner quoted tweet
    inner_tweet = ContentSource.create!(
      source_url: "https://x.com/originalposter/status/500",
      source_type: :tweet,
      raw_content: "This is the real valuable content",
      metadata: { "author_username" => "originalposter", "tweet_id" => "500" }
    )
    # Wrapper tweet (just a t.co URL + [Quoting @...] block)
    wrapper_tweet = ContentSource.create!(
      source_url: "https://x.com/quoter/status/501",
      source_type: :tweet,
      raw_content: "https://t.co/abc123\n\n[Quoting @originalposter]:\nThis is the real valuable content",
      metadata: {
        "author_username" => "quoter",
        "referenced_tweets" => [{ "type" => "quoted", "id" => "500" }]
      }
    )
    @bundle.content_bundle_items.create!(
      content_source: wrapper_tweet,
      role: :root,
      position: 1
    )

    result = @builder.format_available_tweets

    # Should use the inner tweet's URL, not the wrapper's
    assert_includes result, "status/500"
    refute_includes result, "status/501"
  end

  test "format_available_tweets keeps wrapper when inner tweet not in DB" do
    # Wrapper tweet points to a quoted tweet that doesn't exist in DB
    wrapper_tweet = ContentSource.create!(
      source_url: "https://x.com/quoter/status/701",
      source_type: :tweet,
      raw_content: "https://t.co/xyz789\n\n[Quoting @mystery]:\nSome quoted content",
      metadata: {
        "author_username" => "quoter",
        "referenced_tweets" => [{ "type" => "quoted", "id" => "700" }]
      }
    )
    @bundle.content_bundle_items.create!(
      content_source: wrapper_tweet,
      role: :root,
      position: 1
    )

    result = @builder.format_available_tweets

    # Should keep the wrapper tweet (graceful fallback)
    assert_includes result, "status/701"
  end

  test "format_available_tweets keeps quote tweets with real commentary" do
    inner_tweet = ContentSource.create!(
      source_url: "https://x.com/other/status/600",
      source_type: :tweet,
      raw_content: "Original tweet text",
      metadata: { "author_username" => "other", "tweet_id" => "600" }
    )
    quote_with_commentary = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/601",
      source_type: :tweet,
      raw_content: "This is my actual hot take on the situation\n\n[Quoting @other]:\nOriginal tweet text",
      metadata: {
        "author_username" => "garrytan",
        "referenced_tweets" => [{ "type" => "quoted", "id" => "600" }]
      }
    )
    @bundle.content_bundle_items.create!(
      content_source: quote_with_commentary,
      role: :root,
      position: 1
    )

    result = @builder.format_available_tweets

    # Should keep the quote tweet with commentary (not unwrap it)
    assert_includes result, "status/601"
  end

  test "format_available_tweets includes preview and char_count but not full text" do
    short_tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/777",
      source_type: :tweet,
      raw_content: "Short tweet content here",
      metadata: { author_username: "garrytan" }
    )
    @bundle.content_bundle_items.create!(
      content_source: short_tweet,
      role: :root,
      position: 1
    )

    result = @builder.format_available_tweets
    parsed = JSON.parse(result)

    short_entry = parsed.find { |t| t["url"]&.include?("status/777") }
    assert_not_nil short_entry, "Should have the short tweet"
    assert short_entry.key?("preview"), "should have preview for tweet identification"
    assert short_entry.key?("char_count"), "should have char_count for embed decisions"
    refute short_entry.key?("text"), "should use 'preview' not full 'text'"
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
    assert_includes long_entry["embed_note"], "LONG"
    assert long_entry.key?("preview"), "long tweets should have preview"
    assert_equal 120, long_entry["preview"].length, "preview should be truncated to 120 chars"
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

  # ─────────────────────────────────────────────────────────
  # Token budget enforcement - format_linked_articles_json
  # ─────────────────────────────────────────────────────────

  test "format_linked_articles_json includes content when not excluded" do
    article = ContentSource.create!(
      source_url: "https://example.com/budget-test-not-excluded-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Not Excluded Article",
      raw_content: "This is the full raw content that should be included."
    )
    @bundle.content_bundle_items.create!(
      content_source: article,
      role: :linked_article,
      position: 1
    )

    # Ensure NOT in excluded list
    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)

    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)

    article_entry = parsed.find { |a| a["title"] == "Not Excluded Article" }
    assert article_entry.present?
    assert_equal "This is the full raw content that should be included.", article_entry["content"]
    assert_nil article_entry["content_excluded"]
  end

  test "format_linked_articles_json uses summary when raw excluded but summary present" do
    article = ContentSource.create!(
      source_url: "https://example.com/budget-test-with-summary-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Article With Summary",
      raw_content: "Very long raw content " * 1000,
      generated_summary: "Short summary of the article."
    )
    @bundle.content_bundle_items.create!(
      content_source: article,
      role: :linked_article,
      position: 1
    )

    # Mark article as excluded for budget
    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new([article.id]))

    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)

    article_entry = parsed.find { |a| a["title"] == "Article With Summary" }
    assert article_entry.present?
    assert_equal "Short summary of the article.", article_entry["content"]
    assert_equal true, article_entry["raw_content_trimmed"]
  end

  test "format_linked_articles_json excludes content when raw excluded and no summary" do
    article = ContentSource.create!(
      source_url: "https://example.com/budget-test-no-summary-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Article Without Summary",
      raw_content: "Massive content " * 10000  # 160KB of content
    )
    @bundle.content_bundle_items.create!(
      content_source: article,
      role: :linked_article,
      position: 1
    )

    # Mark article as excluded for budget
    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new([article.id]))

    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)

    article_entry = parsed.find { |a| a["title"] == "Article Without Summary" }
    assert article_entry.present?

    # Should NOT include the massive content - the key fix for the bug
    assert_nil article_entry["content"]
    assert_equal true, article_entry["content_excluded"]
    assert article_entry["note"].include?("excluded for token budget")
  end

  test "format_linked_articles_json skips articles with no content at all" do
    article = ContentSource.create!(
      source_url: "https://example.com/budget-test-empty-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Empty Article",
      raw_content: ""
    )
    @bundle.content_bundle_items.create!(
      content_source: article,
      role: :linked_article,
      position: 1
    )

    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)

    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)

    # Empty article should be skipped
    article_entry = parsed.find { |a| a["title"] == "Empty Article" }
    assert_nil article_entry
  end

  # ─────────────────────────────────────────────────────────
  # RAG discovery: rag_discovered items in prompt output
  # ─────────────────────────────────────────────────────────

  test "rag_discovered tweets appear in format_available_tweets" do
    rag_tweet = ContentSource.create!(
      source_url: "https://x.com/someone/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "A related tweet discovered via RAG search",
      metadata: { "author_username" => "someone", "tweet_id" => SecureRandom.hex(8) }
    )
    @bundle.content_bundle_items.create!(
      content_source: rag_tweet,
      role: :rag_discovered,
      position: 5
    )

    result = @builder.format_available_tweets
    parsed = JSON.parse(result)

    rag_entry = parsed.find { |t| t["username"] == "someone" }
    assert_not_nil rag_entry, "rag_discovered tweet should appear in available tweets"
    assert rag_entry.key?("preview"), "rag_discovered tweet should have preview for identification"
  end

  test "rag_discovered articles included in linked articles JSON (not duplicated in formatter)" do
    rag_article = ContentSource.create!(
      source_url: "https://example.com/rag-no-dup-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "RAG Article Not Duplicated",
      raw_content: "UNIQUE_RAG_CONTENT_PROMPT_BUILDER_TEST"
    )
    @bundle.content_bundle_items.create!(
      content_source: rag_article,
      role: :rag_discovered,
      position: 5
    )

    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)
    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)

    entry = parsed.find { |a| a["title"] == "RAG Article Not Duplicated" }
    assert_not_nil entry, "rag_discovered article should appear in format_linked_articles_json"
    assert_includes entry["content"], "UNIQUE_RAG_CONTENT_PROMPT_BUILDER_TEST"

    # Verify it's NOT in the formatter output (no duplication)
    formatter = ContentBundleFormatter.new(@bundle)
    formatter_output = formatter.format
    refute_includes formatter_output, "UNIQUE_RAG_CONTENT_PROMPT_BUILDER_TEST",
      "rag_discovered article should NOT be in ContentBundleFormatter output"
  end

  test "rag_discovered articles appear in format_linked_articles_json" do
    rag_article = ContentSource.create!(
      source_url: "https://example.com/rag-prompt-test-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "RAG Discovered Article",
      raw_content: "Article content found through vector search"
    )
    @bundle.content_bundle_items.create!(
      content_source: rag_article,
      role: :rag_discovered,
      position: 5
    )

    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)
    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)

    rag_entry = parsed.find { |a| a["title"] == "RAG Discovered Article" }
    assert_not_nil rag_entry, "rag_discovered article should appear in linked articles"
    assert_includes rag_entry["content"], "vector search"
  end

  test "rag_discovered articles appear after linked_articles for budget priority" do
    linked = ContentSource.create!(
      source_url: "https://example.com/linked-priority-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Linked First",
      raw_content: "Directly linked article"
    )
    rag = ContentSource.create!(
      source_url: "https://example.com/rag-priority-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "RAG Second",
      raw_content: "Discovered via RAG"
    )
    @bundle.content_bundle_items.create!(content_source: linked, role: :linked_article, position: 1)
    @bundle.content_bundle_items.create!(content_source: rag, role: :rag_discovered, position: 2)

    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)
    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)

    titles = parsed.map { |a| a["title"] }
    linked_idx = titles.index("Linked First")
    rag_idx = titles.index("RAG Second")
    assert linked_idx < rag_idx, "linked_article should come before rag_discovered for budget priority"
  end

  test "rag_discovered youtube_video appears in format_linked_articles_json" do
    youtube = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=rag_yt_#{SecureRandom.hex(4)}",
      source_type: :youtube_video,
      title: "Housing Policy Discussion",
      raw_content: "Transcript: we need to build more housing in the Bay Area",
      metadata: { "video_id" => "rag_yt_test" }
    )
    @bundle.content_bundle_items.create!(
      content_source: youtube,
      role: :rag_discovered,
      position: 5
    )

    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)
    result = @builder.send(:format_linked_articles_json)
    parsed = JSON.parse(result)

    yt_entry = parsed.find { |a| a["title"] == "Housing Policy Discussion" }
    assert_not_nil yt_entry, "rag_discovered YouTube source should appear in linked articles"
    assert_includes yt_entry["content"], "build more housing"
  end

  test "youtube source gets is_youtube flag in article JSON" do
    youtube = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=yt_flag_#{SecureRandom.hex(4)}",
      source_type: :youtube_video,
      title: "YouTube Flag Test",
      raw_content: "Transcript content about testing",
      metadata: { "video_id" => "yt_flag_test" }
    )
    @bundle.content_bundle_items.create!(
      content_source: youtube,
      role: :rag_discovered,
      position: 5
    )

    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)
    parsed = JSON.parse(@builder.send(:format_linked_articles_json))

    yt_entry = parsed.find { |a| a["title"] == "YouTube Flag Test" }
    assert_not_nil yt_entry
    assert_equal true, yt_entry["is_youtube"]
  end

  test "non-youtube source does not get is_youtube flag" do
    article = ContentSource.create!(
      source_url: "https://example.com/non-yt-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Non YouTube Article",
      raw_content: "Regular article content"
    )
    @bundle.content_bundle_items.create!(content_source: article, role: :linked_article, position: 1)

    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)
    parsed = JSON.parse(@builder.send(:format_linked_articles_json))

    non_yt = parsed.find { |a| a["title"] == "Non YouTube Article" }
    assert_not_nil non_yt
    assert_nil non_yt["is_youtube"]
  end

  test "youtube with >40% word count gets is_primary_source flag" do
    # Create a YouTube source with most of the words
    youtube = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=yt_primary_#{SecureRandom.hex(4)}",
      source_type: :youtube_video,
      title: "Primary YouTube Source",
      raw_content: ("long transcript content " * 100).strip,
      metadata: { "video_id" => "yt_primary_test" }
    )
    @bundle.content_bundle_items.create!(
      content_source: youtube,
      role: :linked_article,
      position: 1
    )

    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)
    parsed = JSON.parse(@builder.send(:format_linked_articles_json))

    yt_entry = parsed.find { |a| a["title"] == "Primary YouTube Source" }
    assert_not_nil yt_entry
    assert_equal true, yt_entry["is_youtube"]
    assert_equal true, yt_entry["is_primary_source"], "YouTube with >40% of total words should be primary source"
  end

  test "zero total words does not crash is_primary_source computation" do
    # Create a YouTube source with content_excluded (no word_count)
    youtube = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=yt_zero_#{SecureRandom.hex(4)}",
      source_type: :youtube_video,
      title: "Zero Words YouTube",
      raw_content: "Some content",
      metadata: { "video_id" => "yt_zero_test" }
    )
    @bundle.content_bundle_items.create!(
      content_source: youtube,
      role: :linked_article,
      position: 1
    )

    # Exclude all raw content to force content_excluded path
    all_ids = Set.new(ContentSource.pluck(:id))
    @builder.instance_variable_set(:@excluded_raw_content_ids, all_ids)
    # Should not raise
    result = @builder.send(:format_linked_articles_json)
    assert_kind_of String, result
  end

  test "rag_discovered articles appear in format_available_links" do
    rag_article = ContentSource.create!(
      source_url: "https://sfchronicle.com/rag-link-test-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Chronicle RAG Article",
      raw_content: "Some content"
    )
    @bundle.content_bundle_items.create!(
      content_source: rag_article,
      role: :rag_discovered,
      position: 5
    )

    result = @builder.format_available_links
    assert_includes result, "sfchronicle.com"
    assert_includes result, "Chronicle RAG Article"
  end

  # ─────────────────────────────────────────────────────────
  # Error media exclusion
  # ─────────────────────────────────────────────────────────

  test "error media excluded from collect_all_bundle_media" do
    error_media = ContentMedia.create!(
      content_source: @tweet, media_type: :photo, position: 99,
      original_url: "https://example.com/broken-image.jpg",
      processing_status: :error, error_count: 3, last_error: "HTTP 404",
      source_id: SecureRandom.uuid
    )

    media = @builder.send(:collect_all_bundle_media)
    refute_includes media.map(&:id), error_media.id, "error media should be excluded"
  end

  test "non-error media still included in collect_all_bundle_media" do
    good_media = ContentMedia.create!(
      content_source: @tweet, media_type: :photo, position: 99,
      original_url: "https://example.com/good-image.jpg",
      processing_status: :complete,
      source_id: SecureRandom.uuid
    )

    media = @builder.send(:collect_all_bundle_media)
    assert_includes media.map(&:id), good_media.id, "non-error media should be included"
  end

  # ─────────────────────────────────────────────────────────
  # RAG discovery: media exclusion (text/summary only)
  # ─────────────────────────────────────────────────────────

  test "rag_discovered source media excluded from collect_all_bundle_media" do
    rag_pdf = ContentSource.create!(
      source_url: "https://example.com/rag-pdf-#{SecureRandom.hex(4)}",
      source_type: :pdf_document,
      title: "RAG PDF with charts",
      raw_content: "PDF text content",
      generated_summary: "Summary of the PDF"
    )
    # Create pdf_chart media on the rag_discovered source
    ContentMedia.create!(
      content_source: rag_pdf, media_type: :pdf_chart, position: 0,
      original_url: "https://example.com/chart1.png", processing_status: :complete,
      source_id: SecureRandom.uuid
    )
    ContentMedia.create!(
      content_source: rag_pdf, media_type: :pdf_chart, position: 1,
      original_url: "https://example.com/chart2.png", processing_status: :complete,
      source_id: SecureRandom.uuid
    )

    @bundle.content_bundle_items.create!(content_source: rag_pdf, role: :rag_discovered, position: 5)

    media = @builder.send(:collect_all_bundle_media)
    rag_media_ids = rag_pdf.content_media.pluck(:id).to_set
    collected_ids = media.map(&:id).to_set

    assert_empty rag_media_ids & collected_ids, "rag_discovered media should not be in collected media"
  end

  test "rag_discovered source contributes 1 best photo to collect_all_bundle_media" do
    rag_article = ContentSource.create!(
      source_url: "https://example.com/rag-img-article-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "RAG Article with photos",
      raw_content: "Article text"
    )
    rag_photo = ContentMedia.create!(
      content_source: rag_article, media_type: :photo, position: 0,
      original_url: "https://example.com/rag-photo.jpg", processing_status: :complete,
      source_id: SecureRandom.uuid
    )

    @bundle.content_bundle_items.create!(content_source: rag_article, role: :rag_discovered, position: 5)

    media = @builder.send(:collect_all_bundle_media)
    assert_includes media.map(&:id), rag_photo.id, "rag_discovered best photo should be in collected media"
  end

  test "rag_discovered source with multiple photos only contributes 1" do
    rag_article = ContentSource.create!(
      source_url: "https://example.com/rag-multi-photo-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "RAG Article with many photos",
      raw_content: "Article text"
    )
    5.times do |i|
      ContentMedia.create!(
        content_source: rag_article, media_type: :photo, position: i,
        original_url: "https://example.com/rag-photo-#{i}.jpg", processing_status: :complete,
        source_id: SecureRandom.uuid,
        metadata: { "width" => (100 + i * 100).to_s }
      )
    end

    @bundle.content_bundle_items.create!(content_source: rag_article, role: :rag_discovered, position: 5)

    media = @builder.send(:collect_all_bundle_media)
    rag_media_ids = rag_article.content_media.pluck(:id).to_set
    collected_rag = media.select { |m| rag_media_ids.include?(m.id) }
    assert_equal 1, collected_rag.size, "rag_discovered source should contribute exactly 1 photo"
  end

  test "linked_article media still included in collect_all_bundle_media" do
    linked_article = ContentSource.create!(
      source_url: "https://example.com/linked-media-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Linked Article with image",
      raw_content: "Article content"
    )
    linked_media = ContentMedia.create!(
      content_source: linked_article, media_type: :photo, position: 0,
      original_url: "https://example.com/linked-photo.jpg", processing_status: :complete,
      source_id: SecureRandom.uuid
    )

    @bundle.content_bundle_items.create!(content_source: linked_article, role: :linked_article, position: 5)

    media = @builder.send(:collect_all_bundle_media)
    assert_includes media.map(&:id), linked_media.id, "linked_article media should still be included"
  end

  test "rag_discovered PDF text still included in format_linked_articles" do
    rag_pdf = ContentSource.create!(
      source_url: "https://example.com/rag-pdf-text-#{SecureRandom.hex(4)}",
      source_type: :pdf_document,
      title: "RAG PDF Document",
      raw_content: "Full PDF text about housing policy reform",
      generated_summary: "Summary: housing policy reform recommendations"
    )
    # Add charts that should NOT appear in media
    3.times do |i|
      ContentMedia.create!(
        content_source: rag_pdf, media_type: :pdf_chart, position: i,
        original_url: "https://example.com/chart-#{i}.png", processing_status: :complete,
        source_id: SecureRandom.uuid
      )
    end

    @bundle.content_bundle_items.create!(content_source: rag_pdf, role: :rag_discovered, position: 5)
    @builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)

    # Text/summary should appear in linked articles
    articles_json = @builder.format_linked_articles
    assert_includes articles_json, "housing policy reform", "PDF text/summary should appear in linked articles"

    # Media should NOT appear
    media = @builder.send(:collect_all_bundle_media)
    rag_media_ids = rag_pdf.content_media.pluck(:id).to_set
    collected_ids = media.map(&:id).to_set
    assert_empty rag_media_ids & collected_ids, "PDF charts should not be in media when source is rag_discovered"
  end

  # ─────────────────────────────────────────────────────────
  # Section 1: Experimental Ideas Framing
  # ─────────────────────────────────────────────────────────

  test "format_outline includes STRONGLY RECOMMENDED for experimental ideas" do
    outline = {
      sections: [{ title: "Test", key_points: ["point"] }],
      experimental_ideas: ["cloud computing moat analogy"]
    }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    prompt = builder.build
    assert_includes prompt, "STRONGLY RECOMMENDED"
    refute_includes prompt, "OPTIONAL"
    assert_includes prompt, "cloud computing moat analogy"
  end

  test "format_outline without experimental_ideas omits section entirely" do
    outline = {
      sections: [{ title: "Test", key_points: ["point"] }],
      experimental_ideas: []
    }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    prompt = builder.build
    refute_includes prompt, "Experimental Ideas"
  end

  # ─────────────────────────────────────────────────────────
  # Section 3: Phase 2 Length Guidance + Concept Richness
  # ─────────────────────────────────────────────────────────

  test "concept richness guidance appears in prompt with outline" do
    outline = { sections: [{ title: "Test", key_points: ["point"] }] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    prompt = builder.build
    assert_includes prompt, "CONCEPT RICHNESS"
    assert_includes prompt, "AT LEAST 2-3 distinct ideas"
  end

  test "thin source uses softened language" do
    outline = {
      source_density: "thin",
      sections: [{ title: "Test", key_points: ["point"] }]
    }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    prompt = builder.build
    assert_includes prompt, "limited source material"
    refute_includes prompt, "THIN source material. Keep the post SHORT"
  end

  test "format_length_guidance for thin source without article suggests develop with research" do
    builder = PostPromptBuilder.new(@bundle)
    builder.instance_variable_set(:@source_stats, { total_words: 50, article_words: 0, has_article: false, thread_length: 1 })
    guidance = builder.send(:format_length_guidance)
    assert_includes guidance, "LIMITED SOURCE"
    assert_includes guidance, "DEVELOP WITH RESEARCH CONTEXT"
    refute_includes guidance, "BE SHORT AND DENSE"
  end

  test "format_length_guidance for moderate content suggests develop interesting threads" do
    builder = PostPromptBuilder.new(@bundle)
    builder.instance_variable_set(:@source_stats, { total_words: 300, article_words: 0, has_article: false, thread_length: 3 })
    guidance = builder.send(:format_length_guidance)
    assert_includes guidance, "MODERATE CONTENT"
    assert_includes guidance, "Develop the interesting threads"
    assert_includes guidance, "300-600 words"
  end

  # ─────────────────────────────────────────────────────────
  # Section 4: Article Type — format_length_guidance override
  # ─────────────────────────────────────────────────────────

  test "format_length_guidance for community_defense returns 800-1200+ regardless of source scarcity" do
    outline = { article_type: "community_defense", sections: [] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    # Simulate thin sources
    builder.instance_variable_set(:@source_stats, { total_words: 50, article_words: 0, has_article: false, thread_length: 1 })
    guidance = builder.send(:format_length_guidance)
    assert_includes guidance, "COMMUNITY DEFENSE"
    assert_includes guidance, "800-1200+"
  end

  test "format_length_guidance for policy_argument falls through to source-based logic" do
    outline = { article_type: "policy_argument", sections: [] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    builder.instance_variable_set(:@source_stats, { total_words: 50, article_words: 0, has_article: false, thread_length: 1 })
    guidance = builder.send(:format_length_guidance)
    # Should NOT get community defense guidance
    refute_includes guidance, "COMMUNITY DEFENSE"
    # Should get the normal thin-source guidance
    assert_includes guidance, "LIMITED SOURCE"
  end

  # ─────────────────────────────────────────────────────────
  # Section 5: default_context_instructions + voice_mandate_section
  # (decomposed from format_type_specific_voice_instructions)
  # ─────────────────────────────────────────────────────────

  test "default_context_instructions returns nil (DB is single source of truth)" do
    outline = { article_type: "policy_argument", sections: [] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    result = builder.send(:default_context_instructions)
    assert_nil result
  end

  test "resolved_context_instructions for policy_argument uses DB context" do
    outline = { article_type: "policy_argument", sections: [] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    result = builder.resolved_context_instructions(article_type: "policy_argument")
    assert_includes result, "POLICY ARGUMENT"
    assert_includes result, "Evidence carries"
  end

  test "resolved_context_instructions for community_defense uses DB context" do
    outline = { article_type: "community_defense", sections: [] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    result = builder.resolved_context_instructions(article_type: "community_defense")
    assert_includes result, "COMMUNITY DEFENSE"
    assert_includes result, "Personal voice"
  end

  test "resolved_context_instructions returns nil for unknown article_type" do
    outline = { article_type: "nonexistent_type", sections: [] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    result = builder.resolved_context_instructions(article_type: "nonexistent_type")
    assert_nil result
  end

  test "voice_mandate_section includes screenshottable_lines when present" do
    outline = {
      article_type: "policy_argument",
      screenshottable_lines: ["That's not a policy. That's an eviction notice."],
      sections: []
    }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    result = builder.send(:voice_mandate_section)
    assert_includes result, "eviction notice"
    assert_includes result, "Screenshottable Moments"
  end

  test "voice_mandate_section includes kitchen-table translation mandate" do
    outline = { article_type: "policy_argument", sections: [] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    result = builder.send(:voice_mandate_section)
    assert_includes result, "Kitchen-Table Translation"
  end

  # ─────────────────────────────────────────────────────────
  # Section 6: format_outline includes new fields
  # ─────────────────────────────────────────────────────────

  test "format_outline includes article_type when present" do
    outline = { article_type: "tech_vision", sections: [{ title: "S1" }] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    result = builder.send(:format_outline)
    assert_includes result, "TECH VISION"
  end

  test "format_outline includes screenshottable_lines when present" do
    outline = {
      sections: [{ title: "S1" }],
      screenshottable_lines: ["Line of maximum impact"]
    }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    result = builder.send(:format_outline)
    assert_includes result, "Line of maximum impact"
  end

  # ─────────────────────────────────────────────────────────
  # Section 7: Prompt reordering — voice before structure
  # ─────────────────────────────────────────────────────────

  test "build places voice instructions before body content rules" do
    outline = { article_type: "policy_argument", sections: [{ title: "S1" }] }
    builder = PostPromptBuilder.new(@bundle, outline: outline)
    prompt = builder.build

    # Voice should appear before "## Body Content" or citation rules
    voice_pos = prompt.index("POLICY ARGUMENT") || prompt.index("Voice")
    body_rules_pos = prompt.index("## Body Content") || prompt.index("citation") || prompt.length

    assert voice_pos, "Voice instructions should appear in prompt"
    assert voice_pos < body_rules_pos, "Voice instructions should appear BEFORE body content rules"
  end

  # ─────────────────────────────────────────────────────────
  # Fact-check corrections carryforward
  # ─────────────────────────────────────────────────────────

  test "includes fact-check corrections in prompt when provided" do
    corrections = [
      { current: "voted 9-2", corrected: "voted 8-3", source: "sfgov.org/board-minutes", commentary: "Board voted 8-3, not 9-2" },
      { current: "passed in 2024", corrected: "passed in 2023", commentary: "The bill passed in 2023" }
    ]
    builder = PostPromptBuilder.new(@bundle, fact_check_corrections: corrections)
    prompt = builder.build

    assert_includes prompt, "VERIFIED FACTUAL CORRECTIONS"
    assert_includes prompt, "Board voted 8-3, not 9-2"
    assert_includes prompt, "sfgov.org/board-minutes"
    assert_includes prompt, "The bill passed in 2023"
  end

  test "omits fact-check section when no corrections provided" do
    builder = PostPromptBuilder.new(@bundle, fact_check_corrections: nil)
    prompt = builder.build

    refute_includes prompt, "VERIFIED FACTUAL CORRECTIONS"
  end

  test "omits fact-check section when corrections array is empty" do
    builder = PostPromptBuilder.new(@bundle, fact_check_corrections: [])
    prompt = builder.build

    refute_includes prompt, "VERIFIED FACTUAL CORRECTIONS"
  end

  test "fact-check corrections appear before user prompt" do
    corrections = [{ current: "old", corrected: "new", commentary: "Fix this" }]
    builder = PostPromptBuilder.new(@bundle, fact_check_corrections: corrections, user_prompt: "Make it shorter")
    prompt = builder.build

    corrections_pos = prompt.index("VERIFIED FACTUAL CORRECTIONS")
    user_prompt_pos = prompt.index("REVISION INSTRUCTIONS")

    assert corrections_pos, "Fact-check corrections should appear in prompt"
    assert user_prompt_pos, "User prompt should appear in prompt"
    assert corrections_pos < user_prompt_pos, "Fact-check corrections should appear BEFORE revision instructions"
  end

  # ─────────────────────────────────────────────────────────
  # format_revise_context
  # ─────────────────────────────────────────────────────────

  test "revise_context injects prior draft into prompt" do
    builder = PostPromptBuilder.new(@bundle, revise_context: {
      prior_title: "Original Title",
      prior_subtitle: "Original subtitle",
      prior_tldr: "Original TL;DR",
      prior_body: "## Original Body\n\nOriginal content here."
    })
    prompt = builder.build

    assert_includes prompt, "PRIOR DRAFT (REVISE MODE)"
    assert_includes prompt, "Original Title"
    assert_includes prompt, "Original subtitle"
    assert_includes prompt, "Original TL;DR"
    assert_includes prompt, "Original content here"
  end

  test "revise_context with feedback shows SURGICAL EDIT rules" do
    builder = PostPromptBuilder.new(@bundle,
      user_prompt: "Make it punchier",
      revise_context: {
        prior_title: "Title",
        prior_subtitle: "Sub",
        prior_tldr: "TLDR",
        prior_body: "Body text"
      })
    prompt = builder.build

    assert_includes prompt, "SURGICAL EDIT"
    assert_includes prompt, "address ONLY that feedback"
    assert_not_includes prompt, "QUALITY UPGRADE"
  end

  test "revise_context without feedback shows QUALITY UPGRADE rules" do
    builder = PostPromptBuilder.new(@bundle, revise_context: {
      prior_title: "Title",
      prior_subtitle: "Sub",
      prior_tldr: "TLDR",
      prior_body: "Body text"
    })
    prompt = builder.build

    assert_includes prompt, "QUALITY UPGRADE"
    assert_includes prompt, "sharpen every sentence"
    assert_not_includes prompt, "SURGICAL EDIT"
  end

  test "revise_context truncates body at 8000 words" do
    long_body = ("word " * 9000).strip
    builder = PostPromptBuilder.new(@bundle, revise_context: {
      prior_title: "Title",
      prior_subtitle: "Sub",
      prior_tldr: "TLDR",
      prior_body: long_body
    })
    prompt = builder.build

    assert_includes prompt, "Truncated at 8000 words"
  end

  test "revise_context appears before revision instructions in prompt" do
    builder = PostPromptBuilder.new(@bundle,
      user_prompt: "Make it better",
      revise_context: {
        prior_title: "Title",
        prior_subtitle: "Sub",
        prior_tldr: "TLDR",
        prior_body: "Body"
      })
    prompt = builder.build

    revise_pos = prompt.index("PRIOR DRAFT")
    revision_pos = prompt.index("REVISION INSTRUCTIONS")

    assert revise_pos, "PRIOR DRAFT should appear in prompt"
    assert revision_pos, "REVISION INSTRUCTIONS should appear in prompt"
    assert revise_pos < revision_pos, "PRIOR DRAFT should appear BEFORE REVISION INSTRUCTIONS"
  end

  test "no revise_context produces no prior draft section" do
    builder = PostPromptBuilder.new(@bundle)
    prompt = builder.build

    assert_not_includes prompt, "PRIOR DRAFT"
    assert_not_includes prompt, "REVISE MODE"
  end

  # ─────────────────────────────────────────────────────────────────────────
  # Per-newsroom prompt parameterization (Code F)
  # ─────────────────────────────────────────────────────────────────────────

  test "prompt names the GL outlet by default" do
    prompt = @builder.build
    assert_includes prompt, "Garry's List", "GL bundles should produce GL-flavored prompts"
  end

  test "prompt names the RA outlet when bundle is in the RA newsroom" do
    ra = Newsroom.find_by!(slug: "root-access")
    ra_root = ContentSource.create!(
      newsroom: ra,
      source_url: "https://x.com/ra/status/prompt-newsroom-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "RA test tweet",
      published_at: Time.current
    )
    ra_bundle = ContentBundle.create!(
      newsroom: ra,
      root_content_source: ra_root,
      bundle_type: :single,
      feed_eligible: true
    )
    ra_bundle.content_bundle_items.create!(content_source: ra_root, role: :root, position: 0)

    prompt = PostPromptBuilder.new(ra_bundle).build
    assert_includes prompt, "Root Access", "RA prompts should name Root Access"
    assert_not_includes prompt, "for Garry's List, a civic engagement platform for the Bay Area",
      "RA prompts must not carry GL-hardcoded copy"
  end

  test "prompt interpolates editorial_focus audience description" do
    ra = Newsroom.find_by!(slug: "root-access")
    audience = ra.editorial_focus["audience_description"]
    assert audience.present?, "RA seed must include audience_description"

    ra_root = ContentSource.create!(
      newsroom: ra,
      source_url: "https://x.com/ra/status/audience-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      published_at: Time.current
    )
    ra_bundle = ContentBundle.create!(
      newsroom: ra,
      root_content_source: ra_root,
      bundle_type: :single,
      feed_eligible: true
    )
    ra_bundle.content_bundle_items.create!(content_source: ra_root, role: :root, position: 0)

    prompt = PostPromptBuilder.new(ra_bundle).build
    assert_includes prompt, audience.split(/[;,]/).first.strip,
      "RA prompts should reference the seeded audience"
  end
end
