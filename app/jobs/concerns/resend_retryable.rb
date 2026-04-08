# Shared retry logic for jobs that send email via Resend.
#
# Handles:
# - Rate limit (429): retry up to 5x, wait retry_after seconds
# - Server error (500): retry up to 3x, polynomial backoff
# - Tracks retry_count on the email record (if column exists)
# - Marks email "failed" with error_message when retries exhausted
#
# Usage:
#   class MyMailJob < ApplicationJob
#     include ResendRetryable
#     def perform(email_id) ... end
#   end
#
# Override email_model_class to use a different model (default: UserEmail):
#   def email_model_class; EventMeetingEmail; end
#
# IMPORTANT: In the job's rescue block, re-raise retryable errors
# BEFORE the catch-all so retry_on can handle them:
#
#   rescue Resend::Error::RateLimitExceededError, Resend::Error::InternalServerError
#     raise  # Let retry_on handle
#   rescue => e
#     email&.mark_failed!(e)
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
        email_id = job.arguments.first
        klass = job.email_model_class
        if klass.column_names.include?("retry_count")
          klass.where(id: email_id).update_all("retry_count = retry_count + 1")
        end
      end
    end
  end

  def email_model_class
    UserEmail
  end

  def mark_resend_exhausted!(error)
    email_id = arguments.first
    email = email_model_class.find_by(id: email_id)
    return unless email

    attrs = {
      status: "failed",
      failed_stage: "sending",
      error_message: "#{error.class}: #{error.message} (after #{executions} retries)".truncate(500)
    }
    attrs[:retry_count] = executions if email.class.column_names.include?("retry_count")
    email.update!(attrs)
    Rails.logger.error("[#{self.class.name}] Exhausted retries for #{email_model_class.name} ##{email_id}: #{error.class} - #{error.message}")
  end
end
