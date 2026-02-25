class GeneratePostFromBundleJob < ApplicationJob
  include ProcessingRunnable

  queue_as :high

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
    bundle = ContentBundle.find(content_bundle_id)

    # Skip if post already exists (hard safety via DB unique index)
    return if bundle.post.present?

    # Skip if not worthy
    return unless bundle.post_worthy?

    # Stability delay: if bundle was recently modified, requeue
    if bundle.updated_at > STABILITY_DELAY.ago
      Rails.logger.info "[GeneratePostFromBundleJob] Bundle #{bundle.id} modified recently, requeueing in #{STABILITY_DELAY.to_i}s"
      self.class.set(wait: STABILITY_DELAY).perform_later(content_bundle_id)
      return
    end

    # Start tracking
    start_processing_run!(target: bundle)

    Timeout.timeout(OVERALL_TIMEOUT) do
      post = with_outcome(:llm_call, service_name: "anthropic") do
        PostGenerationService.new(bundle).generate!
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
  end
end
