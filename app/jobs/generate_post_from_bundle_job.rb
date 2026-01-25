class GeneratePostFromBundleJob < ApplicationJob
  queue_as :default

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def perform(content_bundle_id)
    bundle = ContentBundle.find(content_bundle_id)

    # Skip if post already exists
    return if bundle.post.present?

    # Skip if not worthy
    return unless bundle.post_worthy?

    PostGenerationService.new(bundle).generate!
  end
end
