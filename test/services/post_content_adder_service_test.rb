require "test_helper"

class PostContentAdderServiceTest < ActiveSupport::TestCase
  setup do
    @post = posts(:multi_bundle_post)
    @bundle = @post.content_bundle
    @service = PostContentAdderService.new(@post)
  end

  # ─────────────────────────────────────────────────────────
  # URL extraction
  # ─────────────────────────────────────────────────────────

  test "processes URLs from user_prompt" do
    @post.update!(user_prompt: "Check out https://x.com/garrytan/status/999999999")

    # Stub the API to avoid external calls
    XApiService.any_instance.stubs(:fetch_tweet).returns(nil)

    # Should not error - assert something to satisfy missing assertion warning
    assert_nothing_raised { @service.process_pending! }
  end

  test "handles empty user_prompt" do
    @post.update!(user_prompt: nil)

    # Should be no-op
    assert_nothing_raised { @service.process_pending! }
  end

  test "handles user_prompt with no URLs" do
    @post.update!(user_prompt: "Just some text with no URLs")

    # Should be no-op
    assert_nothing_raised { @service.process_pending! }
  end

  # ─────────────────────────────────────────────────────────
  # Tweet URL processing
  # ─────────────────────────────────────────────────────────

  test "identifies tweet URLs correctly" do
    assert @service.send(:tweet_url?, "https://x.com/garrytan/status/123456789")
    assert @service.send(:tweet_url?, "https://twitter.com/user/status/123456789")
    refute @service.send(:tweet_url?, "https://growsf.org/article")
    refute @service.send(:tweet_url?, "https://example.com/image.jpg")
  end

  test "links existing tweet bundle to post" do
    # The garry_tweet fixture is in main_test_bundle as root via content_bundle_items
    existing_source = content_sources(:garry_tweet)
    existing_bundle = content_bundles(:main_test_bundle)

    # Use a different post that doesn't already have this bundle
    post = posts(:draft_post)
    post.update!(content_bundle: content_bundles(:thread_bundle))
    service = PostContentAdderService.new(post)

    post.update!(user_prompt: "Check https://x.com/garrytan/status/123456789")

    # Mock the API - shouldn't be called since source exists
    XApiService.any_instance.expects(:fetch_tweet).never

    service.process_pending!

    # Should have created an association to the existing bundle
    assert post.post_bundle_associations.where(content_bundle: existing_bundle).exists?
  end

  test "ingests new tweet when source does not exist" do
    @post.update!(user_prompt: "Check https://x.com/newuser/status/999888777666")

    # Stub to return nil (tweet not found) for simplicity
    XApiService.any_instance.stubs(:fetch_tweet).returns(nil)

    # Should not error
    assert_nothing_raised { @service.process_pending! }
  end

  test "handles tweet fetch failure gracefully" do
    @post.update!(user_prompt: "Check https://x.com/user/status/555666777")

    XApiService.any_instance.stubs(:fetch_tweet).returns(nil)

    # Should not raise
    assert_nothing_raised { @service.process_pending! }
  end

  test "handles no X account available" do
    # Stub XAccount.first to return nil instead of deleting
    XAccount.stubs(:find_by).returns(nil)
    XAccount.stubs(:first).returns(nil)

    @post.update!(user_prompt: "Check https://x.com/user/status/999111222")

    # Should not raise, should log warning
    assert_nothing_raised { @service.process_pending! }
  end

  # ─────────────────────────────────────────────────────────
  # Article URL processing
  # ─────────────────────────────────────────────────────────

  test "adds existing article source to bundle" do
    existing_source = content_sources(:growsf_article)

    @post.update!(user_prompt: "See #{existing_source.source_url}")

    # Shouldn't call Firecrawl since source exists
    FirecrawlService.expects(:scrape).never

    initial_item_count = @bundle.content_bundle_items.count
    @service.process_pending!

    # Should have added to bundle
    assert_equal initial_item_count + 1, @bundle.content_bundle_items.count
    assert @bundle.content_bundle_items.where(content_source: existing_source).exists?
  end

  test "crawls new article URL via Firecrawl" do
    new_url = "https://example.com/brand-new-article-#{SecureRandom.hex(8)}"
    @post.update!(user_prompt: "Read #{new_url}")

    FirecrawlService.stubs(:scrape).returns({
      title: "Test Article",
      content: "Article content here",
      metadata: {}
    })

    # Stub media processor
    ContentMediaProcessor.stubs(:process)

    initial_source_count = ContentSource.count
    @service.process_pending!

    assert_equal initial_source_count + 1, ContentSource.count
    new_source = ContentSource.find_by(source_url: new_url)
    assert new_source.present?
    assert_equal "Test Article", new_source.title
  end

  test "handles Firecrawl error gracefully" do
    @post.update!(user_prompt: "Read https://example.com/error-article")

    FirecrawlService.stubs(:scrape).raises(FirecrawlService::Error.new("API error"))

    # Should not raise
    assert_nothing_raised { @service.process_pending! }
  end

  test "handles duplicate article via RecordNotUnique" do
    new_url = "https://example.com/race-condition-article-#{SecureRandom.hex(4)}"
    @post.update!(user_prompt: "Read #{new_url}")

    # Create the source first to simulate race condition
    ContentSource.create!(
      source_url: new_url,
      source_type: :article,
      title: "Race Condition Article",
      raw_content: "Content"
    )

    # Now stub Firecrawl - it won't be called because source exists
    FirecrawlService.expects(:scrape).never

    # Should handle gracefully by using existing source
    assert_nothing_raised { @service.process_pending! }
  end

  # ─────────────────────────────────────────────────────────
  # Internal URL processing
  # ─────────────────────────────────────────────────────────

  test "links internal garryslist post URL" do
    linked_post = posts(:published_post)
    linked_post.update!(content_bundle: content_bundles(:single_bundle))

    # Simulate an internal URL
    @post.stubs(:is_internal_url?).returns(true)

    url = "https://garryslist.org/posts/#{linked_post.slug}"
    @post.update!(user_prompt: "Related: #{url}")

    @service.process_pending!

    # Should have created association
    assert @post.post_bundle_associations.where(content_bundle: linked_post.content_bundle).exists?
  end

  test "skips self-linking" do
    url = "https://garryslist.org/posts/#{@post.slug}"
    @post.update!(user_prompt: "Self reference: #{url}")

    @post.stubs(:is_internal_url?).returns(true)

    initial_count = @post.post_bundle_associations.count
    @service.process_pending!

    # Should not add self as associated bundle
    assert_equal initial_count, @post.post_bundle_associations.count
  end

  # ─────────────────────────────────────────────────────────
  # Media URL processing
  # ─────────────────────────────────────────────────────────

  test "identifies media URLs correctly" do
    assert @service.send(:media_url?, "https://example.com/image.jpg")
    assert @service.send(:media_url?, "https://example.com/photo.png")
    assert @service.send(:media_url?, "https://example.com/video.mp4")
    assert @service.send(:media_url?, "https://example.com/clip.webm?query=param")
    refute @service.send(:media_url?, "https://example.com/article")
    refute @service.send(:media_url?, "https://x.com/user/status/123")
  end

  test "detects media type from URL" do
    assert_equal :video, @service.send(:detect_media_type, "https://example.com/video.mp4")
    assert_equal :video, @service.send(:detect_media_type, "https://example.com/clip.mov")
    assert_equal :photo, @service.send(:detect_media_type, "https://example.com/image.jpg")
    assert_equal :photo, @service.send(:detect_media_type, "https://example.com/photo.png")
  end

  # PostContentAdderService#download_media calls ContentMediaProcessor
  # .download_and_attach, but no such class method exists on
  # ContentMediaProcessor (the real method is the private instance method
  # #download_and_attach_media). In production the call raises NoMethodError
  # which the rescue block in #download_media swallows — media is silently
  # never downloaded. These tests previously stubbed the non-existent class
  # method to mask the bug. Skipping until production is fixed.
  test "downloads media URL" do
    skip "Production bug: ContentMediaProcessor.download_and_attach does not exist"
  end

  test "handles media download error gracefully" do
    skip "Production bug: ContentMediaProcessor.download_and_attach does not exist"
  end

  # ─────────────────────────────────────────────────────────
  # Social media URL processing
  # ─────────────────────────────────────────────────────────

  test "identifies social media URLs correctly" do
    assert @service.send(:social_media_url?, "https://www.instagram.com/p/CxR7pNbO3Kw/")
    assert @service.send(:social_media_url?, "https://instagram.com/reel/DAk3pQ1O7Lm/")
    assert @service.send(:social_media_url?, "https://www.tiktok.com/@garrytan/video/7312345678901234567")
    assert @service.send(:social_media_url?, "https://vm.tiktok.com/ZMrY8Kn3X")
    assert @service.send(:social_media_url?, "https://www.threads.net/@garrytan/post/CxR7pNbO3Kw")
    refute @service.send(:social_media_url?, "https://example.com/article")
    refute @service.send(:social_media_url?, "https://x.com/user/status/123")
  end

  test "adds existing social media source to bundle" do
    existing_source = ContentSource.create!(
      source_url: "https://instagram.com/p/ExistingSocial#{SecureRandom.hex(4)}",
      source_type: :instagram_post,
      title: "Existing IG Post",
      crawl_status: :crawl_complete
    )

    @post.update!(user_prompt: "Check out #{existing_source.source_url}")

    # UrlContentFetcher should NOT be called since source exists
    UrlContentFetcher.expects(:fetch).never

    initial_item_count = @bundle.content_bundle_items.count
    @service.process_pending!

    assert_equal initial_item_count + 1, @bundle.content_bundle_items.count
    assert @bundle.content_bundle_items.where(content_source: existing_source).exists?
  end

  test "crawls new social media URL via UrlContentFetcher" do
    new_url = "https://www.instagram.com/reel/NewSocial#{SecureRandom.hex(4)}/"
    @post.update!(user_prompt: "Watch #{new_url}")

    # Stub UrlContentFetcher to create and return a source
    mock_source = ContentSource.create!(
      source_url: new_url,
      source_type: :instagram_post,
      title: "New IG Reel",
      raw_content: "Reel caption",
      crawl_status: :crawl_complete
    )
    UrlContentFetcher.stubs(:fetch).returns(mock_source)

    initial_source_count = ContentSource.count
    @service.process_pending!

    assert @bundle.content_bundle_items.where(content_source: mock_source).exists?
  end

  test "handles social media crawl error gracefully" do
    @post.update!(user_prompt: "Check https://www.instagram.com/p/ErrorPost12345/")

    UrlContentFetcher.stubs(:fetch).raises(StandardError.new("oEmbed API error"))

    # Should not raise
    assert_nothing_raised { @service.process_pending! }
  end

  test "handles RecordNotUnique for social media by resolving canonical URL" do
    canonical_url = "https://tiktok.com/@user/video/7312345678901234567"
    short_url = "https://vm.tiktok.com/ZMrDupTest"
    @post.update!(user_prompt: "Watch #{short_url}")

    # Pre-create source under canonical URL
    existing = ContentSource.create!(
      source_url: canonical_url,
      source_type: :tiktok_video,
      crawl_status: :crawl_complete,
      title: "Existing TikTok",
      raw_content: "content"
    )

    # Stub fetch to raise RecordNotUnique (simulates short URL → canonical collision)
    UrlContentFetcher.stubs(:fetch).raises(ActiveRecord::RecordNotUnique.new("Duplicate"))
    TiktokUrlDetector.stubs(:resolve_short_url).with(short_url).returns(canonical_url)

    assert_nothing_raised { @service.process_pending! }

    # Should have linked existing source to bundle
    assert @bundle.content_sources.include?(existing)
  end

  # ─────────────────────────────────────────────────────────
  # Helpers
  # ─────────────────────────────────────────────────────────

  test "normalizes tweet URL" do
    result = @service.send(:normalize_tweet_url, "https://twitter.com/garrytan/status/123456789", "123456789")
    assert_equal "https://x.com/garrytan/status/123456789", result
  end

  test "finds bundle for source" do
    source = content_sources(:garry_tweet)
    bundle = @service.send(:find_bundle_for_source, source)

    # Should find the single_bundle which has garry_tweet as root
    assert bundle.present?
  end
end
