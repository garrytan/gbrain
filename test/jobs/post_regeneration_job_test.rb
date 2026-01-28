require "test_helper"

class PostRegenerationJobTest < ActiveJob::TestCase
  setup do
    @admin = users(:admin_user)

    @source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/regen-#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => "12345" }
    )
    @bundle = ContentBundle.create!(
      root_content_source: @source,
      bundle_type: :single
    )
    @post = Post.create!(
      title: "Test Post for Regen",
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: @bundle,
      generation_status: "generating"
    )
  end

  test "is enqueued to high queue" do
    assert_equal "high", PostRegenerationJob.new.queue_name
  end

  test "can be enqueued with post id" do
    assert_enqueued_with(job: PostRegenerationJob, args: [@post.id]) do
      PostRegenerationJob.perform_later(@post.id)
    end
  end
end
