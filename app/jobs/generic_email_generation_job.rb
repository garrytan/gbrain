class GenericEmailGenerationJob < ApplicationJob
  self.priority = Priority::Admin::Waiting
  self.max_execution_time = 3.minutes # Opts into kernel-enforced TCP_USER_TIMEOUT (issue #943).

  def perform(user_email_id)
    user_email = UserEmail.find_by(id: user_email_id)
    return unless user_email
    run = user_email.generic_email_run
    return unless run&.status == "generating"
    return unless user_email.status.in?(%w[pending generating])

    user_email.update!(status: "generating")

    GenericEmailWriterService.new(user_email).generate!

    if user_email.reload.status == "skipped"
      GenericEmailRun.increment_counter(:skipped_count, run.id)
    else
      GenericEmailRun.increment_counter(:generated_count, run.id)
    end

    run.reload
    run.mark_ready_for_review! if run.generation_complete?
    # Push live counts to any admin watching the reviewer page — keeps
    # "N/M generated" in sync without a page refresh.
    run.broadcast_header_refresh
  rescue => e
    Rails.logger.error("[GenericEmailGenerationJob] Failed for email ##{user_email_id}: #{e.class} - #{e.message}")
    user_email&.update!(status: "failed", failed_stage: "generation", error_message: "#{e.class}: #{e.message}".truncate(500))
    if user_email&.generic_email_run_id
      GenericEmailRun.increment_counter(:skipped_count, user_email.generic_email_run_id)
      run = user_email.generic_email_run
      run.reload
      begin
        run.mark_ready_for_review! if run.generation_complete?
      rescue => transition_error
        Rails.logger.error("[GenericEmailGenerationJob] Failed to transition run ##{run.id}: #{transition_error.class} - #{transition_error.message}")
      end
      # Even on failure, let open reviewer tabs see the skipped counter tick up.
      run.broadcast_header_refresh
    end
  end
end
