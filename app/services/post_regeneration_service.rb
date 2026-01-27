class PostRegenerationService
  include PostGenerationCore

  def initialize(post, llm: nil)
    @post = post
    @bundle = post.content_bundle
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
  end

  def regenerate!
    raise "Cannot regenerate posts without content bundle" unless @bundle.present?

    # Mark as generating
    @post.update!(generation_status: :generating, status: :draft)

    begin
      # Run the 2-phase pipeline
      result = run_generation_pipeline

      # Update post with regenerated content
      @post.update!(
        title: result[:structured][:title],
        subtitle: result[:structured][:subtitle],
        structured_content: build_structured_content(result[:structured]),
        research_context: build_research_context(result[:research]),
        outline: build_outline_data(result[:outline]),
        generation_prompt: result[:generation_prompt],
        generation_response: result[:raw_response],
        generation_status: :generated,
        generated_at: Time.current
      )

      # Attach new featured image if selected
      attach_featured_image(@post, result[:structured][:featured_image_index])

      # Update channel classifications (replace old ones)
      save_channel_classifications(@post, result[:structured][:channels], replace: true)

    rescue => e
      @post.update!(generation_status: :failed)
      Rails.logger.error("[PostRegeneration] Failed for post #{@post.id}: #{e.message}")
      raise
    end

    @post
  end
end
