require "test_helper"

class YouShouldMeetMailJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @email = event_meeting_emails(:admin_user_ysm_email)
    @email.update!(status: "approved")
  end

  test "sends email and marks as sent" do
    mail_msg = mock(message_id: "<msg_123@resend.dev>")
    EventMailer.expects(:you_should_meet).with(@email).returns(mock(deliver_now: mail_msg))

    YouShouldMeetMailJob.perform_now(@email.id)

    @email.reload
    assert_equal "sent", @email.status
    assert_equal "msg_123@resend.dev", @email.sent_message_id
    assert_not_nil @email.sent_at
  end

  test "returns silently when email not found" do
    EventMailer.expects(:you_should_meet).never
    YouShouldMeetMailJob.perform_now(999999)
  end

  test "returns silently when email not in approved/sending status" do
    @email.update!(status: "draft")
    EventMailer.expects(:you_should_meet).never
    YouShouldMeetMailJob.perform_now(@email.id)
  end

  test "marks email failed on unexpected error" do
    EventMailer.expects(:you_should_meet).raises(StandardError, "SMTP error")

    YouShouldMeetMailJob.perform_now(@email.id)

    @email.reload
    assert_equal "failed", @email.status
    assert_includes @email.error_message, "SMTP error"
  end

  test "re-raises rate limit error for ResendRetryable" do
    error = Resend::Error::RateLimitExceededError.new("Too many requests", 429, {})
    EventMailer.expects(:you_should_meet).raises(error)

    assert_enqueued_with(job: YouShouldMeetMailJob) do
      YouShouldMeetMailJob.perform_now(@email.id)
    end
  end

  test "uses EventMeetingEmail as email_model_class" do
    job = YouShouldMeetMailJob.new
    assert_equal EventMeetingEmail, job.email_model_class
  end
end
