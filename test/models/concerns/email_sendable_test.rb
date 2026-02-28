require "test_helper"

class EmailSendableTest < ActiveSupport::TestCase
  setup do
    @email = event_meeting_emails(:admin_user_ysm_email)
  end

  test "mark_sending! sets status to sending" do
    @email.mark_sending!
    assert_equal "sending", @email.reload.status
  end

  test "mark_sent! sets status, sent_at, and sent_message_id" do
    @email.mark_sent!("msg_abc123")
    @email.reload
    assert_equal "sent", @email.status
    assert_not_nil @email.sent_at
    assert_equal "msg_abc123", @email.sent_message_id
  end

  test "mark_failed! sets status and error_message" do
    error = StandardError.new("Connection refused")
    @email.mark_failed!(error)
    @email.reload
    assert_equal "failed", @email.status
    assert_includes @email.error_message, "StandardError"
    assert_includes @email.error_message, "Connection refused"
  end

  test "mark_failed! truncates long error messages to 500 chars" do
    error = StandardError.new("x" * 600)
    @email.mark_failed!(error)
    @email.reload
    assert @email.error_message.length <= 500
  end
end
