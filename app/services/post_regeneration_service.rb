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

      # Update post with regenerated content (restore original status)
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
      # When chaining jobs (LFG→MEGA), preserve async fields so the next job can transition.
      # The calling job handles setting async_job_type for Part B.
      unless @preserve_async_fields
        update_attrs[:async_job_type] = nil
        update_attrs[:async_job_started_at] = nil
      end
      @post.update!(update_attrs)

      # Attach new featured image and caption from outline (Phase 1 decisions)
      featured_media_id = result[:outline]&.dig(:featured_media_id)
      attach_featured_image(@post, featured_media_id)

      # Set image caption from outline
      if result[:outline]&.dig(:featured_media_caption).present?
        @post.update!(image_caption: result[:outline][:featured_media_caption])
      end

      # Update channel classifications (replace old ones)
      save_channel_classifications(@post, result[:structured][:channels], replace: true)

      # Phase 4: Auto-regenerate X thread (non-fatal, non-blocking)
      auto_regenerate_x_thread!(@post)

      # Email author when generation completes (skip Part A of LFG→MEGA chain)
      AdminMailer.post_draft_ready(@post).deliver_later unless @preserve_async_fields

    rescue PostResearchService::ResearchFailedError => e
      # Research phase incomplete
      @post.update!(generation_status: :failed, async_job_type: nil, async_job_started_at: nil)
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

      @post.update!(generation_status: :failed, async_job_type: nil, async_job_started_at: nil)
      Rails.logger.error("[PostRegeneration] #{error_type.capitalize} error for post #{@post.id}: #{e.class} - #{e.message}")

      # Report non-transient errors to Sentry
      if error_type != "transient" && defined?(Sentry)
        Sentry.capture_exception(e, extra: { post_id: @post.id, bundle_id: @bundle&.id, phase: "generation", error_type: error_type, outline_only: @post.outline_only? })
      end

      raise
    end

    @post
  end

  private

  # Auto-regenerate X thread after post content changes. Non-fatal.
  # Supersedes existing non-failed threads before creating a new one.
  def auto_regenerate_x_thread!(post)
    return if post.outline_only?

    # Supersede existing non-failed threads so unique index allows new one
    post.x_threads.where.not(generation_status: "failed").update_all(
      generation_status: "failed",
      last_error: "Superseded by post regeneration"
    )

    creator = post.approved_by || post.author || User.admins.first
    x_thread = XThread.create!(
      post: post,
      created_by: creator,
      tweets: [],
      posting_mode: "auto",
      generation_status: "generating",
      generation_started_at: Time.current,
      source_content_hash: Digest::SHA256.hexdigest(post.structured_content.to_json)
    )
    XThreadAutoDesignJob.perform_later(x_thread.id)
    Rails.logger.info("[PostRegeneration] Auto-regenerated XThread##{x_thread.id} for Post##{post.id}")
  rescue StandardError => e
    Rails.logger.error("[PostRegeneration] Auto X thread regen failed for Post##{post.id}: #{e.class}: #{e.message}")
    Sentry.capture_exception(e, extra: { post_id: post.id }) if defined?(Sentry)
  end
end
