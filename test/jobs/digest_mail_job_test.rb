require "test_helper"

class DigestMailJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @digest_email = user_emails(:approved_email)
  end

  test "uses default queue" do
    assert_equal "default", DigestMailJob.new.queue_name
  end

  test "sends email and updates status" do
    mail_msg = mock(message_id: nil)
    DigestMailer.expects(:digest).with(@digest_email).returns(mock(deliver_now: mail_msg))

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "sent", @digest_email.status
    assert_not_nil @digest_email.sent_at
  end

  test "updates user last_digest_sent_at" do
    mail_msg = mock(message_id: nil)
    DigestMailer.expects(:digest).with(@digest_email).returns(mock(deliver_now: mail_msg))

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.user.reload
    assert_not_nil @digest_email.user.last_digest_sent_at
  end

  test "increments sent_count on run" do
    mail_msg = mock(message_id: nil)
    DigestMailer.expects(:digest).with(@digest_email).returns(mock(deliver_now: mail_msg))
    initial_count = @digest_email.digest_run.sent_count

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.digest_run.reload
    assert_equal initial_count + 1, @digest_email.digest_run.sent_count
  end

  test "does nothing for non-existent email" do
    DigestMailer.expects(:digest).never
    DigestMailJob.perform_now(999_999)
    # If we get here, the job returned early without raising
  end

  test "does nothing for non-approved email" do
    @digest_email.update!(status: "pending")
    DigestMailer.expects(:digest).never

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "pending", @digest_email.status
  end

  test "handles send failure gracefully" do
    DigestMailer.expects(:digest).with(@digest_email).raises(StandardError, "SMTP error")

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "failed", @digest_email.status
    assert_includes @digest_email.error_message, "SMTP error"
  end

  test "rate limit error re-raises for retry_on" do
    error = Resend::Error::RateLimitExceededError.new("Too many requests", 429, { "retry-after" => "1" })
    DigestMailer.expects(:digest).with(@digest_email).raises(error)

    assert_enqueued_with(job: DigestMailJob) do
      DigestMailJob.perform_now(@digest_email.id)
    end

    @digest_email.reload
    assert_equal "approved", @digest_email.status
  end

  test "captures sent_message_id from deliver_now response" do
    mail_msg = mock(message_id: "re_digest456")
    DigestMailer.expects(:digest).with(@digest_email).returns(mock(deliver_now: mail_msg))

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "sent", @digest_email.status
    assert_equal "re_digest456", @digest_email.sent_message_id
  end
end
