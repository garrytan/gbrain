require "test_helper"

class SendResponseJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @email = user_emails(:approved_email)
    @email.update!(email_type: "response")
  end

  test "uses default queue" do
    assert_equal "default", SendResponseJob.new.queue_name
  end

  test "sends email and transitions through sending to sent" do
    mail_msg = mock(message_id: "<re_abc123>")
    UserMailer.expects(:response).with(@email).returns(mock(deliver_now: mail_msg))

    SendResponseJob.perform_now(@email.id)

    @email.reload
    assert_equal "sent", @email.status
    assert_equal "re_abc123", @email.sent_message_id
  end

  test "strips angle brackets from message_id" do
    mail_msg = mock(message_id: "<re_test456>")
    UserMailer.expects(:response).with(@email).returns(mock(deliver_now: mail_msg))

    SendResponseJob.perform_now(@email.id)

    @email.reload
    assert_equal "re_test456", @email.sent_message_id
  end

  test "handles nil message_id gracefully" do
    mail_msg = mock(message_id: nil)
    UserMailer.expects(:response).with(@email).returns(mock(deliver_now: mail_msg))

    SendResponseJob.perform_now(@email.id)

    @email.reload
    assert_equal "sent", @email.status
    assert_nil @email.sent_message_id
  end

  test "skips non-approved emails" do
    @email.update_column(:status, "pending")
    UserMailer.expects(:response).never

    SendResponseJob.perform_now(@email.id)

    @email.reload
    assert_equal "pending", @email.status
  end

  test "handles RecordNotFound gracefully" do
    UserMailer.expects(:response).never
    SendResponseJob.perform_now(999_999)
    # If we get here, the job logged a warning and returned without raising
  end

  test "marks email as failed on generic error" do
    UserMailer.expects(:response).with(@email).raises(StandardError, "SMTP failure")

    SendResponseJob.perform_now(@email.id)

    @email.reload
    assert_equal "failed", @email.status
    assert_includes @email.error_message, "SMTP failure"
    assert_includes @email.error_message, "StandardError"
  end

  test "re-raises RateLimitExceededError for retry_on" do
    error = Resend::Error::RateLimitExceededError.new("Too many requests", 429, { "retry-after" => "1" })
    UserMailer.expects(:response).with(@email).raises(error)

    assert_enqueued_with(job: SendResponseJob) do
      SendResponseJob.perform_now(@email.id)
    end

    @email.reload
    assert_equal "sending", @email.status
  end

  test "re-raises InternalServerError for retry_on" do
    error = Resend::Error::InternalServerError.new("Server error", 500)
    UserMailer.expects(:response).with(@email).raises(error)

    assert_enqueued_with(job: SendResponseJob) do
      SendResponseJob.perform_now(@email.id)
    end

    @email.reload
    assert_equal "sending", @email.status
  end

  test "truncates long error messages to 500 chars" do
    long_message = "x" * 600
    UserMailer.expects(:response).with(@email).raises(StandardError, long_message)

    SendResponseJob.perform_now(@email.id)

    @email.reload
    assert_equal "failed", @email.status
    assert @email.error_message.length <= 500
  end
end
