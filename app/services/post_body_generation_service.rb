# Generates a full body for an outline-only post.
#
# Unlike PostReviseService (which revises existing content with surgical-edit rules),
# this service generates fresh content from the outline and research — no revise_context.
# This produces a clean generation prompt instead of "preserve existing structure" rules
# that make no sense when there is no existing body.
#
#   ┌────────────────────────────────────────────────────────┐
#   │ Phase 2 (Write) → Phase 3 (Source Audit)              │
#   │ Preserves: outline, research_context, research_briefing│
#   │ Generates: title, subtitle, body, tldr, channels       │
#   │ Flips: outline_only → false                            │
#   └────────────────────────────────────────────────────────┘
#
class PostBodyGenerationService
  include PostGenerationCore

  def initialize(post, llm: nil, processing_run: nil)
    @post = post
    @bundle = post.content_bundle
    @thinking_mode = :max_thinking
    @thinking_strategy = ThinkingStrategy.deep
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
    @processing_run = processing_run
  end

  def generate!
    raise "Cannot generate without content bundle" unless @bundle.present?
    raise "Cannot generate without outline" unless @post.outline.present?

    outline = @post.outline.deep_symbolize_keys

    @post.update_column(:generation_status, "phase_2_write")
    @processing_run&.start_phase_2!

    # Phase 2: Write (no revise_context → clean generation prompt)
    prompt_builder = PostPromptBuilder.new(
      @bundle,
      research: @post.research_context,
      outline: outline,
      user_prompt: @post.user_prompt,
      processing_run: @processing_run,
      research_briefing: @post.research_briefing
      # NOTE: no revise_context — fresh generation, not revision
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

    # Validate body was actually generated
    raise "Body generation produced no body text" if structured[:body].blank?

    post_process_body!(structured, outline)

    # Phase 3: Source audit
    run_phase_3!(structured)

    # Safety net: strip unknown URLs (after Phase 3 so audit URLs are in allowlist)
    structured[:body] = strip_unknown_urls(structured[:body]) if structured[:body].present?

    log_info "Body generated: \"#{structured[:title]}\" (#{structured[:body]&.length || 0} chars)"

    # Update post — flip outline_only, save generated content
    @post.update!(
      outline_only: false,
      title: structured[:title],
      subtitle: structured[:subtitle],
      structured_content: build_structured_content(structured, outline: outline),
      generation_prompt: generation_prompt,
      generation_response: raw_response,
      generated_at: Time.current
    )
    # NOTE: outline, research_context, research_briefing are NOT overwritten

    # Post-gen: featured image, channels
    attach_featured_image(@post, outline[:featured_media_id])
    if outline[:featured_media_caption].present?
      @post.update!(image_caption: outline[:featured_media_caption])
    end
    save_channel_classifications(@post, structured[:channels], replace: true)
    auto_regenerate_x_thread!(@post, reason: "Body generated from outline")
  end
end
