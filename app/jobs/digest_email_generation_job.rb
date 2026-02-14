class DigestEmailGenerationJob < ApplicationJob
  queue_as :bulk

  def perform(digest_email_id)
    digest_email = DigestEmail.find_by(id: digest_email_id)
    return unless digest_email
    return unless digest_email.status == "pending"

    digest_email.update!(status: "generating")

    writer = DigestWriterService.new(digest_email)
    writer.generate!

    run = digest_email.digest_run
    if digest_email.reload.status == "skipped"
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
    Rails.logger.error("[DigestEmailGenerationJob] Failed for email ##{digest_email_id}: #{e.class} - #{e.message}")
    digest_email&.update!(status: "failed", error_message: "#{e.class}: #{e.message}".truncate(500))
    DigestRun.increment_counter(:skipped_count, digest_email.digest_run_id) if digest_email
  end
end
