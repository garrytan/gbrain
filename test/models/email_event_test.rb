require "test_helper"

class EmailEventTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
  end

  test "normalizes email address to lowercase" do
    event = EmailEvent.new(email_address: " FOO@EXAMPLE.COM ", event_type: "sent")
    assert_equal "foo@example.com", event.email_address
  end

  test "validates event_type inclusion" do
    event = EmailEvent.new(email_address: "test@example.com", event_type: "invalid")
    assert_not event.valid?
    assert_includes event.errors[:event_type], "is not included in the list"
  end

  test "validates presence of email_address" do
    event = EmailEvent.new(event_type: "sent")
    assert_not event.valid?
    assert_includes event.errors[:email_address], "can't be blank"
  end

  test "bounced? returns false when no events" do
    assert_not EmailEvent.bounced?("nobody@example.com")
  end

  test "bounced? returns true after bounce event" do
    EmailEvent.create!(email_address: @user.email_address, event_type: "bounced", user: @user)
    assert EmailEvent.bounced?(@user.email_address)
  end

  test "bounced? returns false after delivery following bounce" do
    EmailEvent.create!(email_address: @user.email_address, event_type: "bounced", user: @user)
    EmailEvent.create!(email_address: @user.email_address, event_type: "delivered", user: @user)
    assert_not EmailEvent.bounced?(@user.email_address)
  end

  test "bounced? returns true after complaint" do
    EmailEvent.create!(email_address: @user.email_address, event_type: "complained", user: @user)
    assert EmailEvent.bounced?(@user.email_address)
  end

  test "clear_bounce! creates synthetic delivered event" do
    EmailEvent.create!(email_address: @user.email_address, event_type: "bounced", user: @user)
    assert EmailEvent.bounced?(@user.email_address)

    EmailEvent.clear_bounce!(@user.email_address, cleared_by: "admin@example.com")
    assert_not EmailEvent.bounced?(@user.email_address)

    cleared = EmailEvent.where(email_address: @user.email_address, event_type: "delivered").last
    assert cleared.payload["synthetic"]
    assert_equal "admin@example.com", cleared.payload["cleared_by"]
  end

  test "bounced? returns false after click following bounce (false positive bounce)" do
    EmailEvent.create!(email_address: @user.email_address, event_type: "sent", user: @user)
    EmailEvent.create!(email_address: @user.email_address, event_type: "delivered", user: @user)
    EmailEvent.create!(email_address: @user.email_address, event_type: "bounced", user: @user)
    EmailEvent.create!(email_address: @user.email_address, event_type: "clicked", user: @user)
    assert_not EmailEvent.bounced?(@user.email_address)
  end

  test "bounced? returns false after open following bounce" do
    EmailEvent.create!(email_address: @user.email_address, event_type: "bounced", user: @user)
    EmailEvent.create!(email_address: @user.email_address, event_type: "opened", user: @user)
    assert_not EmailEvent.bounced?(@user.email_address)
  end

  test "currently_bounced_emails excludes address with click after bounce" do
    EmailEvent.create!(email_address: "falsebounce@example.com", event_type: "bounced")
    EmailEvent.create!(email_address: "falsebounce@example.com", event_type: "clicked")

    result = EmailEvent.currently_bounced_emails(["falsebounce@example.com"])
    assert_not_includes result, "falsebounce@example.com"
  end

  test "currently_bounced_emails returns set of bounced addresses" do
    EmailEvent.create!(email_address: "bounced@example.com", event_type: "bounced")
    EmailEvent.create!(email_address: "ok@example.com", event_type: "delivered")

    result = EmailEvent.currently_bounced_emails(["bounced@example.com", "ok@example.com", "unknown@example.com"])
    assert_includes result, "bounced@example.com"
    assert_not_includes result, "ok@example.com"
    assert_not_includes result, "unknown@example.com"
  end

  test "currently_bounced_emails returns empty set for empty input" do
    assert_equal Set.new, EmailEvent.currently_bounced_emails([])
    assert_equal Set.new, EmailEvent.currently_bounced_emails(nil)
  end

  test "stats_for returns aggregate counts" do
    email = "stats@example.com"
    EmailEvent.create!(email_address: email, event_type: "sent")
    EmailEvent.create!(email_address: email, event_type: "sent")
    EmailEvent.create!(email_address: email, event_type: "delivered")
    EmailEvent.create!(email_address: email, event_type: "opened")

    stats = EmailEvent.stats_for(email)
    assert_equal 2, stats[:sent]
    assert_equal 1, stats[:delivered]
    assert_equal 1, stats[:opened]
    assert_equal 0, stats[:clicked]
    assert_equal 0, stats[:bounced]
    assert_equal 0, stats[:complained]
  end

  test "email_log_for groups events by resend_email_id" do
    EmailEvent.create!(email_address: @user.email_address, event_type: "sent",
      resend_email_id: "re_123", subject: "Test Email", mailer_class: "TestMailer_test",
      user: @user)
    EmailEvent.create!(email_address: @user.email_address, event_type: "delivered",
      resend_email_id: "re_123", user: @user)
    EmailEvent.create!(email_address: @user.email_address, event_type: "opened",
      resend_email_id: "re_123", user: @user)
    EmailEvent.create!(email_address: @user.email_address, event_type: "clicked",
      resend_email_id: "re_123", clicked_url: "https://example.com/link", user: @user)

    log = EmailEvent.email_log_for(@user)
    assert_equal 1, log.length

    entry = log.first
    assert_equal "re_123", entry[:resend_email_id]
    assert_equal "Test Email", entry[:subject]
    assert_equal "TestMailer_test", entry[:mailer]
    assert_not_nil entry[:sent_at]
    assert_not_nil entry[:delivered_at]
    assert_not_nil entry[:opened_at]
    assert_equal 1, entry[:clicks].length
    assert_equal "https://example.com/link", entry[:clicks].first[:url]
  end

  test "email_log_for returns empty array when no events" do
    assert_equal [], EmailEvent.email_log_for(@user)
  end
end
