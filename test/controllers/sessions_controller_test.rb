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
    assert cookies[:session_id]
  end

  test "create with invalid credentials" do
    post session_path, params: { email_address: @user.email_address, password: "wrong" }

    assert_redirected_to new_session_path
    assert_nil cookies[:session_id]
  end

  test "create redirects blocked user to blocked page" do
    blocked = users(:blocked_user)
    post session_path, params: { email_address: blocked.email_address, password: "password" }

    assert_redirected_to blocked_path
    assert_nil cookies[:session_id]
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

  test "create redirects force_password_reset user to account path" do
    user = users(:regular_user)
    user.update!(force_password_reset: true)

    post session_path, params: { email_address: user.email_address, password: "password" }

    assert_redirected_to account_path
    assert_equal "Please choose a new password.", flash[:alert]
    # Session IS started (user is logged in, just redirected to change password)
    assert cookies[:session_id].present?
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
    assert_empty cookies[:session_id]
  end
end
