require "test_helper"

class PasswordsMailerTest < ActionMailer::TestCase
  test "reset sends from transactional subdomain" do
    user = users(:regular_user)
    email = PasswordsMailer.reset(user)
    assert_includes email.from.first, "@#{AppConstants.email_domain(:notifications)}"
  end

  test "reset does NOT include List-Unsubscribe header" do
    user = users(:regular_user)
    email = PasswordsMailer.reset(user)
    assert_nil email["List-Unsubscribe"], "Transactional email should not have List-Unsubscribe"
  end
end
