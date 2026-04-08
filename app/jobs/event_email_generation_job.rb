class EventEmailGenerationJob < ApplicationJob
  self.priority = Priority::Admin::Waiting

  def perform(user_email_id)
    user_email = UserEmail.find_by(id: user_email_id)
    return unless user_email
    return unless user_email.event_email_run&.status == "generating"
    return unless user_email.status.in?(%w[pending generating])

    user_email.update!(status: "generating")

    writer = EventEmailWriterService.new(user_email)
    writer.generate!

    run = user_email.event_email_run
    if user_email.reload.status == "skipped"
      EventEmailRun.increment_counter(:skipped_count, run.id)
    else
      EventEmailRun.increment_counter(:generated_count, run.id)
    end

    # Check if run is complete
    run.reload
    run.mark_ready_for_review! if run.generation_complete?
  rescue => e
    Rails.logger.error("[EventEmailGenerationJob] Failed for email ##{user_email_id}: #{e.class} - #{e.message}")
    user_email&.update!(status: "failed", failed_stage: "generation", error_message: "#{e.class}: #{e.message}".truncate(500))
    if user_email&.event_email_run_id
      EventEmailRun.increment_counter(:skipped_count, user_email.event_email_run_id)
      run = user_email.event_email_run
      run.reload
      begin
        run.mark_ready_for_review! if run.generation_complete?
      rescue => transition_error
        Rails.logger.error("[EventEmailGenerationJob] Failed to transition run ##{run.id}: #{transition_error.class} - #{transition_error.message}")
      end
    end
  end
end
