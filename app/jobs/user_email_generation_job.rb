class UserEmailGenerationJob < ApplicationJob
  self.priority = Priority::Admin::Waiting
  self.max_execution_time = 3.minutes # Must be > GENERATION_TIMEOUT + DB overhead to prevent watchdog reaping

  GENERATION_TIMEOUT = 90 # seconds — prevents hung LLM calls from blocking threads forever

  def perform(user_email_id)
    user_email = UserEmail.find_by(id: user_email_id)
    return unless user_email
    return unless user_email.status.in?(%w[pending generating])

    # Skip if run is paused or no longer generating — email stays pending for resume!
    run = user_email.digest_run
    return unless run.status.in?(%w[generating])

    user_email.update!(status: "generating")

    # Safe to use Timeout.timeout here — no Thread.new involved (the BATCH_PROCESSING.md
    # warning is about Thread.new + Timeout + Thread#kill causing zombie writes). The LLM
    # HTTP call is the hang risk; DB writes before/after are single atomic UPDATEs.
    Timeout.timeout(GENERATION_TIMEOUT, Timeout::Error, "digest generation exceeded #{GENERATION_TIMEOUT}s for email ##{user_email_id}") do
      writer = DigestWriterService.new(user_email)
      writer.generate!
    end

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
    user_email&.update!(status: "failed", failed_stage: "generation", error_message: "#{e.class}: #{e.message}".truncate(500))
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
