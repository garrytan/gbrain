require "test_helper"

class AccountsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:verified_user)
    # Disable prelaunch mode for these tests
    Rails.application.config.prelaunch_mode = false
  end

  teardown do
    Rails.application.config.prelaunch_mode = false
  end

  # Authentication
  test "show requires authentication" do
    get account_path
    assert_redirected_to new_session_path
  end

  test "update requires authentication" do
    patch account_path, params: { user: { name: "New Name" } }
    assert_redirected_to new_session_path
  end

  test "update_password requires authentication" do
    patch update_password_account_path, params: { user: { password: "newpassword123" } }
    assert_redirected_to new_session_path
  end

  # Show
  test "show renders account settings page" do
    sign_in_as @user
    get account_path
    assert_response :success
    assert_select "h2", /Account Settings/
  end

  test "show displays user email" do
    sign_in_as @user
    get account_path
    assert_response :success
    assert_match @user.email_address, response.body
  end

  # Update profile
  test "update changes user name" do
    sign_in_as @user
    patch account_path, params: { user: { name: "Updated Name" } }
    assert_redirected_to account_path
    @user.reload
    assert_equal "Updated Name", @user.name
  end

  test "update changes social handles" do
    sign_in_as @user
    patch account_path, params: {
      user: {
        x_handle: "testhandle",
        threads_handle: "threadsy",
        instagram_handle: "instatest"
      }
    }
    assert_redirected_to account_path
    @user.reload
    assert_equal "testhandle", @user.x_handle
    assert_equal "threadsy", @user.threads_handle
    assert_equal "instatest", @user.instagram_handle
  end

  test "update changes email frequency" do
    sign_in_as @user
    patch account_path, params: { user: { email_frequency: "daily" } }
    assert_redirected_to account_path
    @user.reload
    assert_equal "daily", @user.email_frequency
  end

  test "update changes public profile setting" do
    sign_in_as @user
    patch account_path, params: { user: { public_profile: false } }
    assert_redirected_to account_path
    @user.reload
    assert_equal false, @user.public_profile
  end

  test "update rejects invalid email frequency" do
    sign_in_as @user
    patch account_path, params: { user: { email_frequency: "hourly" } }
    assert_response :unprocessable_entity
  end

  # Password change
  test "update_password changes password with correct current password" do
    # Use fixture user with known password "password"
    sign_in_as @user

    patch update_password_account_path, params: {
      current_password: "password",
      user: {
        password: "newpassword456",
        password_confirmation: "newpassword456"
      }
    }

    assert_redirected_to account_path
    assert_equal "Password updated.", flash[:notice]

    # Verify new password works
    @user.reload
    assert @user.authenticate("newpassword456")
  end

  test "update_password fails with incorrect current password" do
    sign_in_as @user

    patch update_password_account_path, params: {
      current_password: "wrongpassword",
      user: {
        password: "newpassword456",
        password_confirmation: "newpassword456"
      }
    }

    assert_response :unprocessable_entity
  end

  test "update_password fails for OAuth users" do
    oauth_user = User.create!(
      email_address: "oauth#{SecureRandom.hex(4)}@example.com",
      name: "OAuth User",
      provider: "google",
      uid: SecureRandom.hex(8),
      password: "password"  # Same as fixture password for sign_in
    )

    # Sign in via normal flow (OAuth users can still sign in with password in tests)
    sign_in_as oauth_user

    patch update_password_account_path, params: {
      current_password: "anything",
      user: { password: "newpassword" }
    }

    assert_redirected_to account_path
    assert_equal "Password cannot be changed for OAuth accounts.", flash[:alert]
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
