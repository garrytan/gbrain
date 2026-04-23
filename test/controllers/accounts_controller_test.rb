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
    assert_select "h2", /Profile/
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
    patch account_path, params: { user: { email_frequency: "off" } }
    assert_redirected_to account_path
    @user.reload
    assert_equal "off", @user.email_frequency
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

  test "set password for user with no password" do
    # Create a user with no password (magic link / OAuth sign-up)
    no_pw_user = User.create!(
      email_address: "nopw#{SecureRandom.hex(4)}@example.com",
      name: "No Password User"
    )
    no_pw_user.update_column(:password_digest, nil)

    # Sign in directly (bypass password auth)
    post session_path, params: { email_address: no_pw_user.email_address, password: "password" }
    # That won't work with nil digest, so use magic link approach
    token = no_pw_user.generate_token_for(:magic_link)
    get magic_link_token_path(token: token)

    patch update_password_account_path, params: {
      user: { password: "mynewpassword123" }
    }

    assert_redirected_to account_path
    assert_equal "Password set.", flash[:notice]
    no_pw_user.reload
    assert no_pw_user.authenticate("mynewpassword123")
  end

  test "set password does not require current password when none set" do
    no_pw_user = User.create!(
      email_address: "nopw2#{SecureRandom.hex(4)}@example.com",
      name: "No Password User 2"
    )
    no_pw_user.update_column(:password_digest, nil)

    token = no_pw_user.generate_token_for(:magic_link)
    get magic_link_token_path(token: token)

    # No current_password param at all — should succeed
    patch update_password_account_path, params: {
      user: { password: "brandnewpass" }
    }

    assert_redirected_to account_path
    no_pw_user.reload
    assert no_pw_user.authenticate("brandnewpass")
  end

  test "shows Set Password form when no password set" do
    no_pw_user = User.create!(
      email_address: "nopw3#{SecureRandom.hex(4)}@example.com",
      name: "No Password User 3"
    )
    no_pw_user.update_column(:password_digest, nil)

    token = no_pw_user.generate_token_for(:magic_link)
    get magic_link_token_path(token: token)

    get account_path
    assert_response :success
    assert_select "h2", /Set Password/
    assert_select "input#current_password", false, "Should not show current password field"
  end

  test "shows Change Password form when password is set" do
    sign_in_as @user
    get account_path
    assert_response :success
    assert_select "h2", /Change Password/
    assert_select "input#current_password", true
  end

  test "after setting password, changing it requires current password" do
    no_pw_user = User.create!(
      email_address: "nopw4#{SecureRandom.hex(4)}@example.com",
      name: "No Password User 4"
    )
    no_pw_user.update_column(:password_digest, nil)

    token = no_pw_user.generate_token_for(:magic_link)
    get magic_link_token_path(token: token)

    # Set initial password
    patch update_password_account_path, params: {
      user: { password: "firstpassword" }
    }
    assert_redirected_to account_path

    # Now try to change without current password — should fail
    patch update_password_account_path, params: {
      user: { password: "secondpassword" }
    }
    assert_response :unprocessable_entity

    # With correct current password — should succeed
    patch update_password_account_path, params: {
      current_password: "firstpassword",
      user: { password: "secondpassword" }
    }
    assert_redirected_to account_path
    assert_equal "Password updated.", flash[:notice]
    no_pw_user.reload
    assert no_pw_user.authenticate("secondpassword")
  end

  # ─── Force password reset ──────────────────────────────────

  test "update_password clears force_password_reset flag and redirects home" do
    @user.update!(force_password_reset: true)
    sign_in_as @user

    patch update_password_account_path, params: {
      user: { password: "newpassword789", password_confirmation: "newpassword789" }
    }

    assert_redirected_to root_path
    assert_match "Welcome to Garry's List", flash[:notice]
    @user.reload
    assert_equal false, @user.force_password_reset
  end

  test "force_password_reset user can set password without current password" do
    # Simulate discovered user: has random password_digest + force_password_reset
    discovered = User.create!(
      email_address: "discovered#{SecureRandom.hex(4)}@example.com",
      name: "Discovered User",
      password: SecureRandom.hex(32),
      force_password_reset: true,
      discovered_via: "inbox_cc",
      discovered_at: Time.current
    )

    # Log in via magic link (they don't know their random password)
    token = discovered.generate_token_for(:magic_link)
    get magic_link_token_path(token: token)
    assert_redirected_to set_password_account_path

    # Set password WITHOUT providing current_password
    patch update_password_account_path, params: {
      user: { password: "mychosenpassword" }
    }

    assert_redirected_to root_path
    assert_match "Welcome to Garry's List", flash[:notice]
    discovered.reload
    assert discovered.authenticate("mychosenpassword"), "New password should work"
    assert_equal false, discovered.force_password_reset, "Flag should be cleared"
    assert_nil discovered.discovered_via, "Should no longer be discovered"
  end

  test "set_password renders dedicated page for force_password_reset user" do
    @user.update!(force_password_reset: true)
    sign_in_as @user

    get set_password_account_path
    assert_response :success
    assert_match "Choose a password", response.body
    assert_match "Skip for now", response.body
  end

  test "set_password redirects to account for normal user" do
    sign_in_as @user

    get set_password_account_path
    assert_redirected_to account_path
  end

  test "update_password does not touch force_password_reset when already false" do
    assert_equal false, @user.force_password_reset
    sign_in_as @user

    patch update_password_account_path, params: {
      current_password: "password",
      user: { password: "newpassword789", password_confirmation: "newpassword789" }
    }

    assert_redirected_to account_path
    @user.reload
    assert_equal false, @user.force_password_reset
  end

  # ─── Connected Accounts scope (personal-only) ───────────────

  test "show displays personal X connection, not org connection" do
    admin = users(:admin_user)
    admin.membership || admin.create_membership!(status: "draft")
    org = organizations(:garrys_list)

    # Admin has both personal and org X connections
    admin.social_connections.create!(
      provider: "x", uid: "personal_uid", username: "garrytan",
      verified_at: Time.current
    )
    org.social_connections.create!(
      user: admin, provider: "x", uid: "org_uid", username: "garryslist_org",
      verified_at: Time.current
    )

    sign_in_as(admin)
    get account_path
    assert_response :success

    # Personal username should appear, org username should not
    assert_match "@garrytan", response.body
    refute_match "garryslist_org", response.body
  end

  # ─── Edge cases ──────────────────────────────────────────────

  test "set password with blank password is a no-op" do
    no_pw_user = User.create!(
      email_address: "nopw5#{SecureRandom.hex(4)}@example.com",
      name: "No Password User 5"
    )
    no_pw_user.update_column(:password_digest, nil)

    token = no_pw_user.generate_token_for(:magic_link)
    get magic_link_token_path(token: token)

    patch update_password_account_path, params: {
      user: { password: "" }
    }
    # Blank password is ignored by has_secure_password — no change
    assert_redirected_to account_path
    no_pw_user.reload
    assert_nil no_pw_user.password_digest
  end

  # ─── Email preference toggles ─────────────────────────

  test "update turning off marketing_notifications also flips comment_notifications off" do
    sign_in_as(@user)
    @user.update!(marketing_notifications: true, comment_notifications: true)

    patch account_path, params: { user: { marketing_notifications: "0" } }

    @user.reload
    assert_not @user.marketing_notifications
    assert_not @user.comment_notifications
  end

  test "update turning off marketing_notifications destroys comment_subscriptions" do
    sign_in_as(@user)
    post = posts(:published_post)
    CommentSubscription.create!(user: @user, post: post)

    patch account_path, params: { user: { marketing_notifications: "0" } }

    assert_equal 0, @user.reload.comment_subscriptions.count
  end

  test "update turning on marketing_notifications also flips comment_notifications on" do
    sign_in_as(@user)
    @user.update!(marketing_notifications: false, comment_notifications: false)

    patch account_path, params: { user: { marketing_notifications: "1" } }

    @user.reload
    assert @user.marketing_notifications
    assert @user.comment_notifications
  end

  test "update event_notifications toggle works independently" do
    sign_in_as(@user)
    patch account_path, params: { user: { event_notifications: "0" } }
    assert_not @user.reload.event_notifications
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
