class PostRegenerationService
  include PostGenerationCore

  # Fields that regeneration overwrites — used by drift-guard test to verify
  # PostVersion::SNAPSHOT_FIELDS covers everything we destroy.
  REGENERATION_FIELDS = %w[
    title subtitle structured_content research_context outline research_briefing
    generation_status
  ].freeze

  def initialize(post, llm: nil, processing_run: nil, thinking_mode: :standard, snapshot_trigger: "regeneration", synthesis_context: nil, preserve_async_fields: false, skip_discovery: false, deadline: nil)
    @post = post
    @bundle = post.content_bundle
    @original_status = post.status  # Preserve to restore after regeneration
    @thinking_mode = thinking_mode
    @snapshot_trigger = snapshot_trigger
    @synthesis_context = synthesis_context
    @preserve_async_fields = preserve_async_fields
    @skip_discovery = skip_discovery
    @deadline = deadline
    model = thinking_mode == :max_thinking ? AnthropicAdapter::MODEL_OPUS : AnthropicAdapter::MODEL_SONNET
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: model))
    @processing_run = processing_run
  end

  def regenerate!
    raise "Cannot regenerate posts without content bundle" unless @bundle.present?

    # Mark as generating (preserve original status to restore later)
    @post.update!(generation_status: :generating)

    begin
      # Process any URLs found in revision instructions
      PostContentAdderService.new(@post).process_pending!

      # Run the 2-phase pipeline
      result = run_generation_pipeline

      # Snapshot current content before overwriting (preserves what's about to be lost).
      # Skip on first generation — the "before" state is a placeholder not worth snapshotting.
      if @post.generated_at.present?
        PostVersion.snapshot!(@post, trigger: @snapshot_trigger, processing_run: @processing_run)
      end

      # Persist regenerated content + featured image + caption in one save
      # under stale-tolerant retry. See save_post_robustly! in
      # PostGenerationCore for the rationale (concurrent paths bump
      # lock_version during the 30-90s LLM phases).
      save_post_robustly!(@post) do |p|
        update_attrs = {
          title: result[:structured][:title],
          subtitle: result[:structured][:subtitle],
          structured_content: build_structured_content(result[:structured], outline: result[:outline]),
          research_context: build_research_context(result[:research]),
          outline: build_outline_data(result[:outline], research: result[:research]),
          research_briefing: result[:research_briefing],
          generation_prompt: result[:generation_prompt],
          generation_response: result[:raw_response],
          generation_status: :generated,
          status: @original_status,
          generated_at: Time.current
        }
        # When chaining jobs (LFG→MEGA), preserve async fields so the next job
        # can transition. The calling job handles setting async_job_type for
        # Part B.
        unless @preserve_async_fields
          update_attrs[:async_job_type] = nil
          update_attrs[:async_job_started_at] = nil
        end
        p.assign_attributes(update_attrs)

        featured_media_id = result[:outline]&.dig(:featured_media_id)
        attach_featured_image(p, featured_media_id)

        caption = result[:outline]&.dig(:featured_media_caption)
        p.image_caption = caption if caption.present?
      end

      # Update channel classifications (replace old ones)
      save_channel_classifications(@post, result[:structured][:channels], replace: true)

      # Phase 4: Auto-regenerate X thread (non-fatal, non-blocking)
      auto_regenerate_x_thread!(@post)

      # Email moved to FactCheckJob (fires after auto fact-check completes via AutoFactCheckable)

    rescue PostResearchService::ResearchFailedError => e
      # Research phase incomplete — robustly mark the post failed (skip the
      # lock_version check; this is a generation-pipeline column not edited
      # by users).
      mark_post_failed_robustly!(@post)
      Rails.logger.error("[PostRegeneration] Research failed for post #{@post.id}: #{e.message}")
      Sentry.capture_exception(e, extra: { post_id: @post.id, bundle_id: @bundle&.id, phase: "research", outline_only: @post.outline_only? }) if defined?(Sentry)
      raise
    rescue => e
      # Classify error type for logging
      error_type = case e
      when ->(err) { err.class.name.start_with?("Anthropic::") && err.class.name.include?("RateLimit") }
        "transient"
      when ->(err) { err.class.name.start_with?("Anthropic::") }
        "api_error"
      else
        "unknown"
      end

      mark_post_failed_robustly!(@post)
      Rails.logger.error("[PostRegeneration] #{error_type.capitalize} error for post #{@post.id}: #{e.class} - #{e.message}")

      # Report non-transient errors to Sentry
      if error_type != "transient" && defined?(Sentry)
        Sentry.capture_exception(e, extra: { post_id: @post.id, bundle_id: @bundle&.id, phase: "generation", error_type: error_type, outline_only: @post.outline_only? })
      end

      raise
    end

    @post
  end
end
