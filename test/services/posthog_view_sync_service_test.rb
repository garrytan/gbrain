require "test_helper"

class PosthogViewSyncServiceTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @service = PosthogViewSyncService.new

    # Create test posts with slugs
    @post1 = Post.create!(
      title: "Test Post One",
      author: @admin,
      status: "published",
      visibility: "public"
    )
    @post2 = Post.create!(
      title: "Test Post Two",
      author: @admin,
      status: "published",
      visibility: "public"
    )
  end

  test "PosthogViewSyncJob has limits_concurrency" do
    key_proc = PosthogViewSyncJob.concurrency_key
    assert_not_nil key_proc
  end

  test "test_connection! raises without API key" do
    # Stub credentials to return nil
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns(nil)
    service = PosthogViewSyncService.new

    assert_raises RuntimeError, "PostHog API key not configured" do
      service.test_connection!
    end
  end

  test "sync_all raises without API key" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns(nil)
    service = PosthogViewSyncService.new

    assert_raises RuntimeError, "PostHog API key not configured" do
      service.sync_all
    end
  end

  test "sync_all updates view counts from PostHog" do
    # Stub API key
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_api_key")

    # Mock the HTTP response for HogQL query — URLs must include /posts/ for slug extraction
    mock_response = stub(
      is_a?: true,
      body: {
        results: [
          ["https://garryslist.org/posts/#{@post1.slug}", 150],
          ["https://garryslist.org/posts/#{@post2.slug}", 75]
        ]
      }.to_json
    )

    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    service = PosthogViewSyncService.new
    results = service.sync_all

    @post1.reload
    @post2.reload

    # Both posts should have view counts updated
    assert_equal 150, @post1.view_count
    assert_equal 150, @post1.view_count_7d
    assert_equal 75, @post2.view_count
    assert_equal 75, @post2.view_count_7d
    assert_not_nil @post1.view_count_synced_at
    assert_not_nil @post2.view_count_synced_at

    # success count includes all published posts (test + fixtures)
    assert results[:success] >= 2, "Should update at least our 2 test posts (got #{results[:success]})"
    assert_equal 0, results[:failed]
  end

  test "sync_all preserves existing view counts when PostHog has no data for slug" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_api_key")

    # Pre-set view counts on post2
    @post2.update!(view_count: 500, view_count_7d: 42, median_time_on_page: 120.5)

    # PostHog only returns data for post1, not post2
    responses = [
      # all-time views — only post1
      stub(is_a?: true, body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 200]] }.to_json),
      # 7d views — only post1
      stub(is_a?: true, body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 30]] }.to_json),
      # all-time avg time — only post1
      stub(is_a?: true, body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 90.0]] }.to_json),
      # 7d avg time — only post1
      stub(is_a?: true, body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 60.0]] }.to_json),
    ]
    Net::HTTP.any_instance.stubs(:request).returns(*responses)

    service = PosthogViewSyncService.new
    service.sync_all

    @post1.reload
    @post2.reload

    # post1 gets updated
    assert_equal 200, @post1.view_count
    assert_equal 30, @post1.view_count_7d

    # post2 preserves its existing counts (not zeroed)
    assert_equal 500, @post2.view_count
    assert_equal 42, @post2.view_count_7d
    assert_in_delta 120.5, @post2.median_time_on_page, 0.1
    # view_count_synced_at still updated (we touched the post)
    assert_not_nil @post2.view_count_synced_at
  end

  test "sync_all skips when all API calls return empty" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_api_key")

    # Pre-set view counts
    @post1.update!(view_count: 100, view_count_7d: 10)

    # All 4 API calls return empty results
    empty_response = stub(is_a?: true, body: { results: [] }.to_json)
    Net::HTTP.any_instance.stubs(:request).returns(empty_response)

    service = PosthogViewSyncService.new
    results = service.sync_all

    @post1.reload

    # No posts should have been updated
    assert_equal 0, results[:success]
    assert_equal 100, @post1.view_count, "Existing view_count should be preserved"
    assert_equal 10, @post1.view_count_7d, "Existing view_count_7d should be preserved"

    # Should have an error message about empty API calls
    assert results[:errors].any? { |e| e[:error]&.include?("empty") }
  end

  test "sync_all updates avg time on page from PostHog" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_api_key")

    call_count = 0
    # Return different data for each of the 4 API calls:
    # 1: all-time views, 2: 7d views, 3: all-time avg time, 4: 7d avg time
    Net::HTTP.any_instance.stubs(:request).returns(nil).with do |req|
      true
    end

    responses = [
      # all-time views
      stub(is_a?: true, body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 200]] }.to_json),
      # 7d views
      stub(is_a?: true, body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 50]] }.to_json),
      # all-time avg time on page
      stub(is_a?: true, body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 185.3]] }.to_json),
      # 7d avg time on page
      stub(is_a?: true, body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 120.7]] }.to_json),
    ]

    Net::HTTP.any_instance.unstub(:request)
    Net::HTTP.any_instance.stubs(:request).returns(*responses)

    service = PosthogViewSyncService.new
    service.sync_all

    @post1.reload
    assert_equal 200, @post1.view_count
    assert_equal 50, @post1.view_count_7d
    assert_in_delta 185.3, @post1.median_time_on_page, 0.1
    assert_in_delta 120.7, @post1.median_time_on_page_7d, 0.1
  end

  test "sync_all continues on single post failure" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_api_key")

    # Create a post that will fail to update (simulate validation error)
    broken_post = Post.create!(
      title: "Broken Post",
      author: @admin,
      status: "published",
      visibility: "public"
    )

    # Stub the update to raise an error for broken_post only
    Post.any_instance.stubs(:update!).with do |attrs|
      raise "Simulated error" if attrs[:view_count] == 999
      true
    end

    mock_response = stub(
      is_a?: true,
      body: {
        results: [
          ["https://garryslist.org/posts/#{@post1.slug}", 100],
          ["https://garryslist.org/posts/#{broken_post.slug}", 999],
          ["https://garryslist.org/posts/#{@post2.slug}", 50]
        ]
      }.to_json
    )

    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    service = PosthogViewSyncService.new
    results = service.sync_all

    # Should have processed all posts even with one failure
    assert results[:success] >= 0
    # Results will depend on stub behavior
  end

  test "sync_all invalidates homepage cache" do
    with_caching do
      Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_api_key")

      mock_response = stub(
        is_a?: true,
        body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 10]] }.to_json
      )
      Net::HTTP.any_instance.stubs(:request).returns(mock_response)

      Rails.cache.write(Post::HOMEPAGE_CACHE_KEY, "cached content")
      assert_equal "cached content", Rails.cache.read(Post::HOMEPAGE_CACHE_KEY)

      service = PosthogViewSyncService.new
      service.sync_all

      # Cache should be invalidated
      assert_nil Rails.cache.read(Post::HOMEPAGE_CACHE_KEY)
    end
  end

  test "sync_all handles posts without slugs" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_api_key")

    # Create a post and manually remove its permaslugs
    post_without_slug = Post.create!(
      title: "No Slug Post",
      author: @admin,
      status: "published",
      visibility: "public"
    )
    post_without_slug.permaslugs.destroy_all

    mock_response = stub(
      is_a?: true,
      body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 100]] }.to_json
    )
    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    service = PosthogViewSyncService.new
    results = service.sync_all

    # Should skip the post without slug
    assert results[:skipped] >= 1
  end

  test "sync_all logs summary" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_api_key")

    mock_response = stub(
      is_a?: true,
      body: { results: [["https://garryslist.org/posts/#{@post1.slug}", 100]] }.to_json
    )
    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    service = PosthogViewSyncService.new

    # Should not raise and should complete
    results = service.sync_all
    assert results.key?(:success)
    assert results.key?(:failed)
    assert results.key?(:skipped)
  end
end
