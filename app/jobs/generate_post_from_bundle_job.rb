class GeneratePostFromBundleJob < ApplicationJob
  queue_as :high

  # Only one post generation per bundle at a time
  limits_concurrency to: 1, key: ->(content_bundle_id) { "gen_post_#{content_bundle_id}" }

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  # Stability delay: wait for bundle to settle before generating
  STABILITY_DELAY = 2.minutes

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

    PostGenerationService.new(bundle).generate!
  rescue ActiveRecord::RecordNotUnique
    # Race condition: another job already created a post for this bundle.
    Rails.logger.info "[GeneratePostFromBundleJob] Post already exists for bundle #{content_bundle_id} (race)"
  end
end
