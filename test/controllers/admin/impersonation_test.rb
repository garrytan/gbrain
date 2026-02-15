require "test_helper"

class Admin::ImpersonationTest < ActionDispatch::IntegrationTest
  #
  # Admin Impersonation Flow
  # ════════════════════════
  #
  #   Admin clicks "Impersonate User A"
  #        │
  #        ▼
  #   session[:impersonated_user_id] = A.id
  #   current_user → User A
  #   viewing_as_admin? → real_admin_user.admin? → YES
  #        │
  #        ├─► /chat → require_verified_member → viewing_as_admin? → ✓ ACCESS
  #        ├─► /posts/:id → comment form → viewing_as_admin? → ✓ SHOWN
  #        ├─► navbar → viewing_as_admin? → ✓ Admin link VISIBLE
  #        ├─► all layouts → _impersonation_banner → ✓ BANNER
  #        └─► Logout → impersonating? → stop impersonating → ✓ BACK TO ADMIN
  #

  setup do
    @admin = users(:admin_user)
    @regular_user = users(:regular_user)
    @other_admin = users(:garry_tan)
    @post = posts(:published_post)
    sign_in_as(@admin)
  end

  # ─────────────────────────────────────────────────
  # Core impersonation
  # ─────────────────────────────────────────────────

  test "admin can start impersonating a user" do
    post impersonate_admin_user_path(@regular_user)
    assert_redirected_to root_path
    follow_redirect!
    assert_response :success
  end

  test "admin cannot impersonate another admin" do
    post impersonate_admin_user_path(@other_admin)
    assert_redirected_to admin_user_path(@other_admin)
    assert_equal "Cannot impersonate admin users.", flash[:alert]
  end

  test "admin can stop impersonating" do
    post impersonate_admin_user_path(@regular_user)
    post admin_stop_impersonating_path
    assert_redirected_to admin_users_path
    assert_equal "Stopped impersonating.", flash[:notice]
  end

  test "non-admin cannot impersonate" do
    sign_in_as(@regular_user)
    post impersonate_admin_user_path(@admin)
    assert_redirected_to root_path
    assert_equal "You are not authorized to access this page.", flash[:alert]
  end

  # ─────────────────────────────────────────────────
  # Feature access while impersonating non-member
  # ─────────────────────────────────────────────────

  test "chat accessible while impersonating non-member" do
    post impersonate_admin_user_path(@regular_user)
    get chat_path
    # Should not redirect to membership page
    refute_equal membership_path, response.location&.sub(%r{https?://[^/]+}, "")
    # Should either be 200 or redirect to a conversation (both are OK)
    assert_includes [200, 302], response.status
  end

  test "comment form visible while impersonating non-member" do
    post impersonate_admin_user_path(@regular_user)
    get post_path(@post)
    assert_response :success
    assert_select "#comment_form", count: 1
  end

  test "comment deletion works while impersonating" do
    # Create a comment as the regular user
    comment = @post.comments.build(user: @regular_user, body: "Test comment for deletion")
    comment.save!(validate: false)

    post impersonate_admin_user_path(@regular_user)
    delete post_comment_path(@post, comment)
    # Should succeed (redirect to post, not "only delete your own")
    assert_redirected_to post_path(@post)
    refute_equal "You can only delete your own comments.", flash[:alert]
  end

  # ─────────────────────────────────────────────────
  # UI while impersonating
  # ─────────────────────────────────────────────────

  test "admin link visible while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get root_path
    assert_response :success
    assert_select "a[href='#{admin_root_path}']", text: "Admin"
  end

  test "impersonation banner visible on main layout" do
    post impersonate_admin_user_path(@regular_user)
    get root_path
    assert_response :success
    assert_match "Impersonating", response.body
    assert_match @regular_user.email_address, response.body
    assert_match "Stop Impersonating", response.body
  end

  test "impersonation banner visible on admin layout" do
    post impersonate_admin_user_path(@regular_user)
    get admin_root_path
    assert_response :success
    assert_match "Impersonating", response.body
    assert_match @regular_user.email_address, response.body
  end

  # ─────────────────────────────────────────────────
  # Account & Membership while impersonating
  # ─────────────────────────────────────────────────

  test "account page shows impersonated user data" do
    post impersonate_admin_user_path(@regular_user)
    get account_path
    assert_response :success
    # Should show the impersonated user's email, not the admin's
    assert_match @regular_user.email_address, response.body
    refute_match @admin.email_address, response.body
  end

  test "membership page accessible while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get membership_path
    assert_response :success
  end

  # ─────────────────────────────────────────────────
  # Post access while impersonating
  # ─────────────────────────────────────────────────

  test "draft post visible while impersonating" do
    draft = posts(:draft_post)
    post impersonate_admin_user_path(@regular_user)
    get post_path(draft)
    assert_response :success
  end

  # ─────────────────────────────────────────────────
  # Edge cases
  # ─────────────────────────────────────────────────

  test "logout while impersonating stops impersonation instead of logging out" do
    post impersonate_admin_user_path(@regular_user)

    # Logout should stop impersonation, not terminate admin session
    delete session_path
    assert_redirected_to admin_users_path
    assert_equal "Stopped impersonating.", flash[:notice]

    # Admin should still be logged in (can access admin pages)
    get admin_root_path
    assert_response :success
  end

  test "impersonated user deleted gracefully falls back" do
    # Create a temporary user to impersonate
    temp_user = User.create!(email_address: "temp@example.com", password: "password123")
    post impersonate_admin_user_path(temp_user)

    # Delete the user while impersonating
    temp_user.destroy!

    # Should not crash — impersonating? returns false, current_user falls back to admin
    get root_path
    assert_response :success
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
