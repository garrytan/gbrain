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

  test "login_link from address" do
    email = MagicLinkMailer.login_link(@user, @token)
    assert email.from.present?
  end
end
