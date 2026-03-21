require "test_helper"

class SessionsControllerTest < ActionDispatch::IntegrationTest
  setup { @user = users(:regular_user) }

  test "new" do
    get new_session_path
    assert_response :success
  end

  test "create with valid credentials" do
    post session_path, params: { email_address: @user.email_address, password: "password" }

    assert_redirected_to root_path
    assert cookies[CookieNames.session]
  end

  test "create with invalid credentials" do
    post session_path, params: { email_address: @user.email_address, password: "wrong" }

    assert_redirected_to new_session_path
    assert_nil cookies[CookieNames.session]
  end

  test "create redirects blocked user to blocked page" do
    blocked = users(:blocked_user)
    post session_path, params: { email_address: blocked.email_address, password: "password" }

    assert_redirected_to blocked_path
    assert_nil cookies[CookieNames.session]
  end

  test "blocked user with active session is logged out on next request" do
    user = users(:regular_user)
    sign_in_as(user)
    session_record = Current.session

    # Simulate blocking while session is active
    user.update!(blocked_at: Time.current, blocked_by: users(:admin_user))

    get root_path
    # Session should be destroyed from DB
    assert_not Session.exists?(session_record.id)
  end

  test "create redirects force_password_reset user to set_password page" do
    user = users(:regular_user)
    user.update!(force_password_reset: true)

    post session_path, params: { email_address: user.email_address, password: "password" }

    assert_redirected_to set_password_account_path
    # Session IS started (user is logged in, just redirected to set password)
    assert cookies[CookieNames.session].present?
  end

  test "create does not redirect when force_password_reset is false" do
    user = users(:regular_user)
    assert_equal false, user.force_password_reset

    post session_path, params: { email_address: user.email_address, password: "password" }

    assert_redirected_to root_path
  end

  test "destroy" do
    sign_in_as(users(:regular_user))

    delete session_path

    assert_redirected_to root_path
    assert_empty cookies[CookieNames.session]
  end

  # ─── IP Tracking ────────────────────────────────────

  test "login updates last_sign_in_ip and sign_in_count" do
    user = users(:regular_user)
    assert_equal 0, user.sign_in_count

    GeoipService.stubs(:lookup).returns(nil)

    post session_path, params: { email_address: user.email_address, password: "password" }

    user.reload
    assert user.last_sign_in_ip.present?, "last_sign_in_ip should be set after login"
    assert_equal 1, user.sign_in_count
    assert user.last_sign_in_at.present?
  end

  test "login increments sign_in_count on subsequent logins" do
    user = users(:regular_user)
    user.update_columns(sign_in_count: 5)

    GeoipService.stubs(:lookup).returns(nil)

    post session_path, params: { email_address: user.email_address, password: "password" }

    assert_equal 6, user.reload.sign_in_count
  end

  test "login sets registration_ip as fallback if not already set" do
    user = users(:regular_user)
    assert_nil user.registration_ip

    GeoipService.stubs(:lookup).returns(nil)

    post session_path, params: { email_address: user.email_address, password: "password" }

    assert user.reload.registration_ip.present?, "registration_ip should be set as fallback on login"
  end

  test "login does not overwrite existing registration_ip" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "1.2.3.4")

    GeoipService.stubs(:lookup).returns(nil)

    post session_path, params: { email_address: user.email_address, password: "password" }

    assert_equal "1.2.3.4", user.reload.registration_ip
  end

  test "login resolves GeoIP and stores on session" do
    user = users(:regular_user)
    GeoipService.stubs(:lookup).returns({
      latitude: 37.7749,
      longitude: -122.4194,
      city: "San Francisco",
      country: "US"
    })

    post session_path, params: { email_address: user.email_address, password: "password" }

    session = user.sessions.order(created_at: :desc).first
    assert_equal "San Francisco", session.login_city
    assert_equal "US", session.login_country
    assert_in_delta 37.7749, session.login_latitude.to_f, 0.001
    assert_in_delta(-122.4194, session.login_longitude.to_f, 0.001)
  end

  test "login works even when GeoIP returns nil" do
    user = users(:regular_user)
    GeoipService.stubs(:lookup).returns(nil)

    post session_path, params: { email_address: user.email_address, password: "password" }

    assert_redirected_to root_path
    session = user.sessions.order(created_at: :desc).first
    assert_nil session.login_city
  end

  # ─── Session Expiry ─────────────────────────────────

  test "expired session (older than 30 days) is destroyed on next request" do
    user = users(:regular_user)
    sign_in_as(user)
    session_record = Current.session

    # Age the session past 30 days
    session_record.update_columns(created_at: 31.days.ago)

    # Hit a protected endpoint (account requires authentication)
    get account_path

    assert_not Session.exists?(session_record.id), "Expired session should be destroyed"
    assert_redirected_to new_session_path
  end

  test "session just under 30 days old is still valid" do
    user = users(:regular_user)
    sign_in_as(user)
    session_record = Current.session

    session_record.update_columns(created_at: 29.days.ago)

    get account_path

    assert Session.exists?(session_record.id), "Session under 30 days should still be valid"
    assert_response :success
  end

  test "destroy deletes ALL sessions for user (sign out everywhere)" do
    user = users(:regular_user)
    # Create 3 sessions to simulate multiple devices
    user.sessions.create!(user_agent: "Browser A", ip_address: "1.1.1.1")
    user.sessions.create!(user_agent: "Browser B", ip_address: "2.2.2.2")
    assert user.sessions.count >= 2

    sign_in_as(user)
    total_before = user.sessions.count

    delete session_path

    assert_equal 0, user.sessions.reload.count, "Logout should destroy all sessions for the user"
  end
end
