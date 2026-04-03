class UserEmailGenerationJob < ApplicationJob
  include LlmRateLimitable

  queue_as :bulk

  # Custom error for slot timeout — distinguished from real LLM failures
  # so we can leave the email as "pending" (retryable) instead of "failed"
  class SlotTimeoutError < StandardError; end

  def perform(user_email_id)
    user_email = UserEmail.find_by(id: user_email_id)
    return unless user_email
    return unless user_email.status.in?(%w[pending generating])

    begin
      with_llm_slot(namespace: "digest", concurrency: 3) do
        # Set generating AFTER acquiring slot — stale sweep checks updated_at,
        # so the timer starts here, not while waiting for a slot
        user_email.update!(status: "generating")

        writer = DigestWriterService.new(user_email)
        writer.generate!
      end
    rescue RuntimeError => e
      # Slot timeout — email never started generating, leave as pending for retry
      if e.message.include?("Timed out waiting for LLM slot")
        Rails.logger.warn("[UserEmailGenerationJob] Slot timeout for email ##{user_email_id}, leaving as pending for retry")
        return
      end
      raise # re-raise non-timeout RuntimeErrors
    end

    run = user_email.digest_run
    if user_email.reload.status == "skipped"
      DigestRun.increment_counter(:skipped_count, run.id)
    else
      DigestRun.increment_counter(:generated_count, run.id)
    end

    # Check if run is complete
    run.reload
    if run.generation_complete?
      run.mark_ready_for_review!
    end
  rescue => e
    Rails.logger.error("[UserEmailGenerationJob] Failed for email ##{user_email_id}: #{e.class} - #{e.message}")
    user_email&.update!(status: "failed", error_message: "#{e.class}: #{e.message}".truncate(500))
    if user_email
      DigestRun.increment_counter(:failed_count, user_email.digest_run_id)
      run = user_email.digest_run
      run.reload
      begin
        run.mark_ready_for_review! if run.generation_complete?
      rescue => transition_error
        Rails.logger.error("[UserEmailGenerationJob] Failed to transition run ##{run.id} to ready_for_review: #{transition_error.class} - #{transition_error.message}")
      end
    end
  end
end
