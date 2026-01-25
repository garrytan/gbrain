class EvaluatePostWorthinessJob < ApplicationJob
  queue_as :default

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def perform(content_bundle_id)
    bundle = ContentBundle.find(content_bundle_id)

    # Skip if already evaluated
    return if bundle.worthiness_evaluated_at.present?

    # Skip if not from @garrytan
    return unless bundle.root_content_source&.metadata&.dig("author_username") == "garrytan"

    is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!

    # Queue generation if worthy
    GeneratePostFromBundleJob.perform_later(bundle.id) if is_worthy
  end
end
