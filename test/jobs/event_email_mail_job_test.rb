require "test_helper"

class EventEmailMailJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @run = event_email_runs(:ready_event_run)
    @user = users(:verified_user)

    @user_email = UserEmail.create!(
      event_email_run: @run,
      event_invitation: event_invitations(:verified_user_launch),
      user: @user,
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "You're invited to Launch Party",
      generated_body: "Hi Verified - come celebrate.\n\n-Garry",
      final_subject: "You're invited to Launch Party",
      final_body: "Hi Verified - come celebrate.\n\n-Garry",
      user_context: {},
      post_data: {},
      approved_at: 1.hour.ago
    )

    # Stub mailer delivery chain
    @mock_message = mock("mail_message")
    @mock_message.stubs(:message_id).returns("<msg_abc123@resend.dev>")
    @mock_delivery = mock("message_delivery")
    @mock_delivery.stubs(:deliver_now).returns(@mock_message)
    EventMailer.stubs(:ai_event_email).returns(@mock_delivery)
  end

  # ─── queue ────────────────────────────────────────────────

  test "uses default queue" do
    assert_equal "default", EventEmailMailJob.new.queue_name
  end

  # ─── sends email + marks sent ─────────────────────────────

  test "sends email and marks as sent" do
    EventEmailMailJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "sent", @user_email.status
    assert_not_nil @user_email.sent_at
    assert_not_nil @user_email.sent_message_id
  end

  # ─── increments sent_count on run ─────────────────────────

  test "increments sent_count on run" do
    EventEmailMailJob.perform_now(@user_email.id)

    @run.reload
    assert_equal 1, @run.sent_count
  end

  # ─── does nothing for non-existent email ──────────────────

  test "does nothing for non-existent email" do
    EventMailer.expects(:ai_event_email).never

    assert_nothing_raised do
      EventEmailMailJob.perform_now(999_999)
    end
  end

  # ─── does nothing for non-approved/sending email ──────────

  test "does nothing for email not in approved or sending status" do
    @user_email.update!(status: "pending")
    EventMailer.expects(:ai_event_email).never

    EventEmailMailJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "pending", @user_email.status
  end

  # ─── handles send failure ─────────────────────────────────

  test "handles send failure and marks email failed" do
    EventMailer.stubs(:ai_event_email).raises(StandardError, "SMTP connection refused")

    EventEmailMailJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "failed", @user_email.status
    assert_includes @user_email.error_message, "SMTP connection refused"
  end

  # ─── rate limit error re-raises for retry_on ──────────────

  test "rate limit error re-raises for ResendRetryable" do
    error = Resend::Error::RateLimitExceededError.new("Too many requests", 429, {})
    EventMailer.stubs(:ai_event_email).raises(error)

    assert_enqueued_with(job: EventEmailMailJob) do
      EventEmailMailJob.perform_now(@user_email.id)
    end
  end

  # ─── internal server error re-raises for retry_on ─────────

  test "internal server error re-raises for ResendRetryable" do
    error = Resend::Error::InternalServerError.new("Internal Server Error", 500)
    EventMailer.stubs(:ai_event_email).raises(error)

    assert_enqueued_with(job: EventEmailMailJob) do
      EventEmailMailJob.perform_now(@user_email.id)
    end
  end

  # ─── captures message_id (strips angle brackets) ──────────

  test "captures message_id and strips angle brackets" do
    EventEmailMailJob.perform_now(@user_email.id)

    @user_email.reload
    assert_equal "msg_abc123@resend.dev", @user_email.sent_message_id
  end
end
