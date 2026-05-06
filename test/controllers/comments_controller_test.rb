require "test_helper"

class CommentsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @verified = users(:verified_user)
    @regular = users(:regular_user)
    @post = posts(:published_post)
  end

  # ── Create ──

  test "verified member can create comment" do
    sign_in_as @verified
    assert_difference "Comment.count", 1 do
      post post_comments_path(@post.slug), params: { comment: { body: "Great post!" } }
    end
    assert_redirected_to post_path(@post.slug)
  end

  test "admin can create comment" do
    sign_in_as @admin
    assert_difference "Comment.count", 1 do
      post post_comments_path(@post.slug), params: { comment: { body: "Admin comment" } }
    end
  end

  test "unverified user cannot create comment" do
    sign_in_as @regular
    assert_no_difference "Comment.count" do
      post post_comments_path(@post.slug), params: { comment: { body: "Should fail" } }
    end
  end

  test "unauthenticated user cannot create comment" do
    assert_no_difference "Comment.count" do
      post post_comments_path(@post.slug), params: { comment: { body: "Should fail" } }
    end
  end

  test "create with blank body fails" do
    sign_in_as @verified
    assert_no_difference "Comment.count" do
      post post_comments_path(@post.slug), params: { comment: { body: "" } }
    end
  end

  test "create via turbo_stream" do
    sign_in_as @verified
    post post_comments_path(@post.slug),
      params: { comment: { body: "Turbo comment" } },
      as: :turbo_stream
    assert_response :success
  end

  # ── Destroy ──

  test "user can destroy own comment" do
    sign_in_as @verified
    comment = @post.comments.create!(body: "My comment", user: @verified)

    assert_difference "Comment.count", -1 do
      delete post_comment_path(@post.slug, comment)
    end
    assert_redirected_to post_path(@post.slug)
  end

  test "admin can destroy any comment" do
    sign_in_as @admin
    comment = @post.comments.create!(body: "Someone else's comment", user: @verified)

    assert_difference "Comment.count", -1 do
      delete post_comment_path(@post.slug, comment)
    end
  end

  test "user cannot destroy another user's comment" do
    sign_in_as @verified
    comment = @post.comments.create!(body: "Admin's comment", user: @admin)

    assert_no_difference "Comment.count" do
      delete post_comment_path(@post.slug, comment)
    end
    assert_redirected_to post_path(@post.slug)
  end

  test "destroy via turbo_stream" do
    sign_in_as @verified
    comment = @post.comments.create!(body: "Delete me", user: @verified)

    delete post_comment_path(@post.slug, comment), as: :turbo_stream
    assert_response :success
  end

  # ── Moderation ──

  test "T12: approval-required user creates comment as pending_approval" do
    sign_in_as @verified
    @verified.update!(comments_require_approval: true)
    assert_difference "Comment.count", 1 do
      post post_comments_path(@post.slug), params: { comment: { body: "Pending comment" } }
    end
    assert_equal "pending_approval", Comment.last.moderation_status
  end

  test "T22: post show page hides hidden/pending comments from non-admin" do
    visible = @post.comments.create!(body: "VISIBLE_COMMENT_BODY", user: @verified)
    hidden = @post.comments.create!(body: "HIDDEN_COMMENT_BODY", user: @verified)
    hidden.hide!(by: @admin)
    @verified.update!(comments_require_approval: true)
    pending = @post.comments.create!(body: "PENDING_COMMENT_BODY", user: @verified)

    sign_in_as @regular

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "VISIBLE_COMMENT_BODY"
    assert_not_includes response.body, "HIDDEN_COMMENT_BODY"
    assert_not_includes response.body, "PENDING_COMMENT_BODY"
  end

  # ── View-level moderation visibility ──

  test "admin sees hidden comment with Hidden badge and moderator info" do
    sign_in_as @admin
    comment = @post.comments.create!(body: "ADMIN_SEES_HIDDEN_BODY", user: @verified)
    comment.hide!(by: @admin)

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "ADMIN_SEES_HIDDEN_BODY"
    assert_includes response.body, "Hidden"
    assert_includes response.body, @admin.display_name
  end

  test "admin sees pending comment with Pending Approval badge" do
    sign_in_as @admin
    @verified.update!(comments_require_approval: true)
    @post.comments.create!(body: "ADMIN_SEES_PENDING_BODY", user: @verified)

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "ADMIN_SEES_PENDING_BODY"
    assert_includes response.body, "Pending Approval"
  end

  test "admin sees Hide button on visible comments" do
    sign_in_as @admin
    @post.comments.create!(body: "VISIBLE_WITH_HIDE_BUTTON", user: @verified)

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "VISIBLE_WITH_HIDE_BUTTON"
    assert_includes response.body, "Hide"
  end

  test "admin sees Approve and Reject buttons on pending comments" do
    sign_in_as @admin
    @verified.update!(comments_require_approval: true)
    @post.comments.create!(body: "PENDING_WITH_BUTTONS", user: @verified)

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "Approve"
    assert_includes response.body, "Reject"
  end

  test "author sees own hidden comment body without Hidden badge" do
    sign_in_as @verified
    comment = @post.comments.create!(body: "AUTHOR_HIDDEN_BODY", user: @verified)
    comment.hide!(by: @admin)

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "AUTHOR_HIDDEN_BODY"
    assert_not_includes response.body, ">Hidden<"
  end

  test "author sees own pending comment body without Pending badge" do
    @verified.update!(comments_require_approval: true)
    sign_in_as @verified
    @post.comments.create!(body: "AUTHOR_PENDING_BODY", user: @verified)

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "AUTHOR_PENDING_BODY"
    assert_not_includes response.body, "Pending Approval"
  end

  test "unauthenticated user cannot see hidden or pending comments" do
    visible = @post.comments.create!(body: "ANON_VISIBLE_BODY", user: @verified)
    hidden = @post.comments.create!(body: "ANON_HIDDEN_BODY", user: @verified)
    hidden.hide!(by: @admin)
    @verified.update!(comments_require_approval: true)
    pending = @post.comments.create!(body: "ANON_PENDING_BODY", user: @verified)

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "ANON_VISIBLE_BODY"
    assert_not_includes response.body, "ANON_HIDDEN_BODY"
    assert_not_includes response.body, "ANON_PENDING_BODY"
  end

  # ── Edge cases ──

  test "comment on nonexistent post returns 404" do
    sign_in_as @verified
    post post_comments_path("nonexistent-slug"), params: { comment: { body: "Should fail" } }
    assert_response :not_found
  end

  test "threaded reply with parent_id" do
    sign_in_as @verified
    parent = @post.comments.create!(body: "Parent comment", user: @verified)

    assert_difference "Comment.count", 1 do
      post post_comments_path(@post.slug),
        params: { comment: { body: "Reply", parent_id: parent.id } }
    end
    assert_equal parent.id, Comment.last.parent_id
  end

  # ── Subscription ──

  test "create with subscribe=1 creates subscription" do
    sign_in_as @verified
    assert_difference "CommentSubscription.count", 1 do
      post post_comments_path(@post.slug),
        params: { comment: { body: "Subscribe me" }, subscribe_to_replies: "1" }
    end
    assert CommentSubscription.exists?(user: @verified, post: @post)
    assert @verified.reload.comment_notifications
  end

  test "create with subscribe=0 does not create subscription" do
    sign_in_as @verified
    assert_no_difference "CommentSubscription.count" do
      post post_comments_path(@post.slug),
        params: { comment: { body: "No subscribe" } }
    end
    assert_not CommentSubscription.exists?(user: @verified, post: @post)
  end

  test "already subscribed with subscribe=0 destroys subscription" do
    sign_in_as @verified
    CommentSubscription.create!(user: @verified, post: @post)

    assert_difference "CommentSubscription.count", -1 do
      post post_comments_path(@post.slug),
        params: { comment: { body: "Unsubscribe me" } }
    end
  end

  test "already subscribed with subscribe=1 is idempotent" do
    sign_in_as @verified
    CommentSubscription.create!(user: @verified, post: @post)

    assert_no_difference "CommentSubscription.count" do
      post post_comments_path(@post.slug),
        params: { comment: { body: "Still subscribed" }, subscribe_to_replies: "1" }
    end
    assert CommentSubscription.exists?(user: @verified, post: @post)
  end

  test "create via turbo_stream includes subscription checkbox state" do
    sign_in_as @verified
    post post_comments_path(@post.slug),
      params: { comment: { body: "Turbo with sub" }, subscribe_to_replies: "1" },
      as: :turbo_stream
    assert_response :success
    assert_includes response.body, "subscribe_to_replies"
  end

  # ── Visibility ──

  test "non-admin only sees approved comments on post show" do
    sign_in_as @verified
    approved = @post.comments.create!(body: "Visible comment", user: @admin)
    pending_comment = @post.comments.create!(body: "Pending comment", user: @admin, moderation_status: "pending_approval")
    hidden = @post.comments.create!(body: "Hidden comment", user: @admin, moderation_status: "hidden")

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "Visible comment"
    assert_not_includes response.body, "Pending comment"
    assert_not_includes response.body, "Hidden comment"
  end

  test "admin sees all comments including pending and hidden" do
    sign_in_as @admin
    approved = @post.comments.create!(body: "Visible comment", user: @verified)
    pending_comment = @post.comments.create!(body: "Pending comment", user: @verified, moderation_status: "pending_approval")
    hidden = @post.comments.create!(body: "Hidden comment", user: @verified, moderation_status: "hidden")

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "Visible comment"
    assert_includes response.body, "Pending comment"
    assert_includes response.body, "Hidden comment"
  end

  test "admin sees moderation score on post show" do
    sign_in_as @admin
    comment = @post.comments.create!(body: "Scored comment", user: @verified, moderation_score: 85, moderation_reasoning: "Good comment")

    get post_path(@post.slug)
    assert_response :success
    assert_includes response.body, "85/100"
  end

  # ── Unsubscribe ──

  test "GET unsubscribe_page with valid token renders page" do
    token = generate_unsubscribe_token(@verified, @post)
    get comment_unsubscribe_path(token: token)
    assert_response :success
    assert_includes response.body, @post.title
    assert_includes response.body, "Unsubscribe"
  end

  test "POST unsubscribe with valid token destroys subscription" do
    CommentSubscription.create!(user: @verified, post: @post)
    token = generate_unsubscribe_token(@verified, @post)

    assert_difference "CommentSubscription.count", -1 do
      post comment_do_unsubscribe_path(token: token)
    end
    assert_response :success
    @verified.reload
    assert_equal false, @verified.comment_notifications
  end

  test "POST unsubscribe with expired token returns error" do
    token = Rails.application.message_verifier("comment_unsubscribe").generate(
      { user_id: @verified.id, post_id: @post.id },
      expires_at: 1.day.ago
    )

    post comment_do_unsubscribe_path(token: token)
    assert_response :unprocessable_entity
  end

  test "POST unsubscribe with invalid token returns error" do
    post comment_do_unsubscribe_path(token: "totally-invalid-token")
    assert_response :unprocessable_entity
  end

  test "POST unsubscribe is idempotent (no subscription exists)" do
    token = generate_unsubscribe_token(@verified, @post)

    assert_no_difference "CommentSubscription.count" do
      post comment_do_unsubscribe_path(token: token)
    end
    assert_response :success
  end

  private

  def generate_unsubscribe_token(user, post)
    Rails.application.message_verifier("comment_unsubscribe").generate(
      { user_id: user.id, post_id: post.id },
      expires_in: 30.days
    )
  end
end

# Outlet-scoped: comments are off on Root Access. The controller must
# refuse writes from that host even with valid auth + params, so a hand-
# crafted POST can't bypass the missing UI.
class CommentsControllerOutletGateTest < ActionDispatch::IntegrationTest
  setup do
    @verified = users(:verified_user)
    @post = posts(:published_post)
  end

  test "create from Root Access host returns 404 and does not save" do
    host! Outlets::RootAccess.host
    sign_in_as @verified
    assert_no_difference "Comment.count" do
      post post_comments_path(@post.slug), params: { comment: { body: "Sneaky" } }
    end
    assert_response :not_found
  end

  test "destroy from Root Access host returns 404" do
    comment = @post.comments.create!(user: @verified, body: "before")
    host! Outlets::RootAccess.host
    sign_in_as @verified
    delete post_comment_path(@post.slug, comment.id)
    assert_response :not_found
    assert Comment.exists?(comment.id), "comment should not be destroyed when outlet has comments off"
  end

  test "create from Garry's List host still works (regression guard)" do
    host! Outlets::GarrysList.host
    sign_in_as @verified
    assert_difference "Comment.count", 1 do
      post post_comments_path(@post.slug), params: { comment: { body: "Hi from GL" } }
    end
  end
end
