# Async fact-check job — triggered by "Generate Factcheck" button on any tier.
# Same concurrency/timeout pattern as PostRegenerationJob.
#
#   Admin clicks [Generate Factcheck]
#     → POST /admin/posts/:id/generate_fact_check
#     → Sets async_job_type: "fact_checking", generation_status: "fact_checking"
#     → FactCheckJob.perform_later(post.id)
#     → AdminBar polls generation_status every 2s (existing pattern)
#     → Job completes → clears async fields → AdminBar shows "Apply Factcheck (N)"
#
class FactCheckJob < ApplicationJob
  include ProcessingRunnable
  include VerboseLogging

  queue_as :high
  limits_concurrency to: 1, key: ->(post_id, **) { "fact_check_#{post_id}" }

  TIMEOUT = 5.minutes

  def proctitle_description
    post_id = arguments.first
    "FactCheckJob(Post##{post_id})"
  end

  def perform(post_id, previous_status: "generated")
    @previous_status = previous_status
    @post = Post.find(post_id)
    body = @post.structured_content&.dig("body")

    unless body.present?
      log "Post ##{post_id} has no body - cannot fact-check"
      @post.update!(generation_status: @previous_status, async_job_type: nil, async_job_started_at: nil)
      return
    end

    start_processing_run!(target: @post, metadata: { type: "fact_check" })

    log "Starting FactCheckJob for Post##{@post.id}: #{@post.title.truncate(50)}"

    Timeout.timeout(TIMEOUT) do
      existing_urls = UrlExtractor.extract(body, @post.structured_content&.dig("related_links"))
      fc_result = FactCheckService.new(
        body: body, mode: :editor, existing_urls: existing_urls, post: @post
      ).check

      @post.structured_content["fact_check"] = fc_result.merge("status" => "pending_review")
      @post.generation_status = @previous_status
      @post.async_job_type = nil
      @post.async_job_started_at = nil
      @post.save!
    end

    log "FactCheckJob complete for Post##{@post.id}"
    complete_processing_run!(final_step: "complete")

  rescue Timeout::Error => e
    log "FactCheckJob timed out for Post##{@post&.id}"
    Sentry.capture_message("FactCheckJob hit timeout", level: :warning, extra: { post_id: @post&.id })
    timeout_processing_run!(final_step: "timeout")
    @post&.update!(generation_status: @previous_status, async_job_type: nil, async_job_started_at: nil)

  rescue => e
    log "FactCheckJob failed: #{e.class}: #{e.message}"
    log e.backtrace.first(5).join("\n") if e.backtrace

    Sentry.capture_exception(e, extra: {
      post_id: @post&.id,
      job_id: job_id
    })

    fail_processing_run!(error: e, final_step: "failed")
    @post&.update!(generation_status: @previous_status, async_job_type: nil, async_job_started_at: nil)

    raise  # Re-raise for SolidQueue retry
  end
end
