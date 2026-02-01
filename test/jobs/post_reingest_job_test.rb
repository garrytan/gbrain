require "test_helper"

class PostReingestJobTest < ActiveJob::TestCase
  setup do
    @admin = users(:admin_user)

    @source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/reingest-#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => "67890", "author_id" => "123456", "author_username" => "garrytan" }
    )
    @bundle = ContentBundle.create!(
      root_content_source: @source,
      bundle_type: :single
    )
    # Add root as bundle item
    @bundle.content_bundle_items.create!(
      content_source: @source,
      role: :root,
      position: 0
    )
    @post = Post.create!(
      title: "Test Post for Reingest",
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: @bundle,
      generation_status: "reingesting"
    )
  end

  test "is enqueued to high queue" do
    assert_equal "high", PostReingestJob.new.queue_name
  end

  test "can be enqueued with post id" do
    assert_enqueued_with(job: PostReingestJob, args: [@post.id]) do
      PostReingestJob.perform_later(@post.id)
    end
  end

  test "reingest discovers new thread items via fetch_thread" do
    # Mock X API to return the root tweet with conversation_id
    root_tweet_data = {
      "id" => "67890",
      "text" => "Root tweet content",
      "author_id" => "123456",
      "conversation_id" => "67890",  # Root is start of conversation
      "created_at" => 1.hour.ago.iso8601,
      "public_metrics" => {},
      "referenced_tweets" => [],
      "author" => { "username" => "garrytan", "name" => "Garry Tan" }
    }

    # New thread item that wasn't in original bundle
    new_reply_tweet = {
      "id" => "99999",
      "text" => "This is a follow-up reply in the thread",
      "author_id" => "123456",
      "conversation_id" => "67890",
      "in_reply_to_user_id" => "123456",  # Self-reply
      "created_at" => 30.minutes.ago.iso8601,
      "public_metrics" => {},
      "referenced_tweets" => [{ "type" => "replied_to", "id" => "67890" }],
      "author" => { "username" => "garrytan", "name" => "Garry Tan" }
    }

    # Stub X API
    XApiService.any_instance.stubs(:fetch_tweet).with("67890").returns(root_tweet_data)
    XApiService.any_instance.stubs(:fetch_thread).with("67890", author_id: "123456").returns([root_tweet_data, new_reply_tweet])

    # Stub remaining services to avoid real API calls
    FirecrawlService.stubs(:scrape).returns({ content: "", title: "", metadata: {} })
    PostRegenerationService.any_instance.stubs(:regenerate!).returns(true)

    # Run reingest
    service = ContentBundleReingestService.new(@post, verbose: false)
    result = service.reingest!

    assert result[:success], "Reingest should succeed"

    # Check that the new thread item was added
    @bundle.reload
    thread_items = @bundle.content_bundle_items.where(role: :thread_item)
    assert thread_items.any?, "Should have added new thread items"

    # Find the new source
    new_source = ContentSource.find_by("metadata->>'tweet_id' = ?", "99999")
    assert_not_nil new_source, "New thread item should be created as ContentSource"
    assert @bundle.content_bundle_items.exists?(content_source: new_source), "New source should be in bundle"
  end
end
