require "test_helper"

class PostSchedulingTest < ActiveSupport::TestCase
  setup do
    @post = posts(:draft_post)
  end

  # --- Status validation ---

  test "scheduled is a valid status" do
    assert_includes Post::STATUSES, "scheduled"
  end

  test "scheduled posts require publish_at" do
    @post.status = "scheduled"
    @post.publish_at = nil

    assert_not @post.valid?
    assert_includes @post.errors[:publish_at], "is required when scheduling a post"
  end

  test "scheduled posts require future publish_at" do
    @post.status = "scheduled"
    @post.publish_at = 1.hour.ago

    assert_not @post.valid?
    assert_includes @post.errors[:publish_at], "must be in the future for scheduled posts"
  end

  test "scheduled posts are valid with future publish_at" do
    @post.status = "scheduled"
    @post.publish_at = 1.hour.from_now

    assert @post.valid?
  end

  test "validation does not block transitioning FROM scheduled to published" do
    # First, set up a scheduled post with a past publish_at (simulating cron job timing)
    @post.update_columns(status: "scheduled", publish_at: 1.minute.ago)

    # Now transition to published - this should work even though publish_at is in the past
    @post.status = "published"
    @post.published_at = Time.current

    assert @post.valid?, "Should be valid when transitioning from scheduled to published"
  end

  # --- Scopes ---

  test "scheduled scope returns only scheduled posts" do
    # Create a scheduled post
    scheduled = Post.create!(
      title: "Scheduled Post #{SecureRandom.hex(4)}",
      status: "scheduled",
      publish_at: 1.hour.from_now,
      author: users(:admin_user)
    )

    results = Post.scheduled
    assert_includes results, scheduled
    assert_not_includes results, @post # draft_post should not be included
  end

  test "ready_to_publish scope returns scheduled posts with past publish_at" do
    # Create a scheduled post ready to publish (use update_columns to bypass validation)
    ready_post = Post.create!(
      title: "Ready Post #{SecureRandom.hex(4)}",
      status: "draft",
      author: users(:admin_user)
    )
    ready_post.update_columns(status: "scheduled", publish_at: 1.minute.ago)

    # Create a scheduled post not yet ready
    future_post = Post.create!(
      title: "Future Post #{SecureRandom.hex(4)}",
      status: "scheduled",
      publish_at: 1.hour.from_now,
      author: users(:admin_user)
    )

    results = Post.ready_to_publish
    assert_includes results, ready_post
    assert_not_includes results, future_post
    assert_not_includes results, @post # draft posts are not included
  end

  # --- Instance methods ---

  test "scheduled? returns true for scheduled posts" do
    @post.status = "scheduled"
    assert @post.scheduled?
  end

  test "scheduled? returns false for non-scheduled posts" do
    assert_not @post.scheduled?
  end

  test "becoming_scheduled? returns true when changing to scheduled" do
    @post.status = "scheduled"
    assert @post.becoming_scheduled?
  end

  test "becoming_scheduled? returns false for already scheduled post" do
    @post.update_columns(status: "scheduled", publish_at: 1.hour.from_now)
    @post.reload

    # No change, just accessing
    assert_not @post.becoming_scheduled?
  end

  test "becoming_scheduled? returns false when changing from scheduled to published" do
    @post.update_columns(status: "scheduled", publish_at: 1.minute.ago)
    @post.reload

    @post.status = "published"
    assert_not @post.becoming_scheduled?
  end
end
