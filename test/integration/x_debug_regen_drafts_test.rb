require "test_helper"

class XDebugRegenDraftsTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)

    # Create a tweet source
    @tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/regen_test_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "Original tweet content about YouTube video",
      title: "Original Tweet",
      garrylist_worthy: true,
      metadata: { "author_username" => "garrytan", "tweet_id" => "12345" }
    )

    # Create a bundle with the tweet
    @bundle = ContentBundle.create!(
      bundle_type: :single,
      post_worthy: true,
      worthiness_evaluated_at: Time.current,
      root_content_source: @tweet_source
    )

    # Create a draft post
    @draft_post = Post.create!(
      title: "Original Draft Title",
      content_bundle: @bundle,
      status: :draft,
      author: @admin
    )
  end

  test "Post#reingest! re-fetches content and regenerates" do
    # Post#reingest! now calls PostReingestJob.perform_now directly
    # Stub the job's perform method to simulate successful regeneration
    PostReingestJob.any_instance.stubs(:perform).with do |post_id|
      Post.find(post_id).update!(generation_status: "generated")
      true
    end

    @draft_post.reingest!(verbose: false)

    # Verify the post was reloaded and has updated status
    @draft_post.reload
    assert_equal "generated", @draft_post.generation_status
  end

  test "drafts scope returns only draft posts" do
    # Create a separate source for published post
    published_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/published_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "Published tweet",
      garrylist_worthy: true,
      metadata: { "author_username" => "garrytan" }
    )
    published_bundle = ContentBundle.create!(
      bundle_type: :single,
      post_worthy: true,
      root_content_source: published_source
    )
    published_post = Post.create!(
      title: "Published Post",
      content_bundle: published_bundle,
      status: :published,
      author: @admin
    )

    drafts = Post.drafts
    assert_includes drafts, @draft_post
    assert_not_includes drafts, published_post
  end

  test "drafts with content_bundle can be regenerated" do
    drafts_with_bundle = Post.drafts.where.not(content_bundle_id: nil)

    assert_includes drafts_with_bundle, @draft_post
    assert @draft_post.can_regenerate?, "Draft with bundle should be regenerable"
  end

  test "draft without content_bundle cannot be regenerated" do
    orphan_draft = Post.create!(
      title: "Orphan Draft",
      content_bundle: nil,
      status: :draft,
      author: @admin
    )

    assert_not orphan_draft.can_regenerate?

    drafts_with_bundle = Post.drafts.where.not(content_bundle_id: nil)
    assert_not_includes drafts_with_bundle, orphan_draft
  end
end
