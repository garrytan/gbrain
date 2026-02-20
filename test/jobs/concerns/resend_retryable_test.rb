require "test_helper"

class ResendRetryableTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @welcome_email = user_emails(:sending_welcome_email)
    @welcome_email.update!(status: "approved", approved_at: Time.current, retry_count: 0)
  end

  test "rate limit error is retried (not swallowed by catch-all)" do
    error = Resend::Error::RateLimitExceededError.new("Too many requests", 429, { "retry-after" => "2" })
    UserMailer.expects(:welcome).with(@welcome_email).raises(error)

    assert_enqueued_with(job: WelcomeMailJob) do
      WelcomeMailJob.perform_now(@welcome_email.id)
    end

    # Email should still be in sending state (not failed)
    @welcome_email.reload
    assert_equal "sending", @welcome_email.status
  end

  test "server error is retried" do
    error = Resend::Error::InternalServerError.new("Internal Server Error", 500)
    UserMailer.expects(:welcome).with(@welcome_email).raises(error)

    assert_enqueued_with(job: WelcomeMailJob) do
      WelcomeMailJob.perform_now(@welcome_email.id)
    end

    @welcome_email.reload
    assert_equal "sending", @welcome_email.status
  end

  test "non-retryable errors are caught and mark failed immediately" do
    UserMailer.expects(:welcome).with(@welcome_email).raises(StandardError, "SMTP connection refused")

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "failed", @welcome_email.status
    assert_includes @welcome_email.error_message, "SMTP connection refused"
  end

  test "mark_resend_exhausted sets failed status with error details" do
    job = WelcomeMailJob.new(@welcome_email.id)
    job.instance_variable_set(:@executions, 5)

    error = Resend::Error::RateLimitExceededError.new("Too many requests", 429, {})
    job.mark_resend_exhausted!(error)

    @welcome_email.reload
    assert_equal "failed", @welcome_email.status
    assert_includes @welcome_email.error_message, "RateLimitExceededError"
    assert_includes @welcome_email.error_message, "after 5 retries"
    assert_equal 5, @welcome_email.retry_count
  end
end
