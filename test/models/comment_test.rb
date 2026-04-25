require "test_helper"

class CommentTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper
  setup do
    @admin = users(:admin_user)
    @verified_user = users(:verified_user)
    @other_user = users(:regular_user)
    @post = Post.create!(
      title: "Comment Test Post",
      author: @admin,
      status: "published",
      visibility: "public"
    )
  end

  # ─────────────────────────────────────────────────────────
  # ProcessCommentJob enqueue
  # ─────────────────────────────────────────────────────────

  test "enqueues ProcessCommentJob on create" do
    assert_enqueued_with(job: ProcessCommentJob) do
      Comment.create!(body: "Test enqueue", user: @verified_user, post: @post)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Moderation: initial status (T1, T2, T3)
  # ─────────────────────────────────────────────────────────

  test "T1: comment from approval-required user is pending_approval" do
    @verified_user.update!(comments_require_approval: true)
    comment = Comment.create!(body: "Pending comment", user: @verified_user, post: @post)
    assert_equal "pending_approval", comment.moderation_status
  end

  test "T2: comment from normal user defaults to visible" do
    comment = Comment.create!(body: "Normal comment", user: @verified_user, post: @post)
    assert_equal "visible", comment.moderation_status
  end

  test "T3: pending comment still enqueues ProcessCommentJob for AI scoring" do
    @verified_user.update!(comments_require_approval: true)
    assert_enqueued_with(job: ProcessCommentJob) do
      Comment.create!(body: "Should still score", user: @verified_user, post: @post)
    end
  end

  test "admin user bypasses comments_require_approval" do
    @admin.update!(comments_require_approval: true)
    comment = Comment.create!(body: "Admin comment", user: @admin, post: @post)
    assert_equal "visible", comment.moderation_status
  end

  # ─────────────────────────────────────────────────────────
  # Moderation: state transitions (T4, T5, T6, T7)
  # ─────────────────────────────────────────────────────────

  test "T4: hide! sets moderation_status, moderated_at, moderated_by" do
    comment = Comment.create!(body: "To hide", user: @verified_user, post: @post)
    comment.hide!(by: @admin)

    assert_equal "hidden", comment.moderation_status
    assert_not_nil comment.moderated_at
    assert_equal @admin, comment.moderated_by
  end

  test "T5: unhide! resets to visible and clears moderation fields" do
    comment = Comment.create!(body: "Hidden", user: @verified_user, post: @post)
    comment.hide!(by: @admin)
    comment.unhide!(by: @admin)

    assert_equal "visible", comment.moderation_status
    assert_nil comment.moderated_at
    assert_nil comment.moderated_by
  end

  test "T6: approve! sets visible with moderation fields" do
    @verified_user.update!(comments_require_approval: true)
    comment = Comment.create!(body: "Pending", user: @verified_user, post: @post)
    comment.approve!(by: @admin)

    assert_equal "visible", comment.moderation_status
    assert_not_nil comment.moderated_at
    assert_equal @admin, comment.moderated_by
  end

  test "T7: reject! sets hidden with moderation fields" do
    @verified_user.update!(comments_require_approval: true)
    comment = Comment.create!(body: "Pending", user: @verified_user, post: @post)
    comment.reject!(by: @admin)

    assert_equal "hidden", comment.moderation_status
    assert_not_nil comment.moderated_at
    assert_equal @admin, comment.moderated_by
  end

  # ─────────────────────────────────────────────────────────
  # Moderation: visible_to scope (T8, T9, T10, T11)
  # ─────────────────────────────────────────────────────────

  test "T8: visible_to(admin) returns all comments" do
    visible = Comment.create!(body: "Visible", user: @verified_user, post: @post)
    hidden = Comment.create!(body: "Hidden", user: @verified_user, post: @post)
    hidden.hide!(by: @admin)
    @verified_user.update!(comments_require_approval: true)
    pending = Comment.create!(body: "Pending", user: @verified_user, post: @post)

    results = @post.comments.visible_to(@admin)
    assert_includes results, visible
    assert_includes results, hidden
    assert_includes results, pending
  end

  test "T9: visible_to(author) returns visible + own hidden/pending" do
    visible = Comment.create!(body: "Visible", user: @verified_user, post: @post)
    hidden = Comment.create!(body: "Hidden by me", user: @verified_user, post: @post)
    hidden.hide!(by: @admin)
    @verified_user.update!(comments_require_approval: true)
    pending = Comment.create!(body: "My pending", user: @verified_user, post: @post)

    results = @post.comments.visible_to(@verified_user)
    assert_includes results, visible
    assert_includes results, hidden
    assert_includes results, pending
  end

  test "T10: visible_to(other_user) returns visible only" do
    visible = Comment.create!(body: "Visible", user: @verified_user, post: @post)
    hidden = Comment.create!(body: "Hidden", user: @verified_user, post: @post)
    hidden.hide!(by: @admin)
    @verified_user.update!(comments_require_approval: true)
    pending = Comment.create!(body: "Pending", user: @verified_user, post: @post)

    other = users(:regular_user)
    results = @post.comments.visible_to(other)
    assert_includes results, visible
    assert_not_includes results, hidden
    assert_not_includes results, pending
  end

  test "T11: visible_to(nil) returns visible only" do
    visible = Comment.create!(body: "Visible", user: @verified_user, post: @post)
    hidden = Comment.create!(body: "Hidden", user: @verified_user, post: @post)
    hidden.hide!(by: @admin)

    results = @post.comments.visible_to(nil)
    assert_includes results, visible
    assert_not_includes results, hidden
  end

  # ─────────────────────────────────────────────────────────
  # Show Page Cache Invalidation
  # ─────────────────────────────────────────────────────────

  test "comment create invalidates post show cache" do
    with_caching do
      cache_key = Post.show_cache_key(@post.slug)
      Rails.cache.write(cache_key, "cached show page")
      assert_equal "cached show page", Rails.cache.read(cache_key)

      Comment.create!(body: "Test comment", user: @verified_user, post: @post)

      assert_nil Rails.cache.read(cache_key), "Show cache should be invalidated on comment create"
    end
  end

  test "comment update invalidates post show cache" do
    with_caching do
      comment = Comment.create!(body: "Original", user: @verified_user, post: @post)

      cache_key = Post.show_cache_key(@post.slug)
      Rails.cache.write(cache_key, "cached show page")

      comment.update!(body: "Updated comment")

      assert_nil Rails.cache.read(cache_key), "Show cache should be invalidated on comment update"
    end
  end

  test "comment destroy invalidates post show cache" do
    with_caching do
      comment = Comment.create!(body: "To delete", user: @verified_user, post: @post)

      cache_key = Post.show_cache_key(@post.slug)
      Rails.cache.write(cache_key, "cached show page")

      comment.destroy

      assert_nil Rails.cache.read(cache_key), "Show cache should be invalidated on comment destroy"
    end
  end

  test "comment does not invalidate homepage cache" do
    with_caching do
      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), "cached homepage")

      Comment.create!(body: "Test comment", user: @verified_user, post: @post)

      assert_equal "cached homepage", Rails.cache.read(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList)), "Homepage cache should NOT be invalidated by comments"
    end
  end

  test "comment on GL post does NOT touch RA's cache for same slug" do
    # Regression guard: invalidate_post_show used to clear all outlets'
    # variants per slug. Now it targets only the post's owning outlet. A
    # comment on a GL post must leave RA's hypothetical cache for the same
    # slug alone (slug uniqueness means RA would never write that key in
    # practice, but the invariant matters defensively).
    with_caching do
      gl_key = Post.show_cache_key(@post.slug, Outlets::GarrysList.outlet_key)
      ra_key = Post.show_cache_key(@post.slug, Outlets::RootAccess.outlet_key)
      Rails.cache.write(gl_key, "gl-html")
      Rails.cache.write(ra_key, "ra-html")

      Comment.create!(body: "ping", user: @verified_user, post: @post)

      assert_nil Rails.cache.read(gl_key), "GL cache should be cleared (post is in GL newsroom)"
      assert_equal "ra-html", Rails.cache.read(ra_key), "RA cache must NOT be touched"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Moderation: validation
  # ─────────────────────────────────────────────────────────

  test "moderation_status validation rejects invalid values" do
    comment = Comment.new(body: "Test", user: @verified_user, post: @post, moderation_status: "bogus")
    assert_not comment.valid?
    assert_includes comment.errors[:moderation_status], "is not included in the list"
  end

  # ─────────────────────────────────────────────────────────
  # Moderation: from_moderated_users scope
  # ─────────────────────────────────────────────────────────

  test "from_moderated_users scope returns visible comments from flagged users" do
    @verified_user.update!(comments_require_approval: true)
    # Create as pending (callback), then admin approves it
    flagged_comment = Comment.create!(body: "Approved flagged", user: @verified_user, post: @post)
    assert flagged_comment.pending_approval?, "Should start pending_approval"
    flagged_comment.update!(moderation_status: "visible")

    Comment.create!(body: "Normal visible", user: @admin, post: @post)

    moderated = Comment.from_moderated_users
    assert_includes moderated, flagged_comment
    assert_equal 1, moderated.count
  end

  # ─────────────────────────────────────────────────────────
  # Moderation: notify_subscribers
  # ─────────────────────────────────────────────────────────

  test "notify_subscribers sends to subscribed users only when visible" do
    subscriber = users(:admin_user)
    CommentSubscription.create!(user: subscriber, post: @post)

    # Visible comment: subscribers notified
    visible = Comment.create!(body: "Visible", user: @verified_user, post: @post)
    mailer_mock = mock()
    mailer_mock.expects(:deliver_later).once
    CommentMailer.expects(:subscriber_notification).with(visible, subscriber).returns(mailer_mock).once
    EmailEvent.stubs(:bounced?).returns(false)
    Comment.notify_subscribers(visible)

    # Pending comment: subscribers NOT notified
    @verified_user.update!(comments_require_approval: true)
    pending_c = Comment.create!(body: "Pending", user: @verified_user, post: @post)
    CommentMailer.expects(:subscriber_notification).never
    Comment.notify_subscribers(pending_c)
  end
end
