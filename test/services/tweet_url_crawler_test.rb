require "test_helper"

class TweetUrlCrawlerTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
    @newsroom = Newsroom.find_by!(slug: "garrys-list")
    @crawler = TweetUrlCrawler.new(x_account: @x_account, newsroom: @newsroom, verbose: false)
    @tweet = content_sources(:garry_housing_thread)
  end

  test "initializes with x_account" do
    crawler = TweetUrlCrawler.new(x_account: @x_account, newsroom: @newsroom)
    assert_kind_of TweetUrlCrawler, crawler
  end

  test "initializes with verbose flag" do
    crawler = TweetUrlCrawler.new(x_account: @x_account, newsroom: @newsroom, verbose: true)
    assert_kind_of TweetUrlCrawler, crawler
  end

  test "raises ArgumentError when newsroom is missing" do
    assert_raises(ArgumentError) { TweetUrlCrawler.new(x_account: @x_account, newsroom: nil) }
  end

  # determine_source_type tests
  test "determine_source_type returns article for substack URLs" do
    result = @crawler.determine_source_type("https://example.substack.com/p/article")
    assert_equal :article, result
  end

  test "determine_source_type returns article for SF Standard" do
    result = @crawler.determine_source_type("https://sfstandard.com/article")
    assert_equal :article, result
  end

  test "determine_source_type returns article for SF Examiner" do
    result = @crawler.determine_source_type("https://sfexaminer.com/article")
    assert_equal :article, result
  end

  test "determine_source_type returns article for SF Chronicle" do
    result = @crawler.determine_source_type("https://sfchronicle.com/article")
    assert_equal :article, result
  end

  test "determine_source_type returns article for Mission Local" do
    result = @crawler.determine_source_type("https://missionlocal.org/article")
    assert_equal :article, result
  end

  test "determine_source_type returns article for other URLs" do
    # External URLs should default to :article, not :blog_post
    # :blog_post is reserved for our own garryslist.org posts
    result = @crawler.determine_source_type("https://example.com/article")
    assert_equal :article, result
  end

  test "determine_source_type handles invalid URLs" do
    result = @crawler.determine_source_type("not a valid url")
    assert_equal :article, result
  end

  test "determine_source_type handles empty URLs" do
    result = @crawler.determine_source_type("")
    assert_equal :article, result
  end

  test "determine_source_type handles nil URLs" do
    result = @crawler.determine_source_type(nil)
    assert_equal :article, result
  end

  # Social media URL detection
  test "determine_source_type returns instagram_post for Instagram URLs" do
    assert_equal :instagram_post, @crawler.determine_source_type("https://www.instagram.com/p/CxR7pNbO3Kw/")
    assert_equal :instagram_post, @crawler.determine_source_type("https://instagram.com/reel/DAk3pQ1O7Lm/")
  end

  test "determine_source_type returns tiktok_video for TikTok URLs" do
    assert_equal :tiktok_video, @crawler.determine_source_type("https://www.tiktok.com/@garrytan/video/7312345678901234567")
    assert_equal :tiktok_video, @crawler.determine_source_type("https://vm.tiktok.com/ZMrY8Kn3X")
  end

  test "determine_source_type returns threads_post for Threads URLs" do
    assert_equal :threads_post, @crawler.determine_source_type("https://www.threads.net/@garrytan/post/CxR7pNbO3Kw")
    assert_equal :threads_post, @crawler.determine_source_type("https://threads.net/t/CxR7pNbO3Kw")
  end

  # No-content guard for social media
  test "crawl_linked_url allows social media sources with no raw_content" do
    url = "https://www.instagram.com/p/TestNoContent123/"

    # Save the original method (may be Mocha-stubbed) so we can restore after test.
    # define_singleton_method leaks across tests if not cleaned up.
    original_fetch = UrlContentFetcher.method(:fetch)
    UrlContentFetcher.unstub(:fetch)
    UrlContentFetcher.define_singleton_method(:fetch) do |fetch_url, source: nil, verbose: false, newsroom: nil|
      source.update!(
        source_type: :instagram_post,
        crawl_status: "crawl_complete",
        raw_content: nil,
        title: "Instagram post",
        last_fetched_at: Time.current,
        metadata: { "platform" => "instagram", "auth_error" => "Token expired" }
      )
      source
    end

    # Stub post-processing services
    ContentMediaProcessor.stubs(:process)
    AffinityScoreAgent.any_instance.stubs(:score!)

    result = @crawler.crawl_linked_url(url, @tweet)

    # Should NOT return nil — social media with no content is allowed
    assert_not_nil result
    assert_equal "instagram_post", result.source_type
    assert_equal "crawl_complete", result.crawl_status
  ensure
    UrlContentFetcher.define_singleton_method(:fetch, original_fetch)
  end

  # RecordNotUnique dedup for TikTok short URL resolution
  test "crawl_linked_url deduplicates when short URL resolves to existing canonical source" do
    canonical_url = "https://tiktok.com/@user/video/7312345678901234567"
    short_url = "https://vm.tiktok.com/ZMrTestDup"

    # Pre-create the canonical source (already ingested from another path)
    existing = ContentSource.create!(
      source_url: canonical_url,
      source_type: :tiktok_video,
      crawl_status: :crawl_complete,
      title: "Existing TikTok",
      raw_content: "existing content"
    )

    # Stub UrlContentFetcher.fetch to raise RecordNotUnique (simulating the
    # canonical URL collision that happens when fetch_social_media tries to
    # update the placeholder source_url to the already-existing canonical URL)
    original_fetch = UrlContentFetcher.method(:fetch)
    UrlContentFetcher.unstub(:fetch)
    UrlContentFetcher.define_singleton_method(:fetch) do |_url, source: nil, verbose: false, newsroom: nil|
      raise ActiveRecord::RecordNotUnique, "Duplicate entry '#{canonical_url}'"
    end

    # Stub short URL resolution (avoids HTTP) to return the canonical URL
    TiktokUrlDetector.stubs(:resolve_short_url).with(short_url).returns(canonical_url)

    result = @crawler.crawl_linked_url(short_url, @tweet)

    assert_equal existing, result
    # Placeholder source should be cleaned up
    assert_not ContentSource.exists?(source_url: short_url)
  ensure
    UrlContentFetcher.define_singleton_method(:fetch, original_fetch)
  end

  # crawl_linked_url tests - existing source behavior
  test "crawl_linked_url returns existing source if URL already crawled" do
    existing = ContentSource.create!(
      source_url: "https://example.com/existing-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      title: "Existing Article",
      raw_content: "Content"
    )

    result = @crawler.crawl_linked_url(existing.source_url, @tweet)

    assert_equal existing, result
  end

  test "crawl_linked_url handles new URLs gracefully" do
    # Use a URL that doesn't exist in the database
    # This may hit Firecrawl if configured, or fail gracefully if not
    new_url = "https://nonexistent-domain-#{SecureRandom.hex(8)}.invalid/article"

    result = @crawler.crawl_linked_url(new_url, @tweet)

    # Should either return nil (error) or a ContentSource (success)
    assert result.nil? || result.is_a?(ContentSource)
  end

  test "crawl_linked_url logs errors for invalid URLs" do
    # Unstub Firecrawl to test real error handling
    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).raises(FirecrawlService::Error.new("Invalid URL"))

    invalid_url = "not-a-valid-url"
    result = @crawler.crawl_linked_url(invalid_url, @tweet)

    # Should handle gracefully and return nil
    assert_nil result
  end

  # crawl_all tests - URL deduplication
  test "crawl_all deduplicates URLs and returns correct count" do
    url_a = "https://example.com/crawl-all-a-#{SecureRandom.hex(4)}"
    url_b = "https://example.com/crawl-all-b-#{SecureRandom.hex(4)}"

    # Create existing sources so we don't hit Firecrawl
    source_a = ContentSource.create!(
      source_url: url_a,
      source_type: :blog_post,
      title: "Article A",
      raw_content: "Content A"
    )
    source_b = ContentSource.create!(
      source_url: url_b,
      source_type: :blog_post,
      title: "Article B",
      raw_content: "Content B"
    )

    urls = [
      { url: url_a, tweet_source: @tweet },
      { url: url_a, tweet_source: @tweet }, # duplicate - should be skipped
      { url: url_b, tweet_source: @tweet }
    ]

    # Track which URLs were actually processed
    processed_urls = []
    original_method = @crawler.method(:crawl_linked_url)

    @crawler.define_singleton_method(:crawl_linked_url) do |url, tweet_source|
      processed_urls << url
      original_method.call(url, tweet_source)
    end

    @crawler.crawl_all(urls, @tweet)

    # Should only process 2 unique URLs, not 3
    assert_equal 2, processed_urls.length
    assert_includes processed_urls, url_a
    assert_includes processed_urls, url_b
  end

  test "crawl_all handles empty URL list" do
    result = @crawler.crawl_all([], @tweet)
    # Should complete without error - each on empty array returns []
    assert_equal [], result
  end
end
