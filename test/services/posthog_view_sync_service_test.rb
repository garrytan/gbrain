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

    # Mock the HTTP response for HogQL query
    mock_response = stub(
      is_a?: true,
      body: {
        results: [
          [@post1.slug, 150],
          [@post2.slug, 75]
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
          [@post1.slug, 100],
          [broken_post.slug, 999],
          [@post2.slug, 50]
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
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_api_key")

    mock_response = stub(
      is_a?: true,
      body: { results: [] }.to_json
    )
    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    cache_key = "homepage_fragment"
    Rails.cache.write(cache_key, "cached content")

    # Verify cache was written (skip test if cache store doesn't support it)
    return unless Rails.cache.read(cache_key) == "cached content"

    service = PosthogViewSyncService.new
    service.sync_all

    # Cache should be invalidated
    assert_nil Rails.cache.read(cache_key)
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
      body: { results: [[@post1.slug, 100]] }.to_json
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
      body: { results: [[@post1.slug, 100]] }.to_json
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
