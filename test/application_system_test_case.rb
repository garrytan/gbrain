require "test_helper"

class ApplicationSystemTestCase < ActionDispatch::SystemTestCase
  driven_by :selenium, using: :headless_chrome, screen_size: [1400, 1400]

  # Sign in as a user for system tests
  def sign_in(user)
    # For Rails 8 built-in auth, we need to go through the login form
    visit new_session_path
    fill_in "Email", with: user.email_address
    fill_in "Password", with: "password"  # Standard fixture password
    click_button "Sign in"

    # Wait for redirect after login
    assert_no_selector "h1", text: "Sign in", wait: 5
  end

  # Sign in as admin
  def sign_in_as_admin
    sign_in(users(:admin_user))
  end
end
