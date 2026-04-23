require "test_helper"

class ApplicationSystemTestCase < ActionDispatch::SystemTestCase
  include ActiveJob::TestHelper

  driven_by :selenium, using: :headless_chrome, screen_size: [1400, 1400]

  # Sign in as a user for system tests
  # Two-step login: email first → Continue → password → Sign in
  def sign_in(user)
    visit new_session_path
    fill_in "Email", with: user.email_address
    click_button "Continue"

    assert_selector "input[type='password']", wait: 5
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
