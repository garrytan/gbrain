require "test_helper"

class Admin::CommentsControllerTest < ActionDispatch::IntegrationTest
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    @verified = users(:verified_user)
    @post = posts(:published_post)
    sign_in_as @admin
  end

  # ── Index (T13) ──

  test "T13: index shows pending comments" do
    @verified.update!(comments_require_approval: true)
    pending_comment = @post.comments.create!(body: "Pending comment", user: @verified)

    get admin_comments_path
    assert_response :success
    assert_includes response.body, "Pending comment"
  end

  test "index does not show visible comments" do
    @post.comments.create!(body: "Visible comment", user: @verified)

    get admin_comments_path
    assert_response :success
    assert_not_includes response.body, "Visible comment"
  end

  # ── Hide (T14) ──

  test "T14: hide sets comment to hidden and logs audit event" do
    comment = @post.comments.create!(body: "To hide", user: @verified)

    assert_difference "AdminAuditEvent.count", 1 do
      patch hide_admin_comment_path(comment)
    end

    comment.reload
    assert_equal "hidden", comment.moderation_status
    assert_not_nil comment.moderated_at
    assert_equal @admin, comment.moderated_by

    audit = AdminAuditEvent.last
    assert_equal "hide_comment", audit.action
    assert_equal @verified, audit.target_user
  end

  # ── Unhide (T15) ──

  test "T15: unhide sets comment to visible and logs audit event" do
    comment = @post.comments.create!(body: "Hidden", user: @verified)
    comment.hide!(by: @admin)

    assert_difference "AdminAuditEvent.count", 1 do
      patch unhide_admin_comment_path(comment)
    end

    comment.reload
    assert_equal "visible", comment.moderation_status
    assert_nil comment.moderated_at

    audit = AdminAuditEvent.last
    assert_equal "unhide_comment", audit.action
  end

  # ── Approve (T16) ──

  test "T16: approve sets pending to visible, fires ProcessCommentJob, logs audit" do
    @verified.update!(comments_require_approval: true)
    comment = @post.comments.create!(body: "Pending", user: @verified)

    assert_difference "AdminAuditEvent.count", 1 do
      assert_enqueued_with(job: ProcessCommentJob) do
        patch approve_admin_comment_path(comment)
      end
    end

    comment.reload
    assert_equal "visible", comment.moderation_status
    assert_equal @admin, comment.moderated_by

    audit = AdminAuditEvent.last
    assert_equal "approve_comment", audit.action
  end

  # ── Reject (T17) ──

  test "T17: reject sets pending to hidden and logs audit event" do
    @verified.update!(comments_require_approval: true)
    comment = @post.comments.create!(body: "Pending to reject", user: @verified)

    assert_difference "AdminAuditEvent.count", 1 do
      patch reject_admin_comment_path(comment)
    end

    comment.reload
    assert_equal "hidden", comment.moderation_status
    assert_equal @admin, comment.moderated_by

    audit = AdminAuditEvent.last
    assert_equal "reject_comment", audit.action
  end

  # ── Turbo stream responses ──

  test "hide via turbo_stream replaces comment in place" do
    comment = @post.comments.create!(body: "Turbo hide test", user: @verified)

    patch hide_admin_comment_path(comment), as: :turbo_stream
    assert_response :success
    assert_includes response.body, "turbo-stream"
    assert_includes response.body, "Hidden"
  end

  test "approve via turbo_stream replaces comment in place" do
    @verified.update!(comments_require_approval: true)
    comment = @post.comments.create!(body: "Turbo approve test", user: @verified)

    patch approve_admin_comment_path(comment), as: :turbo_stream
    assert_response :success
    assert_includes response.body, "turbo-stream"
  end

  test "reject via turbo_stream removes comment" do
    @verified.update!(comments_require_approval: true)
    comment = @post.comments.create!(body: "Turbo reject test", user: @verified)

    patch reject_admin_comment_path(comment), as: :turbo_stream
    assert_response :success
    assert_includes response.body, "turbo-stream"
    assert_includes response.body, "remove"
  end

  # ── Authorization (T18) ──

  test "T18: non-admin cannot access admin comment actions" do
    sign_in_as @verified

    get admin_comments_path
    assert_redirected_to root_path

    comment = @post.comments.create!(body: "Test", user: @verified)
    patch hide_admin_comment_path(comment)
    assert_redirected_to root_path
  end

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[:session_id] = Current.session.id
      cookies["session_id"] = cookie_jar[:session_id]
    end
  end
end
