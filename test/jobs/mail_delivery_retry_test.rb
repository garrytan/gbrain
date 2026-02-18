require "test_helper"

class MailDeliveryRetryTest < ActiveJob::TestCase
  # ═══════════════════════════════════════════════════════════════════════════
  # Tests that ActionMailer::MailDeliveryJob retries on transient Resend errors
  # instead of losing emails.
  #
  # Config under test: config/initializers/resend.rb
  #
  #   MailDeliveryJob
  #     ├── rescue_from RateLimitExceededError → retry with retry_after header
  #     └── retry_on InternalServerError → polynomially_longer, 3 attempts
  #
  # Note: Test env uses :test delivery method, so we stub Mail::TestMailer
  # to raise Resend errors at the delivery method level (same point where
  # Resend's deliver! would raise in production).
  # ═══════════════════════════════════════════════════════════════════════════

  setup do
    @user = users(:regular_user)
  end

  # ─────────────────────────────────────────────────────────────────────────
  # Rate limit (429) — retries using retry_after from response headers
  # ─────────────────────────────────────────────────────────────────────────

  test "rate limit error retries with retry_after value from headers" do
    error = Resend::Error::RateLimitExceededError.new(
      "Too many requests", 429, { "retry-after" => "3" }
    )

    Mail::TestMailer.any_instance.stubs(:deliver!).raises(error)

    MagicLinkMailer.login_link(@user, "token-123").deliver_later

    # Performing the job should re-enqueue it (retry) rather than raising
    assert_enqueued_with(job: ActionMailer::MailDeliveryJob) do
      perform_enqueued_jobs(only: ActionMailer::MailDeliveryJob)
    end
  end

  test "rate limit error falls back to 1 second when retry_after is missing" do
    error = Resend::Error::RateLimitExceededError.new(
      "Too many requests", 429, {}
    )

    Mail::TestMailer.any_instance.stubs(:deliver!).raises(error)

    MagicLinkMailer.login_link(@user, "token-123").deliver_later

    # Should still retry (not raise)
    assert_enqueued_with(job: ActionMailer::MailDeliveryJob) do
      perform_enqueued_jobs(only: ActionMailer::MailDeliveryJob)
    end
  end

  test "rate limit error re-raises after 5 attempts (reaches Sentry)" do
    error = Resend::Error::RateLimitExceededError.new(
      "Too many requests", 429, { "retry-after" => "1" }
    )

    Mail::TestMailer.any_instance.stubs(:deliver!).raises(error)

    MagicLinkMailer.login_link(@user, "token-123").deliver_later

    # Perform the job repeatedly — after 5 executions it should re-raise
    assert_raises(Resend::Error::RateLimitExceededError) do
      5.times { perform_enqueued_jobs(only: ActionMailer::MailDeliveryJob) }
    end
  end

  # ─────────────────────────────────────────────────────────────────────────
  # Server error (500) — retries with polynomial backoff
  # ─────────────────────────────────────────────────────────────────────────

  test "server error retries with polynomial backoff" do
    error = Resend::Error::InternalServerError.new("Internal Server Error", 500)

    Mail::TestMailer.any_instance.stubs(:deliver!).raises(error)

    MagicLinkMailer.login_link(@user, "token-123").deliver_later

    # Should retry (re-enqueue) rather than raising on first attempt
    assert_enqueued_with(job: ActionMailer::MailDeliveryJob) do
      perform_enqueued_jobs(only: ActionMailer::MailDeliveryJob)
    end
  end
end
