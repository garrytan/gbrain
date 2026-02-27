# frozen_string_literal: true

require "test_helper"

class PrelaunchAccessTest < ActionDispatch::IntegrationTest
  setup do
    # Enable prelaunch mode for all tests
    Rails.application.config.prelaunch_mode = true
  end

  teardown do
    # Disable prelaunch mode after tests
    Rails.application.config.prelaunch_mode = false
  end

  # ============================================
  # Without invite code - restricted access
  # ============================================

  test "homepage shows prelaunch page without invite code" do
    get root_path
    assert_response :success
    assert_select "p", /under construction/
  end

  test "post show page is accessible without invite code" do
    post_record = posts(:published_post)
    get post_path(post_record)
    assert_response :success
    assert_select "h1", post_record.title
  end

  test "posts index redirects to prelaunch without invite code" do
    get posts_path
    assert_response :success
    assert_select "p", /under construction/
  end

  test "chat requires login, then shows prelaunch if no invite" do
    # Chat requires authentication, so redirects to login first
    get chat_path
    assert_redirected_to new_session_path
  end

  test "about us page is blocked without invite code" do
    get about_us_path
    assert_response :success
    assert_select "p", /under construction/
  end

  test "apply is blocked without invite code" do
    get apply_path
    assert_response :success
    assert_select "p", /under construction/
  end

  test "legacy registration redirects to apply" do
    get "/registration/new"
    assert_response :redirect
    follow_redirect!
    # In prelaunch mode, /apply shows under construction
    assert_select "p", /under construction/
  end

  test "login page shows prelaunch without invite code" do
    get new_session_path
    assert_response :success
    assert_select "p", /under construction/
  end

  test "invite code submission is accessible without invite code" do
    ENV["INVITE_CODE"] = "realcode"
    post invite_path, params: { code: "wrong" }
    assert_redirected_to root_path
  ensure
    ENV["INVITE_CODE"] = nil
  end

  # ============================================
  # With invite code - full access
  # ============================================

  test "homepage shows full content with invite code" do
    cookies[CookieNames.invited] = "true"
    get root_path
    assert_response :success
    assert_select "p", text: /under construction/, count: 0
  end

  test "posts index is accessible with invite code" do
    cookies[CookieNames.invited] = "true"
    get posts_path
    assert_response :success
    assert_select "h1", "News Feed"
  end

  test "about us page is accessible with invite code" do
    cookies[CookieNames.invited] = "true"
    get about_us_path
    assert_response :success
  end

  test "apply is accessible with invite code" do
    cookies[CookieNames.invited] = "true"
    get apply_path
    assert_response :success
    assert_select "form"
  end

  # ============================================
  # Invite code validation
  # ============================================

  test "correct invite code sets cookie and redirects" do
    ENV["INVITE_CODE"] = "testcode123"
    post invite_path, params: { code: "testcode123" }
    assert_redirected_to root_path
    assert_equal "true", cookies[CookieNames.invited]
  ensure
    ENV["INVITE_CODE"] = nil
  end

  test "incorrect invite code does not set cookie" do
    ENV["INVITE_CODE"] = "testcode123"
    post invite_path, params: { code: "wrongcode" }
    assert_redirected_to root_path
    assert_nil cookies[CookieNames.invited]
  ensure
    ENV["INVITE_CODE"] = nil
  end

  test "invite code comparison is case insensitive" do
    ENV["INVITE_CODE"] = "TestCode"
    post invite_path, params: { code: "testcode" }
    assert_redirected_to root_path
    assert_equal "true", cookies[CookieNames.invited]
  ensure
    ENV["INVITE_CODE"] = nil
  end

  # ============================================
  # Authenticated users bypass invite requirement
  # ============================================

  test "logged in user can access all pages without invite cookie" do
    # User needs invite to log in, but once logged in they don't need the cookie
    cookies[CookieNames.invited] = "true"
    user = users(:regular_user)
    sign_in_as(user)

    # Clear invite cookie to prove auth alone is sufficient
    cookies.delete(CookieNames.invited)

    get posts_path
    assert_response :success
    assert_select "h1", "News Feed"

    get about_us_path
    assert_response :success
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  # ============================================
  # Prelaunch mode disabled - no restrictions
  # ============================================

  test "all pages accessible when prelaunch mode is disabled" do
    Rails.application.config.prelaunch_mode = false

    get root_path
    assert_response :success
    assert_select "p", text: /under construction/, count: 0

    get posts_path
    assert_response :success

    get about_us_path
    assert_response :success
  end
end
