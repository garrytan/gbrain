require "test_helper"

class SessionsControllerTest < ActionDispatch::IntegrationTest
  setup { @user = User.take }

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
    sign_in_as(User.take)

    delete session_path

    assert_redirected_to root_path
    assert_empty cookies[CookieNames.session]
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
