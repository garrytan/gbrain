require "test_helper"

class ContentDiscoveryServiceTest < ActiveSupport::TestCase
  include FailureScenarioHelper

  setup do
    @admin = users(:admin_user)

    # Create root tweet source
    @root_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      crawl_status: "crawl_complete",
      metadata: { "tweet_id" => "123456", "author_id" => "789", "author_username" => "garrytan" }
    )

    # Create bundle
    @bundle = ContentBundle.create!(
      root_content_source: @root_source,
      bundle_type: :single
    )
    @bundle.content_bundle_items.create!(
      content_source: @root_source,
      role: :root,
      position: 0
    )

    # Create XAccount for discovery service
    XAccount.find_or_create_by!(username: "garrytan") do |xa|
      xa.account_id = "789"
      xa.name = "Garry Tan"
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # BASIC DISCOVER TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "discover! returns stats hash" do
    XApiService.any_instance.stubs(:fetch_tweet).returns(nil)

    service = ContentDiscoveryService.new(@bundle, verbose: false)
    result = service.discover!

    assert_kind_of Hash, result
    assert result.key?(:added_tweets)
    assert result.key?(:added_thread_items)
    assert result.key?(:added_articles)
    assert result.key?(:errors)
  end

  test "discover! early returns if root source is not a tweet" do
    # Change root to article
    @root_source.update!(source_type: "article")

    service = ContentDiscoveryService.new(@bundle, verbose: false)
    result = service.discover!

    assert_equal 0, result[:added_tweets]
    assert_equal 0, result[:added_thread_items]
    assert_equal 0, result[:added_articles]
  end

  test "discover! handles missing tweet_id" do
    @root_source.update!(metadata: {})

    service = ContentDiscoveryService.new(@bundle, verbose: false)
    result = service.discover!

    assert_equal 0, result[:added_tweets]
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # THREAD DISCOVERY TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "discover! finds new thread items" do
    root_tweet = {
      "id" => "123456",
      "text" => "Root tweet",
      "author_id" => "789",
      "conversation_id" => "123456",
      "created_at" => 1.hour.ago.iso8601,
      "author" => { "username" => "garrytan", "name" => "Garry Tan" }
    }

    new_reply = {
      "id" => "999999",
      "text" => "New reply in thread",
      "author_id" => "789",
      "conversation_id" => "123456",
      "created_at" => 30.minutes.ago.iso8601,
      "author" => { "username" => "garrytan", "name" => "Garry Tan" }
    }

    XApiService.any_instance.stubs(:fetch_tweet).with("123456").returns(root_tweet)
    XApiService.any_instance.stubs(:fetch_thread).with("123456", author_id: "789").returns([root_tweet, new_reply])

    service = ContentDiscoveryService.new(@bundle, verbose: false)
    result = service.discover!

    assert_operator result[:added_thread_items], :>, 0, "Should add new thread items"

    # Verify the new source was created
    new_source = ContentSource.find_by("metadata->>'tweet_id' = ?", "999999")
    assert_not_nil new_source, "Should create ContentSource for new thread item"
  end

  test "discover! skips already-existing thread items" do
    root_tweet = {
      "id" => "123456",
      "text" => "Root tweet",
      "author_id" => "789",
      "conversation_id" => "123456",
      "created_at" => 1.hour.ago.iso8601,
      "author" => { "username" => "garrytan" }
    }

    XApiService.any_instance.stubs(:fetch_tweet).returns(root_tweet)
    XApiService.any_instance.stubs(:fetch_thread).returns([root_tweet])  # Only root tweet

    service = ContentDiscoveryService.new(@bundle, verbose: false)
    result = service.discover!

    assert_equal 0, result[:added_thread_items], "Should not add duplicate items"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # REFERENCED TWEETS TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "discover! finds quoted tweets" do
    root_tweet = {
      "id" => "123456",
      "text" => "Check this out",
      "author_id" => "789",
      "conversation_id" => "123456",
      "created_at" => 1.hour.ago.iso8601,
      "author" => { "username" => "garrytan" },
      "referenced_tweets" => [
        {
          "type" => "quoted",
          "id" => "888888",
          "tweet" => {
            "id" => "888888",
            "text" => "Original quoted content",
            "author_id" => "111",
            "created_at" => 2.hours.ago.iso8601,
            "author" => { "username" => "other_user" }
          }
        }
      ]
    }

    XApiService.any_instance.stubs(:fetch_tweet).returns(root_tweet)
    XApiService.any_instance.stubs(:fetch_thread).returns([root_tweet])

    service = ContentDiscoveryService.new(@bundle, verbose: false)
    result = service.discover!

    assert_operator result[:added_tweets], :>, 0, "Should add quoted tweet"
  end

  test "discover! skips replied_to tweets (handled in thread discovery)" do
    root_tweet = {
      "id" => "123456",
      "text" => "Reply to someone",
      "author_id" => "789",
      "conversation_id" => "000000",  # Different conversation
      "created_at" => 1.hour.ago.iso8601,
      "author" => { "username" => "garrytan" },
      "referenced_tweets" => [
        {
          "type" => "replied_to",
          "id" => "000000"
        }
      ]
    }

    XApiService.any_instance.stubs(:fetch_tweet).returns(root_tweet)
    XApiService.any_instance.stubs(:fetch_thread).returns([root_tweet])

    service = ContentDiscoveryService.new(@bundle, verbose: false)
    result = service.discover!

    # Should not add replied_to tweets separately
    assert_equal 0, result[:added_tweets]
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ERROR HANDLING TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "discover! handles X API failures gracefully" do
    XApiService.any_instance.stubs(:fetch_tweet).raises(StandardError, "API error")

    service = ContentDiscoveryService.new(@bundle, verbose: false)
    result = service.discover!

    # Should not raise, should return stats with error
    assert_includes result[:errors], "API error"
  end

  test "discover! handles thread fetch failures" do
    root_tweet = {
      "id" => "123456",
      "text" => "Root tweet",
      "author_id" => "789",
      "conversation_id" => "123456",
      "created_at" => 1.hour.ago.iso8601,
      "author" => { "username" => "garrytan" }
    }

    XApiService.any_instance.stubs(:fetch_tweet).returns(root_tweet)
    XApiService.any_instance.stubs(:fetch_thread).raises(StandardError, "Thread fetch failed")

    service = ContentDiscoveryService.new(@bundle, verbose: false)
    result = service.discover!

    # Should not raise
    assert result[:errors].any? { |e| e.include?("Thread discovery") }
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # BUNDLE ITEM CREATION TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "new thread items are added to bundle with correct role" do
    root_tweet = {
      "id" => "123456",
      "text" => "Root tweet",
      "author_id" => "789",
      "conversation_id" => "123456",
      "created_at" => 1.hour.ago.iso8601,
      "author" => { "username" => "garrytan" }
    }

    new_reply = {
      "id" => "999999",
      "text" => "New reply",
      "author_id" => "789",
      "conversation_id" => "123456",
      "created_at" => 30.minutes.ago.iso8601,
      "author" => { "username" => "garrytan" }
    }

    XApiService.any_instance.stubs(:fetch_tweet).returns(root_tweet)
    XApiService.any_instance.stubs(:fetch_thread).returns([root_tweet, new_reply])

    ContentDiscoveryService.new(@bundle, verbose: false).discover!

    # Check bundle item
    new_source = ContentSource.find_by("metadata->>'tweet_id' = ?", "999999")
    bundle_item = @bundle.content_bundle_items.find_by(content_source: new_source)

    assert_not_nil bundle_item
    assert_equal "thread_item", bundle_item.role
  end
end
