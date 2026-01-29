require "test_helper"

class PostReingestJobTest < ActiveJob::TestCase
  setup do
    @admin = users(:admin_user)

    @source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/reingest-#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => "67890" }
    )
    @bundle = ContentBundle.create!(
      root_content_source: @source,
      bundle_type: :single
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
end
