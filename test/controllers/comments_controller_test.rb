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
end
