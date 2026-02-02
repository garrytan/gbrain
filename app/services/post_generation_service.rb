class PostGenerationService
  include PostGenerationCore

  # Only generate posts for content from 2026 onwards (fresh scrape cutoff)
  MIN_PUBLISH_DATE = Date.new(2026, 1, 1).freeze

  def initialize(content_bundle, llm: nil, processing_run: nil)
    @bundle = content_bundle
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
    @processing_run = processing_run
  end

  def generate!
    # Enforce minimum date - don't generate posts for old content
    root_date = @bundle.root_content_source&.published_at&.to_date
    if root_date && root_date < MIN_PUBLISH_DATE
      Rails.logger.info "[PostGenerationService] Skipping bundle #{@bundle.id}: published #{root_date} is before #{MIN_PUBLISH_DATE}"
      return nil
    end

    # Create draft post
    draft_title = "Draft: #{@bundle.display_headline || @bundle.root_content_source.raw_content.to_s.truncate(50)}"
    post = Post.create!(
      content_bundle: @bundle,
      author: User.garry_tan,
      title: draft_title,
      status: :draft,
      generation_status: :generating,
      visibility: :public,
      display_date: @bundle.root_content_source&.published_at
    )

    # Store post reference for the pipeline
    @post = post

    begin
      # Run the 2-phase pipeline
      result = run_generation_pipeline

      # Update post with generated content
      post.update!(
        title: result[:structured][:title],
        subtitle: result[:structured][:subtitle],
        structured_content: build_structured_content(result[:structured], outline: result[:outline]),
        research_context: build_research_context(result[:research]),
        outline: build_outline_data(result[:outline]),
        generation_prompt: result[:generation_prompt],
        generation_response: result[:raw_response],
        generation_status: :generated,
        generated_at: Time.current,
        async_job_type: nil,
        async_job_started_at: nil
      )

      # Attach featured image and caption from outline (Phase 1 decisions)
      featured_media_id = result[:outline]&.dig(:featured_media_id)
      attach_featured_image(post, featured_media_id)

      # Set image caption from outline
      if result[:outline]&.dig(:featured_media_caption).present?
        post.update!(image_caption: result[:outline][:featured_media_caption])
      end

      # Save channel classifications
      save_channel_classifications(post, result[:structured][:channels])

    rescue => e
      post.update!(generation_status: :failed, async_job_type: nil, async_job_started_at: nil)
      Rails.logger.error("[PostGeneration] Failed for bundle #{@bundle.id}: #{e.message}")
      raise
    end

    post
  end
end
