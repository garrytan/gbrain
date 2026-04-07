require "test_helper"

class ScheduledPostPublishJobTest < ActiveSupport::TestCase
  setup do
    @post = posts(:draft_post)
  end

  test "uses critical queue" do
    assert_equal "realtime", ScheduledPostPublishJob.new.queue_name
    assert_equal Priority::User::Waiting, ScheduledPostPublishJob.priority
  end

  test "exposes PUBLISH_LATENCY_MINUTES constant" do
    assert_equal 5, ScheduledPostPublishJob::PUBLISH_LATENCY_MINUTES
  end

  test "publishes scheduled posts that are ready" do
    @post.update_columns(status: "scheduled", publish_at: 1.minute.ago)

    ScheduledPostPublishJob.perform_now

    @post.reload
    assert_equal "published", @post.status
    assert_not_nil @post.published_at
  end

  test "does nothing when no scheduled posts are ready" do
    # draft_post is draft status, not scheduled - so not ready
    ScheduledPostPublishJob.perform_now

    @post.reload
    assert_equal "draft", @post.status
  end

  test "does not publish scheduled posts in the future" do
    @post.update_columns(status: "scheduled", publish_at: 1.hour.from_now)

    ScheduledPostPublishJob.perform_now

    @post.reload
    assert_equal "scheduled", @post.status
  end

  test "continues publishing other posts when one fails" do
    # Create two scheduled posts ready to publish (use update_columns to bypass validation)
    post_a = Post.create!(
      title: "Post A #{SecureRandom.hex(4)}",
      status: "draft",
      author: users(:admin_user)
    )
    post_a.update_columns(status: "scheduled", publish_at: 1.minute.ago)

    post_b = Post.create!(
      title: "Post B #{SecureRandom.hex(4)}",
      status: "draft",
      author: users(:admin_user)
    )
    post_b.update_columns(status: "scheduled", publish_at: 1.minute.ago)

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
    @post.update_columns(status: "scheduled", publish_at: 1.minute.ago)
    Post.any_instance.stubs(:publish!).raises(StandardError, "publish error")

    Sentry.expects(:capture_exception).with(
      instance_of(StandardError),
      extra: { post_id: @post.id }
    )

    ScheduledPostPublishJob.perform_now

    @post.reload
    assert_equal "scheduled", @post.status, "Failed post should remain scheduled"
  end
end
