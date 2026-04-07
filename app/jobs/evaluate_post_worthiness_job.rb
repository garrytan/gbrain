class EvaluatePostWorthinessJob < ApplicationJob
  include ProcessingRunnable

  self.priority = Priority::Pipeline

  retry_on StandardError, wait: :polynomially_longer, attempts: 3

  def proctitle_description
    bundle_id = arguments.first
    "EvaluatePostWorthinessJob(Bundle##{bundle_id})"
  end

  def perform(content_bundle_id)
    bundle = ContentBundle.find(content_bundle_id)

    # Skip if already evaluated
    return if bundle.worthiness_evaluated_at.present?

    # Skip if not from @garrytan
    return unless bundle.root_content_source&.metadata&.dig("author_username") == "garrytan"

    # Start tracking
    start_processing_run!(target: bundle)

    is_worthy = with_outcome(:llm_call, service_name: "anthropic") do
      PostWorthinessEvaluator.new(bundle).evaluate!
    end

    complete_processing_run!(final_step: is_worthy ? "worthy" : "not_worthy")

    # Queue generation if worthy
    GeneratePostFromBundleJob.perform_later(bundle.id) if is_worthy

  rescue => e
    fail_processing_run!(error: e, final_step: "failed")
    raise
  end
end
