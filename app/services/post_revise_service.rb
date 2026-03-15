# Revise tier: surgical improvement of existing generated posts.
#
# Unlike PostRegenerationService (which re-runs the full pipeline),
# PostReviseService preserves existing Phase 1 artifacts (outline, research,
# research_briefing) and only re-runs Phase 2 (writing) + Phase 3 (audit).
#
# Two modes:
#   ┌──────────────────────────────────────────────────────────────────┐
#   │ WITH FEEDBACK (user_prompt present):                            │
#   │   Phase 1.5 (PostOutlineEnhancerService) → Phase 2 → Phase 3   │
#   │   Outline enhanced with targeted research, then surgical edit   │
#   │                                                                  │
#   │ WITHOUT FEEDBACK (quality upgrade):                              │
#   │   Phase 2 → Phase 3                                             │
#   │   Opus rewrites existing Quick draft with higher polish         │
#   └──────────────────────────────────────────────────────────────────┘
#
# Preserves: outline, research_context, research_briefing
# Overwrites: title, subtitle, structured_content, generation_prompt/response
#
# Tool-shaped methods (enhance_outline, write_revision) are designed for
# future extraction as 2.0 agent tools. See docs/designs/POST_GEN_AGENT_2.0.md.
#
class PostReviseService
  include PostGenerationCore  # For Phase 2+3 shared helpers

  REVISE_TIMEOUT = 20.minutes

  def initialize(post, llm: nil, processing_run: nil, deadline: nil)
    @post = post
    @bundle = post.content_bundle
    @thinking_mode = :max_thinking  # Revise always uses Opus
    @deadline = deadline
    model = AnthropicAdapter::MODEL_OPUS
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: model))
    @processing_run = processing_run
    @original_status = post.status  # Preserve to restore after revision

    # Read existing Phase 1 artifacts
    @prior_outline = post.outline&.deep_symbolize_keys
    @prior_research = post.research_context
    @prior_draft = post.structured_content
    @prior_research_briefing = post.research_briefing
  end

  def revise!
    raise "Cannot revise without content bundle" unless @bundle.present?
    raise "Cannot revise without existing outline" unless @prior_outline.present?
    raise "Cannot revise without existing draft" unless @prior_draft.present?

    @post.update!(generation_status: :generating)

    begin
      # Process any URLs found in revision instructions
      PostContentAdderService.new(@post).process_pending!

      # Snapshot current content before overwriting
      if @post.generated_at.present?
        PostVersion.snapshot!(@post, trigger: "regeneration", processing_run: @processing_run)
      end

      # Phase 1.5: Outline enhancement (only when feedback present)
      outline = if @post.user_prompt.present?
        log_info "Phase 1.5: Enhancing outline with editorial feedback"
        @post.update_column(:generation_status, "phase_1_research")
        @processing_run&.start_phase_1!

        enhancer = PostOutlineEnhancerService.new(@post, llm: @llm)
        result = enhancer.enhance!(
          outline: @prior_outline,
          feedback: @post.user_prompt,
          research_context: @prior_research
        )

        @processing_run&.complete_phase_1!(
          research_prompt: result[:prompt],
          research_response: result[:response]
        )
        check_deadline!

        additions = result[:research_additions]
        log_info "Outline enhanced: #{additions.length} search(es) performed"
        result[:enhanced_outline]
      else
        log_info "Quality upgrade mode: using existing outline as-is"
        @prior_outline
      end

      # Phase 2: Write revised version
      log_info "Phase 2: Writing revised draft"
      @post.update_column(:generation_status, "phase_2_write")
      @processing_run&.start_phase_2!

      # Ensure outline has symbol keys (may have string keys from JSON deserialization)
      outline = outline.deep_symbolize_keys if outline.is_a?(Hash)

      prompt_builder = PostPromptBuilder.new(
        @bundle,
        research: @prior_research,
        outline: outline,
        user_prompt: @post.user_prompt,
        processing_run: @processing_run,
        research_briefing: @prior_research_briefing,
        revise_context: {
          prior_title: @post.title,
          prior_subtitle: @post.subtitle,
          prior_body: @prior_draft&.dig("body"),
          prior_tldr: @prior_draft&.dig("tldr")
        }
      )
      generation_prompt = prompt_builder.build

      # Persist source index for citation resolution
      if prompt_builder.source_index.present?
        begin
          @post.update_column(:source_index, prompt_builder.source_index)
          log_info "Source index: #{prompt_builder.source_index.length} sources saved"
        rescue StandardError => e
          log_info "Source index save failed (non-fatal): #{e.message}"
        end
      end

      log_info "Prompt built (#{generation_prompt.length} chars)"
      structured, raw_response = generate_with_tool_use(generation_prompt)

      @processing_run&.complete_phase_2!(
        generation_prompt: generation_prompt,
        generation_response: raw_response
      )
      check_deadline!

      # Post-process body (shared with run_generation_pipeline)
      post_process_body!(structured, outline)

      # Phase 3: Source audit (shared with run_generation_pipeline)
      run_phase_3!(structured)

      # Safety net: strip unknown URLs (after Phase 3 so audit URLs are in allowlist)
      if structured[:body].present?
        structured[:body] = strip_unknown_urls(structured[:body])
      end

      log_info "Revised: \"#{structured[:title]}\" (#{structured[:body]&.length || 0} chars body)"

      # Update post — preserve outline/research/briefing, only update writing output
      @post.update!(
        title: structured[:title],
        subtitle: structured[:subtitle],
        structured_content: build_structured_content(structured, outline: outline),
        generation_prompt: generation_prompt,
        generation_response: raw_response,
        generation_status: :generated,
        status: @original_status,
        generated_at: Time.current,
        async_job_type: nil,
        async_job_started_at: nil
      )
      # NOTE: outline, research_context, research_briefing are NOT overwritten

      # Post-gen: featured image, channels, X thread, notification
      attach_featured_image(@post, outline[:featured_media_id])
      if outline[:featured_media_caption].present?
        @post.update!(image_caption: outline[:featured_media_caption])
      end
      save_channel_classifications(@post, structured[:channels], replace: true)
      auto_regenerate_x_thread!(@post)
      AdminMailer.post_draft_ready(@post).deliver_later

    rescue PostResearchService::ResearchFailedError => e
      @post.update!(generation_status: :failed, async_job_type: nil, async_job_started_at: nil)
      log_error "Outline enhancement failed for post #{@post.id}: #{e.message}"
      Sentry.capture_exception(e, extra: { post_id: @post.id, phase: "outline_enhancement" }) if defined?(Sentry)
      raise
    rescue => e
      error_type = case e
      when ->(err) { err.class.name.start_with?("Anthropic::") && err.class.name.include?("RateLimit") }
        "transient"
      when ->(err) { err.class.name.start_with?("Anthropic::") }
        "api_error"
      else
        "unknown"
      end

      @post.update!(generation_status: :failed, async_job_type: nil, async_job_started_at: nil)
      log_error "#{error_type.capitalize} error for post #{@post.id}: #{e.class} - #{e.message}"

      if error_type != "transient" && defined?(Sentry)
        Sentry.capture_exception(e, extra: { post_id: @post.id, error_type: error_type })
      end

      raise
    end

    @post
  end

  private

  # auto_regenerate_x_thread! is defined on PostRegenerationService, not PostGenerationCore.
  # Replicate the behavior here: supersede existing threads, create new one, enqueue design job.
  def auto_regenerate_x_thread!(post)
    return if post.outline_only?

    post.x_threads.where.not(generation_status: "failed").update_all(
      generation_status: "failed",
      last_error: "Superseded by post revision"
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
    log_info "Auto-regenerated XThread##{x_thread.id} for Post##{post.id}"
  rescue StandardError => e
    log_error "Auto X thread regen failed for Post##{post.id}: #{e.class}: #{e.message}"
    Sentry.capture_exception(e, extra: { post_id: post.id }) if defined?(Sentry)
  end
end
