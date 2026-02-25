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
    ScheduledPostPublishJob.perform_now

    @post.reload
    assert_equal "draft", @post.status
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

    # Yield our specific instances so instance-level stubs apply
    fake_scope = [post_a, post_b]
    fake_scope.define_singleton_method(:find_each) { |&blk| each(&blk) }
    Post.stubs(:ready_to_publish).returns(fake_scope)
    post_a.stubs(:publish!).raises(StandardError, "DB error")

    Sentry.expects(:capture_exception).once

    ScheduledPostPublishJob.perform_now

    post_b.reload
    assert_equal "published", post_b.status
  end

  test "captures exception in Sentry when post fails" do
    @post.update!(publish_at: 1.minute.ago)
    Post.any_instance.stubs(:publish!).raises(StandardError, "publish error")

    Sentry.expects(:capture_exception).with(
      instance_of(StandardError),
      extra: { post_id: @post.id }
    )

    ScheduledPostPublishJob.perform_now

    @post.reload
    assert_equal "draft", @post.status, "Failed post should remain draft"
  end
end
