# Regenerates a Post's content using its existing content bundle.
#
# Unlike PostReingestJob (which re-fetches content + regenerates),
# this job ONLY regenerates — no new content discovery or crawling.
#
# Supports chaining: when chain_next: :mega, after the LFG pass completes
# it enqueues a second PostRegenerationJob with synthesis: true (MEGA).
# This creates the LFG→MEGA two-pass workflow:
#
#   Part A (LFG)                    Part B (MEGA)
#   ┌─────────────────────┐        ┌─────────────────────┐
#   │ Research → Write →  │  ──→   │ Compare → Research → │
#   │ Source Audit        │  new   │ Write → Source Audit │
#   └─────────────────────┘  job   └─────────────────────┘
#                                          │
#                                          ▼
#                                   ┌─────────────────────┐
#                                   │ Auto Fact-Check      │
#                                   │ (after final pass)   │
#                                   └─────────────────────┘
#
# Includes ProcessingRun tracking, timeout, and error recovery so
# posts don't get stuck in "generating" state if the worker dies.
#
# Usage:
#   PostRegenerationJob.perform_later(post.id)
#   PostRegenerationJob.perform_later(post.id, thinking_mode: "max_thinking", chain_next: :mega)
#
class PostRegenerationJob < ApplicationJob
  include AsyncStateSafetyNet
  include AutoFactCheckable
  include ProcessingRunnable
  include VerboseLogging

  queue_as :high
  limits_concurrency to: 1, key: ->(post_id, **) { "post_generation_#{post_id}" }, group: "PostContentJob"

  STANDARD_TIMEOUT = 10.minutes
  MAX_THINKING_TIMEOUT = 30.minutes
  SYNTHESIS_TIMEOUT = 40.minutes

  # Custom exception so inner Timeout::Error (from API clients) doesn't trigger
  # the overall timeout handler. See PostReingestJob::JobTimeout for details.
  class JobTimeout < StandardError; end

  def proctitle_description
    post_id = arguments.first
    "PostRegenerationJob(Post##{post_id})"
  end

  def perform(post_id, thinking_mode: "standard", synthesis: false, chain_next: nil, skip_discovery: false, revise: false)
    @thinking_mode = thinking_mode.to_sym
    @synthesis = ActiveModel::Type::Boolean.new.cast(synthesis)
    @chain_next = chain_next&.to_sym
    @skip_discovery = ActiveModel::Type::Boolean.new.cast(skip_discovery)
    @revise = ActiveModel::Type::Boolean.new.cast(revise)
    timeout = if @revise
      PostReviseService::REVISE_TIMEOUT
    elsif @synthesis
      SYNTHESIS_TIMEOUT
    elsif @thinking_mode == :max_thinking
      MAX_THINKING_TIMEOUT
    else
      STANDARD_TIMEOUT
    end
    soft_deadline = Time.current + timeout - 30.seconds  # Cooperative check fires before hard timeout

    @post = Post.find(post_id)
    @bundle = @post.content_bundle

    unless @bundle
      log "Post ##{post_id} has no content bundle - cannot regenerate"
      @post.update!(generation_status: "failed", async_job_type: nil, async_job_started_at: nil)
      return
    end

    start_processing_run!(target: @post, content_bundle: @bundle,
                          metadata: { thinking_mode: @thinking_mode.to_s, synthesis: @synthesis,
                                      chain_next: @chain_next.to_s.presence, revise: @revise }.compact)

    log "Starting PostRegenerationJob for Post##{@post.id}: #{@post.title.truncate(50)} (thinking_mode: #{@thinking_mode}, synthesis: #{@synthesis}, revise: #{@revise}, chain_next: #{@chain_next || 'nil'})"

    Timeout.timeout(timeout, JobTimeout) do
      if @revise
        # REVISE: surgical improvement using existing Phase 1 artifacts
        PostReviseService.new(
          @post,
          processing_run: @processing_run,
          deadline: soft_deadline
        ).revise!
      else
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
          synthesis_context: comparison,
          preserve_async_fields: @chain_next.present?,
          skip_discovery: @skip_discovery,
          deadline: soft_deadline
        ).regenerate!
      end
    end

    log "PostRegenerationJob complete for Post##{@post.id}"
    complete_processing_run!(final_step: "complete")

    @post.reload
    @post.enqueue_featured_image_generation

    # Chain: enqueue Part B (MEGA) after Part A (LFG) succeeds
    enqueue_chain_part_b! if @chain_next == :mega

    # Auto fact-check after final regeneration (skip Part A of LFG→MEGA chain)
    enqueue_auto_fact_check! unless @chain_next == :mega

  rescue PostGenerationCore::DeadlineExceeded => e
    log "PostRegenerationJob hit cooperative deadline for Post##{@post&.id} (thinking_mode: #{@thinking_mode})"

    Sentry.capture_message(
      "PostRegenerationJob hit cooperative deadline (#{@thinking_mode})",
      level: @thinking_mode == :max_thinking ? :error : :warning,
      extra: { post_id: @post&.id, bundle_id: @bundle&.id, thinking_mode: @thinking_mode.to_s }
    )

    timeout_processing_run!(final_step: "timeout")

  rescue JobTimeout => e
    log "PostRegenerationJob timed out for Post##{@post&.id} (thinking_mode: #{@thinking_mode})"

    level = @thinking_mode == :max_thinking ? :error : :warning
    Sentry.capture_message(
      "PostRegenerationJob hit timeout (#{@thinking_mode})",
      level: level,
      extra: { post_id: @post&.id, bundle_id: @bundle&.id, thinking_mode: @thinking_mode.to_s }
    )

    timeout_processing_run!(final_step: "timeout")

  rescue => e
    log "PostRegenerationJob failed: #{e.class}: #{e.message}"
    log e.backtrace.first(5).join("\n") if e.backtrace

    Sentry.capture_exception(e, extra: {
      post_id: @post&.id,
      bundle_id: @bundle&.id,
      job_id: job_id
    })

    fail_processing_run!(error: e, final_step: "failed")
    raise  # Re-raise for Solid Queue retry
  end

  private

  # Enqueue Part B of an LFG→MEGA chain. Part A just completed with content saved;
  # now kick off a MEGA regeneration (with version synthesis) as a new job.
  # If enqueue fails, leave the post with Part A's content as a successful generation.
  def enqueue_chain_part_b!
    # Derive Part B async_job_type from Part A's (e.g. "lfg_mega_regen_a" → "lfg_mega_regen_b")
    part_b_type = @post.async_job_type&.sub(/_a\z/, "_b") || "lfg_mega_regen_b"

    log "Chaining to Part B (MEGA) for Post##{@post.id} (async_job_type: #{part_b_type})"
    @post.update!(async_job_type: part_b_type, async_job_started_at: Time.current)
    PostRegenerationJob.perform_later(@post.id, thinking_mode: "max_thinking", synthesis: true, skip_discovery: @skip_discovery)
  rescue => e
    # Enqueue failed (e.g. queue down). Post keeps Part A content with status "generated".
    Rails.logger.error("[PostRegenerationJob] Failed to enqueue Part B for Post##{@post&.id}: #{e.class}: #{e.message}")
    @post&.update!(async_job_type: nil, async_job_started_at: nil)
  end
end
