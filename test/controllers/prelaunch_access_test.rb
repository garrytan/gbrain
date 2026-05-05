# frozen_string_literal: true

require "test_helper"

# Exercises the Gated concern: when Current.outlet.gate is non-nil,
# anonymous visitors get the prelaunch page; the right code unlocks
# the outlet via the Gated::COOKIE; authenticated users bypass.
class PrelaunchAccessTest < ActionDispatch::IntegrationTest
  PRELAUNCH_COPY = /Enter the code/

  # ============================================
  # Without invite code - restricted access
  # ============================================

  test "homepage shows prelaunch page without invite code" do
    with_gate(code: "testcode", subhead: "Enter the code to continue.") do
      get root_path
      assert_response :success
      assert_select "p", PRELAUNCH_COPY
    end
  end

  test "agent_pass cookie does NOT bypass a SharedPassword gate" do
    # SharedPassword is the production wall on root.ycombinator.com
    # (Outlets::RootAccess#gate). The agent door's cookie must NOT
    # silently disable it. Default-deny on `Gates::Base#agent_bypassable?`
    # + no opt-in on SharedPassword makes the wall hold even when a
    # browser holds an unexpired agent_pass cookie.
    with_gate(code: "testcode", subhead: "Enter the code to continue.") do
      set_agent_pass_cookie
      get root_path
      assert_response :success
      assert_select "p", PRELAUNCH_COPY
    end
  end

  test "post show page is accessible without invite code" do
    post_record = posts(:published_post)
    with_gate(code: "testcode") do
      get post_path(post_record)
      assert_response :success
      assert_select "h1", post_record.title
    end
  end

  test "posts index redirects to prelaunch without invite code" do
    with_gate(code: "testcode", subhead: "Enter the code to continue.") do
      get posts_path
      assert_response :success
      assert_select "p", PRELAUNCH_COPY
    end
  end

  test "chat requires login, then shows prelaunch if no invite" do
    # Chat requires authentication, so redirects to login first
    with_gate(code: "testcode") do
      get chat_path
      assert_redirected_to new_session_path
    end
  end

  test "about us page is blocked without invite code" do
    with_gate(code: "testcode", subhead: "Enter the code to continue.") do
      get about_us_path
      assert_response :success
      assert_select "p", PRELAUNCH_COPY
    end
  end

  test "apply is blocked without invite code" do
    with_gate(code: "testcode", subhead: "Enter the code to continue.") do
      get apply_path
      assert_response :success
      assert_select "p", PRELAUNCH_COPY
    end
  end

  test "legacy registration redirects to apply" do
    with_gate(code: "testcode", subhead: "Enter the code to continue.") do
      get "/registration/new"
      assert_response :redirect
      follow_redirect!
      # In prelaunch mode, /apply shows the gate page
      assert_select "p", PRELAUNCH_COPY
    end
  end

  test "login page is reachable without invite code" do
    # Auth controllers (SessionsController, OauthController, MagicLinksController,
    # PasswordsController) skip :enforce_gate so users can sign in to satisfy
    # the gate's predicate. The gate still walls off content elsewhere.
    with_gate(code: "testcode", subhead: "Enter the code to continue.") do
      get new_session_path
      assert_response :success
      # Login form, NOT the prelaunch textbox.
      assert_select "p", text: PRELAUNCH_COPY, count: 0
    end
  end

  test "magic-link request endpoint is reachable without invite code" do
    with_gate(code: "testcode") do
      post magic_link_path, params: { email_address: "nope@example.com" }
      # MagicLinksController#create issues a redirect (success or not).
      # Either way it's not the prelaunch page.
      assert_response :redirect
    end
  end

  test "password reset page is reachable without invite code" do
    with_gate(code: "testcode") do
      get new_password_path
      assert_response :success
      assert_select "p", text: PRELAUNCH_COPY, count: 0
    end
  end

  test "Google OAuth start is reachable without invite code" do
    with_gate(code: "testcode") do
      get oauth_google_path
      # OauthController#google issues a redirect to Google.
      assert_response :redirect
    end
  end

  test "invite code submission is accessible without invite code" do
    with_gate(code: "realcode") do
      post invite_path, params: { code: "wrong" }
      assert_redirected_to root_path
    end
  end

  # ============================================
  # With invite code - full access
  # ============================================

  test "homepage shows full content with invite code" do
    set_gate_cookie("testcode")
    with_gate(code: "testcode") do
      get root_path
      assert_response :success
      assert_select "p", text: PRELAUNCH_COPY, count: 0
    end
  end

  test "posts index is accessible with invite code" do
    set_gate_cookie("testcode")
    with_gate(code: "testcode") do
      get posts_path
      assert_response :success
      assert_select "h1", "News Feed"
    end
  end

  test "about us page is accessible with invite code" do
    set_gate_cookie("testcode")
    with_gate(code: "testcode") do
      get about_us_path
      assert_response :success
    end
  end

  test "apply is accessible with invite code" do
    set_gate_cookie("testcode")
    with_gate(code: "testcode") do
      get apply_path
      assert_response :success
      assert_select "form"
    end
  end

  # ============================================
  # Invite code validation
  # ============================================

  test "correct invite code redirects, then subsequent GETs bypass the gate" do
    with_gate(code: "testcode123") do
      post invite_path, params: { code: "testcode123" }
      assert_redirected_to root_path
      # The cookie that was set is signed; behavior is what we verify —
      # the subsequent GET must skip the prelaunch page.
      get root_path
      assert_response :success
      assert_select "p", text: PRELAUNCH_COPY, count: 0
    end
  end

  test "incorrect invite code does not bypass the gate on subsequent GETs" do
    with_gate(code: "testcode123", subhead: "Enter the code to continue.") do
      post invite_path, params: { code: "wrongcode" }
      assert_redirected_to root_path
      get root_path
      assert_response :success
      assert_select "p", PRELAUNCH_COPY
    end
  end

  test "invite code comparison is case insensitive" do
    with_gate(code: "TestCode") do
      post invite_path, params: { code: "testcode" }
      assert_redirected_to root_path
      get root_path
      assert_response :success
      assert_select "p", text: PRELAUNCH_COPY, count: 0
    end
  end

  test "forged unsigned 'true' cookie does NOT bypass the gate" do
    # Pre-fix bug: setting `gated=true` via DevTools would pass the
    # predicate. Now the cookie must be signed-and-bound to the code.
    with_gate(code: "testcode", subhead: "Enter the code to continue.") do
      cookies[Gated::COOKIE] = "true"
      get root_path
      assert_response :success
      assert_select "p", PRELAUNCH_COPY
    end
  end

  # ============================================
  # Authenticated users bypass invite requirement
  # ============================================

  test "logged in user can access all pages without invite cookie" do
    with_gate(code: "testcode") do
      # Sign in (using the cookie to get past the gate to the login page)
      set_gate_cookie("testcode")
      user = users(:regular_user)
      sign_in_as(user)

      # Clear gate cookie to prove auth alone is sufficient
      cookies.delete(Gated::COOKIE)

      get posts_path
      assert_response :success
      assert_select "h1", "News Feed"

      get about_us_path
      assert_response :success
    end
  end

  # ============================================
  # No gate configured - no restrictions
  # ============================================

  test "all pages accessible when no gate is configured" do
    without_gate do
      get root_path
      assert_response :success
      assert_select "p", text: PRELAUNCH_COPY, count: 0

      get posts_path
      assert_response :success

      get about_us_path
      assert_response :success
    end
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
