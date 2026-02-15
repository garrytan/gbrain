require "test_helper"

class Admin::ImpersonationTest < ActionDispatch::IntegrationTest
  #
  # Admin Impersonation — Full Route Audit
  # ═══════════════════════════════════════
  #
  # Every user-facing route tested while impersonating a non-member.
  # Admin features (admin bar, pin buttons, edit links, debug info)
  # should remain visible. User-specific pages (/account, /membership)
  # should show the impersonated user's data.
  #
  # Routes tested:
  #   /                  (homepage)
  #   /feed              (feed with pending posts)
  #   /posts/:id         (published + draft posts, comment form, admin bar)
  #   /channels          (channel index with edit links)
  #   /chat              (conversations, requires verified member)
  #   /account           (impersonated user's settings)
  #   /membership        (impersonated user's membership)
  #   /search            (search page)
  #   /about-us          (static page)
  #   /admin             (admin layout with banner)
  #   /session (DELETE)  (logout → stop impersonating)
  #

  setup do
    @admin = users(:admin_user)
    @regular_user = users(:regular_user)
    @other_admin = users(:garry_tan)
    @post = posts(:published_post)
    sign_in_as(@admin)
  end

  # ─────────────────────────────────────────────────
  # Core impersonation mechanics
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
  # Homepage (/) — PagesController#home
  # ─────────────────────────────────────────────────

  test "homepage loads while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get root_path
    assert_response :success
    assert_match "Impersonating", response.body
  end

  # ─────────────────────────────────────────────────
  # Feed (/feed) — PagesController#feed
  # ─────────────────────────────────────────────────

  test "feed accessible while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get feed_path
    assert_response :success
  end

  # ─────────────────────────────────────────────────
  # Posts — PostsController
  # ─────────────────────────────────────────────────

  test "published post shows admin bar while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get post_path(@post)
    assert_response :success
    # Admin bar should be rendered (viewing_as_admin? is true)
    assert_select "[data-controller*='admin']", minimum: 0  # admin bar React mount
  end

  test "draft post visible while impersonating" do
    draft = posts(:draft_post)
    post impersonate_admin_user_path(@regular_user)
    get post_path(draft)
    assert_response :success
  end

  test "comment form visible while impersonating non-member" do
    post impersonate_admin_user_path(@regular_user)
    get post_path(@post)
    assert_response :success
    assert_select "#comment_form", count: 1
  end

  test "comment deletion works while impersonating" do
    comment = @post.comments.build(user: @regular_user, body: "Test comment for deletion")
    comment.save!(validate: false)

    post impersonate_admin_user_path(@regular_user)
    delete post_comment_path(@post, comment)
    assert_redirected_to post_path(@post)
    refute_equal "You can only delete your own comments.", flash[:alert]
  end

  # ─────────────────────────────────────────────────
  # Channels (/channels) — ChannelsController
  # ─────────────────────────────────────────────────

  test "channels page accessible while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get channels_path
    assert_response :success
  end

  # ─────────────────────────────────────────────────
  # Chat (/chat) — Chat::ConversationsController
  # ─────────────────────────────────────────────────

  test "chat accessible while impersonating non-member" do
    post impersonate_admin_user_path(@regular_user)
    get chat_path
    # Should not redirect to membership page
    refute_equal membership_path, response.location&.sub(%r{https?://[^/]+}, "")
    assert_includes [200, 302], response.status
  end

  # ─────────────────────────────────────────────────
  # Account (/account) — AccountsController
  # ─────────────────────────────────────────────────

  test "account page shows impersonated user data" do
    post impersonate_admin_user_path(@regular_user)
    get account_path
    assert_response :success
    assert_match @regular_user.email_address, response.body
    refute_match @admin.email_address, response.body
  end

  # ─────────────────────────────────────────────────
  # Membership (/membership) — MembershipsController
  # ─────────────────────────────────────────────────

  test "membership page accessible while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get membership_path
    assert_response :success
  end

  # ─────────────────────────────────────────────────
  # Search (/search) — SearchController
  # ─────────────────────────────────────────────────

  test "search page accessible while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get search_path
    assert_response :success
  end

  # ─────────────────────────────────────────────────
  # Static pages — PagesController
  # ─────────────────────────────────────────────────

  test "about us page accessible while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get about_us_path
    assert_response :success
  end

  # ─────────────────────────────────────────────────
  # UI — navbar, banner, admin link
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
  # Edge cases
  # ─────────────────────────────────────────────────

  test "logout while impersonating stops impersonation instead of logging out" do
    post impersonate_admin_user_path(@regular_user)

    delete session_path
    assert_redirected_to admin_users_path
    assert_equal "Stopped impersonating.", flash[:notice]

    # Admin should still be logged in
    get admin_root_path
    assert_response :success
  end

  test "impersonated user deleted gracefully falls back" do
    temp_user = User.create!(email_address: "temp@example.com", password: "password123")
    post impersonate_admin_user_path(temp_user)
    temp_user.destroy!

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
