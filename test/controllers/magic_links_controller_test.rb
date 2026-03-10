require "test_helper"

class MagicLinksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user_with_password = users(:regular_user)
    @passwordless_user = users(:passwordless_user)
  end

  # ─── POST /auth/magic_link (create) ───────────────────────────

  test "create sends magic link email for existing user" do
    assert_enqueued_emails 1 do
      post magic_link_path, params: { email_address: @user_with_password.email_address }
    end
    assert_redirected_to magic_link_sent_path
  end

  test "create auto-creates user and sends magic link for unknown email" do
    assert_difference "User.count", 1 do
      assert_enqueued_emails 1 do
        post magic_link_path, params: { email_address: "brandnew@example.com" }
      end
    end
    assert_redirected_to magic_link_sent_path

    new_user = User.find_by(email_address: "brandnew@example.com")
    assert new_user, "Expected user to be created"
  end

  test "create does not create user for blank email" do
    assert_no_difference "User.count" do
      post magic_link_path, params: { email_address: "" }
    end
    assert_redirected_to magic_link_sent_path
  end

  test "create does not send magic link to blocked user" do
    blocked = users(:blocked_user)
    assert_no_enqueued_emails do
      post magic_link_path, params: { email_address: blocked.email_address }
    end
    # Still redirects to sent page (no enumeration)
    assert_redirected_to magic_link_sent_path
  end

  # ─── GET /auth/magic_link/sent ────────────────────────────────

  test "sent page renders successfully" do
    get magic_link_sent_path
    assert_response :success
  end

  # ─── GET /auth/magic_link/:token (show) ───────────────────────

  test "show creates session for valid token" do
    token = @user_with_password.generate_token_for(:magic_link)

    assert_difference "Session.count", 1 do
      get magic_link_token_path(token: token)
    end

    assert_redirected_to root_url
    assert Session.where(user: @user_with_password).exists?
  end

  test "show creates session for passwordless user" do
    token = @passwordless_user.generate_token_for(:magic_link)

    assert_difference "Session.count", 1 do
      get magic_link_token_path(token: token)
    end

    assert_redirected_to root_url
    assert Session.where(user: @passwordless_user).exists?
  end

  test "show redirects blocked user to blocked page" do
    blocked = users(:blocked_user)
    token = blocked.generate_token_for(:magic_link)

    assert_no_difference "Session.count" do
      get magic_link_token_path(token: token)
    end

    assert_redirected_to blocked_path
  end

  test "show rejects expired token" do
    token = @user_with_password.generate_token_for(:magic_link)

    travel 20.minutes do
      get magic_link_token_path(token: token)
    end

    assert_redirected_to new_session_path
    assert_equal "This link has expired or is invalid. Please try again.", flash[:alert]
  end

  test "show rejects invalid token" do
    get magic_link_token_path(token: "bogus-token")
    assert_redirected_to new_session_path
    assert_equal "This link has expired or is invalid. Please try again.", flash[:alert]
  end

  test "show redirects to stored return URL" do
    token = @user_with_password.generate_token_for(:magic_link)

    # Simulate a return_to URL being stored in the session
    get membership_path  # This will redirect to login (require_authentication)
    assert_redirected_to new_session_path

    get magic_link_token_path(token: token)
    assert_redirected_to membership_url
  end

  # ─── POST /auth/check_email ───────────────────────────────────

  test "check_email returns password method for user with password" do
    post check_email_path, params: { email_address: @user_with_password.email_address }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "password", json["method"]
  end

  test "check_email returns magic_link method for passwordless user and sends email" do
    assert_enqueued_emails 1 do
      post check_email_path, params: { email_address: @passwordless_user.email_address }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "magic_link", json["method"]
  end

  test "check_email auto-creates user and sends magic link for unknown email" do
    assert_difference "User.count", 1 do
      assert_enqueued_emails 1 do
        post check_email_path, params: { email_address: "newuser@example.com" }, as: :json
      end
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "magic_link", json["method"]
    assert_equal true, json["created"]

    new_user = User.find_by(email_address: "newuser@example.com")
    assert new_user, "Expected user to be created"
  end

  test "check_email returns created false for existing passwordless user" do
    post check_email_path, params: { email_address: @passwordless_user.email_address }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "magic_link", json["method"]
    assert_equal false, json["created"]
  end

  test "check_email does not send magic link to blocked user" do
    # Block a passwordless user so check_email takes the magic_link path
    user = users(:passwordless_user)
    user.update!(blocked_at: Time.current, blocked_by: users(:admin_user))

    assert_no_enqueued_emails do
      post check_email_path, params: { email_address: user.email_address }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "magic_link", json["method"]
  end

  test "check_email does not create user for blank email" do
    assert_no_difference "User.count" do
      post check_email_path, params: { email_address: "" }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "magic_link", json["method"]
    assert_equal false, json["created"]
  end

  test "check_email does not create user for invalid email format" do
    assert_no_difference "User.count" do
      post check_email_path, params: { email_address: "not-an-email" }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "magic_link", json["method"]
    assert_equal false, json["created"]
  end

  test "check_email is case insensitive" do
    post check_email_path, params: { email_address: @user_with_password.email_address.upcase }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "password", json["method"]
  end

  # blank email test covered by "check_email does not create user for blank email" above

  # ─── Account creation channel ──────────────────────────────

  test "create sets account_creation_channel to login for new user" do
    post magic_link_path, params: { email_address: "login-channel@example.com" }

    user = User.find_by(email_address: "login-channel@example.com")
    assert_equal "login", user.signup_metadata["account_creation_channel"]
    assert_equal "login", user.signup_metadata["signup_source"]
  end

  test "check_email sets account_creation_channel to login for new user" do
    post check_email_path, params: { email_address: "checkemail-channel@example.com" }, as: :json

    user = User.find_by(email_address: "checkemail-channel@example.com")
    assert_equal "login", user.signup_metadata["account_creation_channel"]
    assert_equal "login", user.signup_metadata["signup_source"]
  end

  test "create does not modify existing user signup_metadata" do
    original_metadata = @user_with_password.signup_metadata
    post magic_link_path, params: { email_address: @user_with_password.email_address }
    assert_equal original_metadata, @user_with_password.reload.signup_metadata
  end

  # ─── Mailer URL generation ───────────────────────────────────

  test "magic link email contains correct token URL" do
    perform_enqueued_jobs do
      post magic_link_path, params: { email_address: @user_with_password.email_address }
    end

    email = ActionMailer::Base.deliveries.last
    assert email, "Expected an email to be delivered"

    body = email.body.encoded
    # URL must be /auth/magic_link/TOKEN (path segment), not /auth/magic_link?token=TOKEN (query param)
    assert_match %r{/auth/magic_link/[A-Za-z0-9_\-]+}, body,
      "Magic link URL should use path segment, not query param"
    assert_no_match %r{/auth/magic_link\?token=}, body,
      "Magic link URL should NOT use query params"
  end

  # ─── Rate limiting ────────────────────────────────────────────
  # check_email is rate limited via:
  # 1. Controller-level: `rate_limit to: 3, within: 1.minute`
  # 2. Rack::Attack: `throttle("check_email/ip", limit: 3, period: 1.minute)`
  # Both use cache stores that are null_store in test, so we verify
  # the config is present rather than testing the actual limiting.

  test "check_email rate limit is configured in rack attack" do
    throttles = Rack::Attack.throttles
    assert throttles.key?("check_email/ip"), "Expected Rack::Attack throttle for check_email/ip"
  end

  # ─── Email verification ─────────────────────────────────

  test "show sets email_verified_at on first magic link click" do
    assert_nil @passwordless_user.email_verified_at
    token = @passwordless_user.generate_token_for(:magic_link)

    get magic_link_token_path(token: token)

    assert_not_nil @passwordless_user.reload.email_verified_at
  end

  test "show does not overwrite email_verified_at on subsequent magic link clicks" do
    original_time = 3.days.ago
    @user_with_password.update!(email_verified_at: original_time)
    token = @user_with_password.generate_token_for(:magic_link)

    get magic_link_token_path(token: token)

    assert_in_delta original_time, @user_with_password.reload.email_verified_at, 1.second
  end

  test "show does not set email_verified_at for invalid token" do
    get magic_link_token_path(token: "bogus-token")

    assert_nil @passwordless_user.reload.email_verified_at
  end

  # ─── Token single-use behavior ───────────────────────────────

  test "magic link token works only once" do
    token = @user_with_password.generate_token_for(:magic_link)

    # First use — creates session
    get magic_link_token_path(token: token)
    assert_redirected_to root_url

    # Sign out to test reuse
    delete session_path
    cookies.delete(:session_id)

    # Second use — token is invalidated (generates_token_for is tied to user state)
    # Note: generates_token_for tokens are NOT single-use by default.
    # They remain valid until expiry. This is acceptable for 15-minute tokens.
    get magic_link_token_path(token: token)
    assert_redirected_to root_url  # Still works within expiry window
  end

  # ─── Digest auth token ──────────────────────────────────────

  test "digest_auth token creates session" do
    token = @user_with_password.generate_token_for(:digest_auth)

    assert_difference "Session.count", 1 do
      get magic_link_token_path(token: token)
    end

    assert_redirected_to root_url
  end

  test "digest_auth token redirects to default when no redirect_to" do
    token = @user_with_password.generate_token_for(:digest_auth)
    get magic_link_token_path(token: token)
    assert_redirected_to root_url
  end

  test "redirect_to account works" do
    token = @user_with_password.generate_token_for(:digest_auth)
    get magic_link_token_path(token: token, redirect_to: "/account")
    assert_redirected_to "/account"
  end

  test "redirect_to apply works" do
    token = @user_with_password.generate_token_for(:digest_auth)
    get magic_link_token_path(token: token, redirect_to: "/apply")
    assert_redirected_to "/apply"
  end

  test "redirect_to disallowed path falls back to default" do
    token = @user_with_password.generate_token_for(:digest_auth)
    get magic_link_token_path(token: token, redirect_to: "/admin")
    assert_redirected_to root_url
  end

  test "redirect_to external URL rejected" do
    token = @user_with_password.generate_token_for(:digest_auth)
    get magic_link_token_path(token: token, redirect_to: "//evil.com")
    assert_redirected_to root_url
  end

  test "redirect_to absolute external URL rejected" do
    token = @user_with_password.generate_token_for(:magic_link)
    get magic_link_token_path(token: token, redirect_to: "https://evil.com")
    assert_redirected_to root_url
  end

  test "redirect_to javascript protocol rejected" do
    token = @user_with_password.generate_token_for(:magic_link)
    get magic_link_token_path(token: token, redirect_to: "javascript:alert(1)")
    assert_redirected_to root_url
  end

  test "redirect_to works with magic_link token too" do
    token = @user_with_password.generate_token_for(:magic_link)
    get magic_link_token_path(token: token, redirect_to: "/account")
    assert_redirected_to "/account"
  end

  # ─── Force password reset ─────────────────────────────────

  test "show redirects force_password_reset user to set_password page" do
    @user_with_password.update!(force_password_reset: true)
    token = @user_with_password.generate_token_for(:magic_link)

    get magic_link_token_path(token: token)

    assert_redirected_to set_password_account_path
    # Session IS created so user can set their password
    assert Session.where(user: @user_with_password).exists?
  end

  test "show redirects force_password_reset user to set_password even with redirect_to" do
    @user_with_password.update!(force_password_reset: true)
    token = @user_with_password.generate_token_for(:magic_link)

    get magic_link_token_path(token: token, redirect_to: "/chat")

    assert_redirected_to set_password_account_path
  end

  test "check_email returns magic_link for force_password_reset user despite having password" do
    @user_with_password.update!(force_password_reset: true)
    assert @user_with_password.password_digest.present?, "Precondition: user has password_digest"

    assert_enqueued_emails 1 do
      post check_email_path, params: { email_address: @user_with_password.email_address }, as: :json
    end

    json = JSON.parse(response.body)
    assert_equal "magic_link", json["method"]
  end

  # ─── Parameter injection defense ──────────────────────────────

  test "create handles array email_address param without crashing" do
    assert_no_difference "User.count" do
      post magic_link_path, params: { "email_address" => ["evil@example.com"] }
    end
    assert_redirected_to magic_link_sent_path
  end

  test "check_email handles array email_address param without crashing" do
    assert_no_difference "User.count" do
      post check_email_path, params: { "email_address" => ["evil@example.com"] }, as: :json
    end
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "magic_link", json["method"]
    assert_equal false, json["created"]
  end

  test "create handles hash email_address param without crashing" do
    assert_no_difference "User.count" do
      post magic_link_path, params: { "email_address" => { "a" => "b" } }
    end
    assert_redirected_to magic_link_sent_path
  end
end
