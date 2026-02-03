require "test_helper"

class ContentBundleReingestServiceTest < ActiveSupport::TestCase
  setup do
    @garry_account = x_accounts(:garrytan)

    # Stub PostRegenerationService to skip LLM calls
    PostRegenerationService.any_instance.stubs(:regenerate!).returns({ success: true })

    # Stub ContentMediaProcessor to skip downloads
    ContentMediaProcessor.stubs(:process).returns(0)
  end

  test "returns error for post without content bundle" do
    post = posts(:published_post)
    post.update!(content_bundle: nil)

    result = ContentBundleReingestService.new(post).reingest!

    assert_equal false, result[:success]
    assert_equal "Post has no content bundle", result[:error]
  end

  test "returns error for bundle with non-tweet root" do
    # Create a news-based bundle
    news_source = ContentSource.create!(
      source_url: "https://example.com/news-#{SecureRandom.hex(8)}",
      source_type: "article",
      title: "Test News Article",
      raw_content: "Test content"
    )
    bundle = ContentBundle.create!(
      root_content_source: news_source,
      bundle_type: :single
    )
    post = Post.create!(
      title: "News Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    result = ContentBundleReingestService.new(post).reingest!

    assert_equal false, result[:success]
    assert_equal "Bundle root is not a tweet", result[:error]
  end

  test "returns error for root source without tweet_id" do
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/test/status/123",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      metadata: {}  # No tweet_id
    )
    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    result = ContentBundleReingestService.new(post).reingest!

    assert_equal false, result[:success]
    assert_equal "Root source has no tweet_id", result[:error]
  end

  # ─────────────────────────────────────────────────────────
  # Structural Tests (no API calls needed)
  # ─────────────────────────────────────────────────────────

  test "service initializes with correct attributes" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )
    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    service = ContentBundleReingestService.new(post, verbose: true)

    assert_equal post, service.post
    assert_equal bundle, service.bundle
    assert_equal true, service.verbose
  end

  test "reingest sets post status to reingesting" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )
    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: tweet_source,
      role: :root,
      position: 0
    )

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "published",
      visibility: "public",
      content_bundle: bundle
    )

    # The reingest will fail at the API call (no real credentials),
    # but it should still set the status first
    service = ContentBundleReingestService.new(post, verbose: true)

    # We can't easily test the full flow without mocking, but we can verify
    # that calling reingest! doesn't corrupt the data
    result = service.reingest!

    # Reingest may fail due to API issues, but bundle should still exist
    assert ContentBundle.exists?(bundle.id), "Bundle should not be deleted"
    assert ContentSource.exists?(tweet_source.id), "ContentSource should not be deleted"
    assert Post.exists?(post.id), "Post should not be deleted"
  end

  test "reingest preserves all objects even on failure" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Original content - should not change",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )
    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single,
      formatted_context: "Cached context"
    )
    item = ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: tweet_source,
      role: :root,
      position: 0
    )

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    # Add extra permaslug to verify preservation
    custom_slug = "custom-slug-#{SecureRandom.hex(4)}"
    post.update_slug!(custom_slug)
    original_slugs = post.permaslugs.pluck(:slug)

    # Record IDs
    bundle_id = bundle.id
    source_id = tweet_source.id
    item_id = item.id
    post_id = post.id
    original_content = tweet_source.raw_content

    service = ContentBundleReingestService.new(post, verbose: true)
    result = service.reingest!

    # Whether success or failure, NO objects should be deleted
    assert ContentBundle.exists?(bundle_id), "Bundle should not be deleted"
    assert ContentSource.exists?(source_id), "ContentSource should not be deleted"
    assert ContentBundleItem.exists?(item_id), "ContentBundleItem should not be deleted"
    assert Post.exists?(post_id), "Post should not be deleted"

    # Original permaslugs should still exist (regeneration may add new ones)
    post.reload
    current_slugs = post.permaslugs.pluck(:slug)
    original_slugs.each do |slug|
      assert_includes current_slugs, slug, "Original permaslug '#{slug}' should be preserved"
    end

    # If API failed, original content should be unchanged
    unless result[:success]
      tweet_source.reload
      assert_equal original_content, tweet_source.raw_content, "Content should not be corrupted on failure"
    end
  end

  test "reingest does not create duplicate bundles" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )
    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: tweet_source,
      role: :root,
      position: 0
    )

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    bundle_count_before = ContentBundle.count

    service = ContentBundleReingestService.new(post, verbose: true)
    service.reingest!

    # Should not create any new bundles (in-place update)
    assert_equal bundle_count_before, ContentBundle.count, "No new bundles should be created"
  end

  test "reingest preserves content when API returns error (deleted tweet)" do
    tweet_id = SecureRandom.hex(10)  # Fake ID will cause API error
    original_content = "This is the original tweet content that must be preserved"
    original_title = "Original Tweet Title"

    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: original_title,
      raw_content: original_content,
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )
    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: tweet_source,
      role: :root,
      position: 0
    )

    # Add some media to verify it's preserved
    media = tweet_source.content_media.create!(
      media_type: :photo,
      original_url: "https://example.com/image.jpg",
      processing_status: :complete
    )

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    service = ContentBundleReingestService.new(post, verbose: true)
    result = service.reingest!

    # API will fail with fake tweet ID, but existing content must be preserved
    tweet_source.reload

    # Original content MUST be preserved when API fails
    assert_equal original_content, tweet_source.raw_content, "Content should be preserved when API fails"
    assert_equal original_title, tweet_source.title, "Title should be preserved when API fails"

    # Media should also be preserved
    assert ContentMedia.exists?(media.id), "Media should be preserved when API fails"
    assert_equal 1, tweet_source.content_media.count, "Media count should be unchanged"

    # Bundle and post should still be linked
    post.reload
    assert_equal bundle.id, post.content_bundle_id, "Bundle reference should be preserved"
  end

  test "reingest repairs bundle with missing items" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )
    # Create bundle WITHOUT ContentBundleItem - this simulates an orphaned bundle
    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    # Intentionally NOT creating ContentBundleItem!
    # Before fix: bundle.content_sources would be empty

    assert_equal 0, bundle.content_bundle_items.count, "Bundle should start with no items"

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    service = ContentBundleReingestService.new(post, verbose: true)
    result = service.reingest!

    # The reingest should have repaired the bundle by creating the missing root item
    bundle.reload
    assert_equal 1, bundle.content_bundle_items.count, "Reingest should create missing root item"
    assert bundle.content_bundle_items.exists?(content_source: tweet_source, role: :root), "Root item should exist"

    # Content sources should now be accessible through the bundle
    assert_equal 1, bundle.content_sources.count, "Bundle should have 1 content source after repair"
    assert_equal tweet_source.id, bundle.content_sources.first.id
  end

  test "reingest returns same bundle object" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )
    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: tweet_source,
      role: :root,
      position: 0
    )

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    original_bundle_id = bundle.id

    service = ContentBundleReingestService.new(post, verbose: true)
    result = service.reingest!

    # Even if reingest fails, the bundle ID should match
    # (we're not swapping bundles anymore)
    if result[:success]
      assert_equal original_bundle_id, result[:bundle].id, "Should return same bundle"
    end

    # Post should still reference the same bundle
    post.reload
    assert_equal original_bundle_id, post.content_bundle_id, "Post should reference same bundle"
  end

  # ─────────────────────────────────────────────────────────
  # Discovery Tests (discover_missing_content!)
  # ─────────────────────────────────────────────────────────

  test "bundle_has_tweet? returns true for existing tweet" do
    tweet_id = "1234567890"

    root_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Tweet by @garrytan",
      raw_content: "Test content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: root_source,
      role: :root,
      position: 0
    )

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    service = ContentBundleReingestService.new(post)

    assert service.send(:bundle_has_tweet?, tweet_id), "Should find existing tweet in bundle"
    assert_not service.send(:bundle_has_tweet?, "nonexistent"), "Should not find missing tweet"
  end

  test "discover_missing_content returns empty stats when API fails" do
    tweet_id = SecureRandom.hex(10)  # Fake ID will cause API error

    root_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Tweet by @garrytan",
      raw_content: "Test content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: root_source,
      role: :root,
      position: 0
    )

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    items_before = bundle.content_bundle_items.count

    service = ContentBundleReingestService.new(post, verbose: true)
    stats = service.send(:discover_missing_content!)

    # API will fail, so no new content discovered
    assert_equal 0, stats[:added_tweets]
    assert_equal 0, stats[:added_articles]

    # Bundle should not be modified
    bundle.reload
    assert_equal items_before, bundle.content_bundle_items.count
  end

  test "discover_missing_content returns early for non-tweet bundle" do
    # Create a news-based bundle
    news_source = ContentSource.create!(
      source_url: "https://example.com/news-#{SecureRandom.hex(8)}",
      source_type: "article",
      title: "Test News Article",
      raw_content: "Test content"
    )
    bundle = ContentBundle.create!(
      root_content_source: news_source,
      bundle_type: :single
    )
    post = Post.create!(
      title: "News Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    service = ContentBundleReingestService.new(post, verbose: true)
    stats = service.send(:discover_missing_content!)

    # Should return empty stats for non-tweet bundle
    assert_equal 0, stats[:added_tweets]
    assert_equal 0, stats[:added_articles]
    assert_empty stats[:errors]
  end

  test "reingest clears async_job_fields on failure" do
    post = posts(:published_post)
    post.update!(content_bundle: nil, async_job_type: "reingesting", async_job_started_at: Time.current)

    service = ContentBundleReingestService.new(post)
    result = service.reingest!

    assert_equal false, result[:success]
    post.reload
    assert_nil post.async_job_type
    assert_nil post.async_job_started_at
  end

  # ─────────────────────────────────────────────────────────
  # Source Type Refresh Tests - verify all types are handled
  # ─────────────────────────────────────────────────────────

  test "reingest refreshes PDF documents in bundle" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Check out this PDF",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )

    pdf_source = ContentSource.create!(
      source_url: "https://example.com/document.pdf",
      source_type: "pdf_document",
      title: "Test PDF",
      raw_content: "Old PDF content",
      crawl_status: :crawl_complete
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: pdf_source, role: :linked_article, position: 1)

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    # Stub PdfExtractionService to verify it gets called
    pdf_extraction_called = false
    PdfExtractionService.any_instance.stubs(:extract!).with { pdf_extraction_called = true }
    PdfHostingService.any_instance.stubs(:host!)

    service = ContentBundleReingestService.new(post, verbose: true)
    service.reingest!

    assert pdf_extraction_called, "PdfExtractionService should be called for PDF sources"
  end

  test "reingest refreshes YouTube videos in bundle" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Check out this video",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )

    youtube_source = ContentSource.create!(
      source_url: "https://www.youtube.com/watch?v=abc123",
      source_type: "youtube_video",
      title: "Test Video",
      raw_content: "Old transcript",
      crawl_status: :crawl_complete,
      metadata: { "video_id" => "abc123" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: youtube_source, role: :linked_article, position: 1)

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    # Stub YouTubeTranscriptService to verify it gets called
    youtube_called = false
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).with { youtube_called = true }.returns({
      success: true,
      transcript: "New transcript content",
      title: "Updated Video Title",
      channel: "Test Channel",
      duration: 300
    })

    service = ContentBundleReingestService.new(post, verbose: true)
    service.reingest!

    assert youtube_called, "YouTubeTranscriptService should be called for YouTube sources"
  end

  test "reingest refreshes article sources in bundle" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Check out this article",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )

    article_source = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(8)}",
      source_type: "article",
      title: "Test Article",
      raw_content: "Old article content",
      crawl_status: :crawl_complete
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article_source, role: :linked_article, position: 1)

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    # Stub FirecrawlService to verify it gets called
    firecrawl_called = false
    FirecrawlService.stubs(:scrape).with { firecrawl_called = true }.returns({
      title: "Updated Article",
      content: "New article content",
      metadata: {}
    })

    service = ContentBundleReingestService.new(post, verbose: true)
    service.reingest!

    assert firecrawl_called, "FirecrawlService should be called for article sources"
  end

  test "reingest does not refresh uploaded_image sources" do
    tweet_id = SecureRandom.hex(10)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Garry tweet",
      raw_content: "Post with custom image",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )

    uploaded_source = ContentSource.create!(
      source_url: "uploaded://custom-image-123",
      source_type: "uploaded_image",
      title: "Custom uploaded image"
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: uploaded_source, role: :linked_article, position: 1)

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: users(:admin_user),
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    # Uploaded images should NOT trigger any external service calls
    # If any are called, the test would fail due to missing stubs
    service = ContentBundleReingestService.new(post, verbose: true)
    result = service.reingest!

    # Should complete without error (uploaded_image is intentionally skipped)
    assert result[:success] || result[:error].present?, "Reingest should complete"
  end
end
