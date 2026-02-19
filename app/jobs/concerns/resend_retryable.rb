# Shared retry logic for jobs that send email via Resend.
#
# Handles:
# - Rate limit (429): retry up to 5x, wait retry_after seconds
# - Server error (500): retry up to 3x, polynomial backoff
# - Tracks retry_count on the UserEmail record
# - Marks email "failed" with error_message when retries exhausted
#
# Usage:
#   class MyMailJob < ApplicationJob
#     include ResendRetryable
#     def perform(user_email_id) ... end
#   end
#
# IMPORTANT: In the job's rescue block, re-raise retryable errors
# BEFORE the catch-all so retry_on can handle them:
#
#   rescue Resend::Error::RateLimitExceededError, Resend::Error::InternalServerError
#     raise  # Let retry_on handle
#   rescue => e
#     user_email&.mark_failed!(e)
#   end
module ResendRetryable
  extend ActiveSupport::Concern

  included do
    # Resend rate limit: 2 req/s. Wait 1s per attempt to back off.
    retry_on Resend::Error::RateLimitExceededError,
      wait: 1,
      attempts: 5 do |job, error|
        job.mark_resend_exhausted!(error)
      end

    retry_on Resend::Error::InternalServerError,
      wait: :polynomially_longer,
      attempts: 3 do |job, error|
        job.mark_resend_exhausted!(error)
      end

    before_perform do |job|
      if job.executions > 0
        user_email_id = job.arguments.first
        UserEmail.where(id: user_email_id).update_all("retry_count = retry_count + 1")
      end
    end
  end

  def mark_resend_exhausted!(error)
    user_email_id = arguments.first
    user_email = UserEmail.find_by(id: user_email_id)
    return unless user_email

    user_email.update!(
      status: "failed",
      error_message: "#{error.class}: #{error.message} (after #{executions} retries)".truncate(500),
      retry_count: executions
    )
    Rails.logger.error("[#{self.class.name}] Exhausted retries for UserEmail ##{user_email_id}: #{error.class} - #{error.message}")
  end
end
