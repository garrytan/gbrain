class GeneratePostFromBundleJob < ApplicationJob
  include ProcessingRunnable

  self.priority = Priority::Pipeline

  # Only one post generation per bundle at a time
  limits_concurrency to: 1, key: ->(content_bundle_id, **) { "gen_post_#{content_bundle_id}" }

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  # Stability delay: wait for bundle to settle before generating
  STABILITY_DELAY = 2.minutes
  OVERALL_TIMEOUT = 15.minutes

  def proctitle_description
    bundle_id = arguments.first
    "GeneratePostFromBundleJob(Bundle##{bundle_id})"
  end

  def perform(content_bundle_id)
    @bundle = ContentBundle.find(content_bundle_id)

    # Skip if post already exists (hard safety via DB unique index)
    return if @bundle.post.present?

    # Skip if not worthy
    return unless @bundle.post_worthy?

    # Stability delay: if bundle was recently modified, requeue
    if @bundle.updated_at > STABILITY_DELAY.ago
      Rails.logger.info "[GeneratePostFromBundleJob] Bundle #{@bundle.id} modified recently, requeueing in #{STABILITY_DELAY.to_i}s"
      self.class.set(wait: STABILITY_DELAY).perform_later(content_bundle_id)
      return
    end

    # Start tracking
    start_processing_run!(target: @bundle)

    Timeout.timeout(OVERALL_TIMEOUT) do
      post = with_outcome(:llm_call, service_name: "anthropic") do
        PostGenerationService.new(@bundle).generate!
      end

      final_step = post ? "generated" : "generation_returned_nil"
      complete_processing_run!(final_step: final_step)
    end

  rescue Timeout::Error => e
    Rails.logger.error "[GeneratePostFromBundleJob] Timed out after #{OVERALL_TIMEOUT.to_i / 60} minutes for bundle #{content_bundle_id}"
    Sentry.capture_message(
      "GeneratePostFromBundleJob hit OVERALL_TIMEOUT",
      level: :warning,
      extra: { bundle_id: content_bundle_id }
    )
    timeout_processing_run!(final_step: "timeout")

  rescue ActiveRecord::RecordNotUnique
    # Race condition: another job already created a post for this bundle.
    Rails.logger.info "[GeneratePostFromBundleJob] Post already exists for bundle #{content_bundle_id} (race)"
    complete_processing_run!(final_step: "already_exists")

  rescue => e
    fail_processing_run!(error: e, final_step: "failed")
    raise

  ensure
    reset_stuck_post_from_bundle! if @bundle
  end

  private

  # Safety net: if the job exits with the post still in a processing status,
  # reset it so the post doesn't stay stuck forever. This handles cases where
  # the normal rescue handlers didn't run (OOM, Timeout::Error swallowed by
  # inner rescue, etc.). AsyncStateSafetyNet can't be used here because it
  # assumes arguments.first is a post_id and checks async_job_type matching.
  def reset_stuck_post_from_bundle!
    # Bypass association cache — @bundle.post was cached as nil by the
    # early `return if @bundle.post.present?` guard at the top of perform.
    post = Post.find_by(content_bundle_id: @bundle.id)
    return unless post
    return unless Post::STUCK_GENERATION_STATUSES.include?(post.generation_status)
    return if post.async_job_started_at.present? # admin job took over

    has_content = post.structured_content.is_a?(Hash) &&
                  post.structured_content["body"].present?
    reset_to = has_content ? "generated" : "failed"

    post.update_columns(
      generation_status: reset_to,
      async_job_type: nil,
      async_job_started_at: nil
    )
    Rails.logger.warn "[GeneratePostFromBundleJob] ensure: reset Post##{post.id} to #{reset_to}"
  rescue => e
    Rails.logger.error "[GeneratePostFromBundleJob] ensure: #{e.class}: #{e.message}"
  end
end
