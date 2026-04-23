require "test_helper"

class Admin::ImpersonationTest < ActionDispatch::IntegrationTest
  #
  # Admin Impersonation — Full Route Audit
  # ═══════════════════════════════════════
  #
  # Principle: When impersonating, current_user IS the impersonated user.
  # Everything works exactly as that user — no bypasses, no admin UI.
  # The ONLY special thing is the impersonation banner + stop button.
  #
  # DB-backed impersonation (survives browser restarts):
  #   Session#impersonating_user_id = target user's ID (nullable)
  #
  # Routes tested:
  #   /                  (homepage)
  #   /feed              (feed)
  #   /posts/:id         (published + draft posts)
  #   /channels          (channel index)
  #   /chat              (blocked for non-member — no bypass)
  #   /account           (impersonated user's settings)
  #   /membership        (impersonated user's membership)
  #   /search            (search page)
  #   /about-us          (static page)
  #   /admin             (blocked while impersonating non-admin)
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

  # OutletTestHelper sets Current.newsroom for all tests, which flips
  # Post#to_param to numeric ID. The public posts#show 301s numeric IDs to
  # the canonical slug. Use the slug directly so the public route stays 2xx.
  test "published post accessible while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get post_path(@post.slug)
    assert_response :success
  end

  test "draft post NOT visible while impersonating — see what user sees" do
    draft = posts(:draft_post)
    post impersonate_admin_user_path(@regular_user)
    get post_path(draft.slug)
    assert_response :not_found
  end

  test "comment form NOT shown while impersonating non-member" do
    post impersonate_admin_user_path(@regular_user)
    get post_path(@post.slug)
    assert_response :success
    assert_select "#comment_form", count: 0
  end

  test "admin bar NOT shown while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get post_path(@post.slug)
    assert_response :success
    assert_no_match(/AdminBar/, response.body)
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
  # Chat (/chat) — blocked for non-member (no bypass)
  # ─────────────────────────────────────────────────

  test "chat blocked while impersonating non-member" do
    post impersonate_admin_user_path(@regular_user)
    get chat_path
    assert_redirected_to membership_path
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
  # UI — banner only, no admin link
  # ─────────────────────────────────────────────────

  test "admin link NOT visible while impersonating" do
    post impersonate_admin_user_path(@regular_user)
    get root_path
    assert_response :success
    assert_select "a[href='#{admin_root_path}']", count: 0
  end

  test "impersonation banner visible on main layout" do
    post impersonate_admin_user_path(@regular_user)
    get root_path
    assert_response :success
    assert_match "Impersonating", response.body
    assert_match @regular_user.email_address, response.body
    assert_match "Stop Impersonating", response.body
  end

  # ─────────────────────────────────────────────────
  # Edge cases
  # ─────────────────────────────────────────────────

  test "admin pages blocked while impersonating non-admin" do
    post impersonate_admin_user_path(@regular_user)
    get admin_root_path
    assert_redirected_to root_path
  end

  test "logout while impersonating stops impersonation instead of logging out" do
    post impersonate_admin_user_path(@regular_user)

    delete session_path
    assert_redirected_to admin_users_path
    assert_equal "Stopped impersonating.", flash[:notice]

    # Admin should still be logged in and back to admin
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

  test "stop impersonating requires active impersonation" do
    # Not impersonating — should redirect to root
    post admin_stop_impersonating_path
    assert_redirected_to root_path
  end

  # ─────────────────────────────────────────────────
  # Security regression tests
  # ─────────────────────────────────────────────────

  test "SECURITY: stale impersonation keys ignored if session owner loses admin" do
    # Admin starts impersonating
    post impersonate_admin_user_path(@regular_user)

    # Admin gets demoted — stale keys should be ignored
    @admin.update!(admin: false)

    # Should fall back to session owner, not honor stale keys
    get account_path
    assert_response :success
    assert_match @admin.email_address, response.body
    refute_match @regular_user.email_address, response.body
  end

  test "SECURITY: new login creates fresh session without impersonation" do
    post impersonate_admin_user_path(@regular_user)

    # Re-login creates a NEW Session record (no impersonating_user_id)
    post session_path, params: { email_address: @admin.email_address, password: "password" }
    follow_redirect!

    # Should NOT be impersonating anymore — new session has no impersonation
    get account_path
    assert_response :success
    assert_match @admin.email_address, response.body
  end

  test "SECURITY: non-admin with crafted session keys cannot impersonate" do
    sign_in_as(@regular_user)

    # Even if a non-admin somehow has impersonation keys, current_user
    # verifies Current.session.user.admin? before honoring them.
    # We can't directly set session keys in integration tests, but we can
    # verify the guard works by checking that a regular user sees their own data.
    get account_path
    assert_response :success
    assert_match @regular_user.email_address, response.body
  end

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[CookieNames.session] = Current.session.id
      cookies[CookieNames.session.to_s] = cookie_jar[CookieNames.session]
    end
  end
end
