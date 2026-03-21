require "test_helper"

class BlockedUserInterceptorTest < ActiveSupport::TestCase
  setup do
    @blocked = users(:blocked_user)
    @regular = users(:regular_user)
  end

  test "suppresses email to blocked user" do
    message = build_message(to: [@blocked.email_address])
    BlockedUserInterceptor.delivering_email(message)

    assert_equal false, message.perform_deliveries
  end

  test "allows email to non-blocked user" do
    message = build_message(to: [@regular.email_address])
    BlockedUserInterceptor.delivering_email(message)

    # perform_deliveries should not be set to false
    assert_not_equal false, message.perform_deliveries
    assert_equal [@regular.email_address], message.to
  end

  test "removes blocked recipients from mixed list" do
    message = build_message(to: [@blocked.email_address, @regular.email_address])
    BlockedUserInterceptor.delivering_email(message)

    assert_equal [@regular.email_address], message.to
    # Should still deliver to the non-blocked recipient
    assert_not_equal false, message.perform_deliveries
  end

  test "suppresses entirely when all recipients are blocked" do
    message = build_message(to: [@blocked.email_address])
    BlockedUserInterceptor.delivering_email(message)

    assert_equal false, message.perform_deliveries
  end

  test "handles nil to gracefully" do
    message = build_message(to: nil)
    # Should not raise
    BlockedUserInterceptor.delivering_email(message)
    assert_not_equal false, message.perform_deliveries
  end

  test "handles unknown emails gracefully" do
    message = build_message(to: ["unknown@example.com"])
    BlockedUserInterceptor.delivering_email(message)

    # Unknown email is not blocked, so delivery should proceed
    assert_not_equal false, message.perform_deliveries
    assert_equal ["unknown@example.com"], message.to
  end

  private

  def build_message(to:)
    Mail::Message.new do |m|
      m.from = "noreply@notify.localhost"
      m.to = to
      m.subject = "Test"
      m.body = "Test body"
    end
  end
end
