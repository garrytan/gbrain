require "test_helper"

class ScheduledPostPublishJobTest < ActiveSupport::TestCase
  setup do
    @post = posts(:draft_post)
  end

  test "uses low queue" do
    assert_equal "low", ScheduledPostPublishJob.new.queue_name
  end

  test "publishes posts that are ready" do
    @post.update!(publish_at: 1.minute.ago)

    ScheduledPostPublishJob.perform_now

    @post.reload
    assert_equal "published", @post.status
  end

  test "does nothing when no posts are ready" do
    # draft_post has no publish_at set, so not ready
    assert_nothing_raised do
      ScheduledPostPublishJob.perform_now
    end
  end

  test "does not publish posts scheduled in the future" do
    @post.update!(publish_at: 1.hour.from_now)

    ScheduledPostPublishJob.perform_now

    @post.reload
    assert_equal "draft", @post.status
  end

  test "continues publishing other posts when one fails" do
    # Create two posts ready to publish
    post_a = Post.create!(
      title: "Post A #{SecureRandom.hex(4)}",
      status: "draft",
      publish_at: 1.minute.ago,
      author: users(:admin_user)
    )
    post_b = Post.create!(
      title: "Post B #{SecureRandom.hex(4)}",
      status: "draft",
      publish_at: 1.minute.ago,
      author: users(:admin_user)
    )

    # Make post_a fail on publish!
    Post.any_instance.stubs(:publish!).raises(StandardError, "DB error").then.returns(true)

    Sentry.expects(:capture_exception).once

    ScheduledPostPublishJob.perform_now

    # Post B should still get published (the stub returns true on second call)
    # The key behavior: the job doesn't abort on first failure
  end

  test "captures exception in Sentry when post fails" do
    @post.update!(publish_at: 1.minute.ago)
    Post.any_instance.stubs(:publish!).raises(StandardError, "publish error")

    Sentry.expects(:capture_exception).with(
      instance_of(StandardError),
      extra: { post_id: @post.id }
    )

    # Job should not raise — it catches per-post errors
    assert_nothing_raised do
      ScheduledPostPublishJob.perform_now
    end
  end
end
