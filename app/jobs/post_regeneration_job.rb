# Regenerates a Post's content using its existing content bundle.
#
# Unlike PostReingestJob (which re-fetches content + regenerates),
# this job ONLY regenerates — no new content discovery or crawling.
#
# Includes ProcessingRun tracking, timeout, and error recovery so
# posts don't get stuck in "generating" state if the worker dies.
#
# Usage:
#   PostRegenerationJob.perform_later(post.id)
#
class PostRegenerationJob < ApplicationJob
  include ProcessingRunnable
  include VerboseLogging

  queue_as :high
  limits_concurrency to: 1, key: ->(post_id, **) { "post_regen_#{post_id}" }

  STANDARD_TIMEOUT = 10.minutes
  MAX_THINKING_TIMEOUT = 30.minutes
  SYNTHESIS_TIMEOUT = 40.minutes

  def proctitle_description
    post_id = arguments.first
    "PostRegenerationJob(Post##{post_id})"
  end

  def perform(post_id, thinking_mode: "standard", synthesis: false)
    @thinking_mode = thinking_mode.to_sym
    @synthesis = ActiveModel::Type::Boolean.new.cast(synthesis)
    timeout = @synthesis ? SYNTHESIS_TIMEOUT :
              @thinking_mode == :max_thinking ? MAX_THINKING_TIMEOUT : STANDARD_TIMEOUT

    @post = Post.find(post_id)
    @bundle = @post.content_bundle

    unless @bundle
      log "Post ##{post_id} has no content bundle - cannot regenerate"
      @post.update!(generation_status: "failed", async_job_type: nil, async_job_started_at: nil)
      return
    end

    start_processing_run!(target: @post, content_bundle: @bundle,
                          metadata: { thinking_mode: @thinking_mode.to_s, synthesis: @synthesis })

    log "Starting PostRegenerationJob for Post##{@post.id}: #{@post.title.truncate(50)} (thinking_mode: #{@thinking_mode}, synthesis: #{@synthesis})"

    Timeout.timeout(timeout) do
      # MEGA ULTRA LFG: compare versions before regenerating
      comparison = nil
      if @synthesis
        @post.update_column(:generation_status, "comparing_versions")
        log "Running PostVersionComparator..."
        comparison = PostVersionComparator.new(@post, processing_run: @processing_run).compare!
        log "Version comparison complete"
      end

      PostRegenerationService.new(
        @post,
        processing_run: @processing_run,
        thinking_mode: @thinking_mode,
        synthesis_context: comparison
      ).regenerate!
    end

    log "PostRegenerationJob complete for Post##{@post.id}"
    complete_processing_run!(final_step: "complete")

  rescue Timeout::Error => e
    log "PostRegenerationJob timed out for Post##{@post&.id} (thinking_mode: #{@thinking_mode})"

    level = @thinking_mode == :max_thinking ? :error : :warning
    Sentry.capture_message(
      "PostRegenerationJob hit timeout (#{@thinking_mode})",
      level: level,
      extra: { post_id: @post&.id, bundle_id: @bundle&.id, thinking_mode: @thinking_mode.to_s }
    )

    timeout_processing_run!(final_step: "timeout")
    @post&.update!(generation_status: "failed", async_job_type: nil, async_job_started_at: nil)

  rescue => e
    log "PostRegenerationJob failed: #{e.class}: #{e.message}"
    log e.backtrace.first(5).join("\n") if e.backtrace

    Sentry.capture_exception(e, extra: {
      post_id: @post&.id,
      bundle_id: @bundle&.id,
      job_id: job_id
    })

    fail_processing_run!(error: e, final_step: "failed")
    # Service already sets failed + clears async fields, but this is the safety net
    # for cases where the process dies before the service rescue runs.
    @post&.update!(generation_status: "failed", async_job_type: nil, async_job_started_at: nil)

    raise  # Re-raise for Solid Queue retry
  end
end
