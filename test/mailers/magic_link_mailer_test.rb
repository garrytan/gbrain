require "test_helper"

class MagicLinkMailerTest < ActionMailer::TestCase
  setup do
    @user = users(:regular_user)
    @token = "test-magic-link-token-123"
  end

  test "login_link renders without errors" do
    email = MagicLinkMailer.login_link(@user, @token)
    assert_nothing_raised { email.body.to_s }
  end

  test "login_link sends to correct recipient" do
    email = MagicLinkMailer.login_link(@user, @token)
    assert_equal [@user.email_address], email.to
  end

  test "login_link has correct subject" do
    email = MagicLinkMailer.login_link(@user, @token)
    assert_equal "Sign in to Garry's List", email.subject
  end

  test "login_link body contains magic link url with token" do
    email = MagicLinkMailer.login_link(@user, @token)
    # Use encoded to get the full email body including HTML parts
    body = email.html_part&.body&.to_s || email.body.encoded
    assert_includes body, @token
  end

  test "login_link sends from transactional subdomain" do
    email = MagicLinkMailer.login_link(@user, @token)
    assert_includes email.from.first, "@#{AppConstants.email_domain(:notifications)}"
  end

  test "login_link includes redirect_to param in URL when provided" do
    email = MagicLinkMailer.login_link(@user, @token, redirect_to: "/membership")
    body = email.html_part&.body&.to_s || email.body.encoded
    assert_includes body, "redirect_to=%2Fmembership"
  end

  test "login_link does NOT include List-Unsubscribe header" do
    email = MagicLinkMailer.login_link(@user, @token)
    assert_nil email["List-Unsubscribe"], "Transactional email should not have List-Unsubscribe"
  end

  test "login_link does not include redirect_to param when not provided" do
    email = MagicLinkMailer.login_link(@user, @token)
    body = email.html_part&.body&.to_s || email.body.encoded
    assert_no_match(/redirect_to/, body)
  end
end
