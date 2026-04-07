require "test_helper"

class WelcomeMailJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @welcome_email = user_emails(:sending_welcome_email)
    @welcome_email.update!(status: "approved", approved_at: Time.current)
  end

  test "uses default queue" do
    assert_equal "default", WelcomeMailJob.new.queue_name
  end

  test "sends email and marks sent" do
    mail_msg = mock(message_id: nil)
    UserMailer.expects(:welcome).with(@welcome_email).returns(mock(deliver_now: mail_msg))

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "sent", @welcome_email.status
    assert_not_nil @welcome_email.sent_at
  end

  test "transitions from approved to sending to sent" do
    assert_equal "approved", @welcome_email.status

    mail_msg = mock(message_id: nil)
    UserMailer.expects(:welcome).with(@welcome_email).returns(mock(deliver_now: mail_msg))

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "sent", @welcome_email.status
  end

  test "handles already-sending status" do
    @welcome_email.update!(status: "sending")

    mail_msg = mock(message_id: nil)
    UserMailer.expects(:welcome).with(@welcome_email).returns(mock(deliver_now: mail_msg))

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "sent", @welcome_email.status
  end

  test "does nothing for non-existent email" do
    UserMailer.expects(:welcome).never
    WelcomeMailJob.perform_now(999_999)
    # If we get here, the job returned early without raising
  end

  test "does nothing for non-approved email" do
    @welcome_email.update!(status: "generated")
    UserMailer.expects(:welcome).never

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "generated", @welcome_email.status
  end

  test "marks failed on send error" do
    UserMailer.expects(:welcome).with(@welcome_email).raises(StandardError, "SMTP connection refused")

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "failed", @welcome_email.status
    assert_includes @welcome_email.error_message, "SMTP connection refused"
  end

  test "rate limit error re-raises for retry_on (not swallowed)" do
    error = Resend::Error::RateLimitExceededError.new("Too many requests", 429, { "retry-after" => "1" })
    UserMailer.expects(:welcome).with(@welcome_email).raises(error)

    assert_enqueued_with(job: WelcomeMailJob) do
      WelcomeMailJob.perform_now(@welcome_email.id)
    end

    @welcome_email.reload
    assert_equal "sending", @welcome_email.status
  end

  test "captures sent_message_id from deliver_now response" do
    mail_msg = mock(message_id: "re_abc123")
    UserMailer.expects(:welcome).with(@welcome_email).returns(mock(deliver_now: mail_msg))

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "sent", @welcome_email.status
    assert_equal "re_abc123", @welcome_email.sent_message_id
  end
end
