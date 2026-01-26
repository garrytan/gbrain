class PostGenerationService
  # Only generate posts for content from 2026 onwards (fresh scrape cutoff)
  MIN_PUBLISH_DATE = Date.new(2026, 1, 1).freeze

  def initialize(content_bundle, llm: nil)
    @bundle = content_bundle
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
  end

  def generate!
    # Enforce minimum date - don't generate posts for old content
    root_date = @bundle.root_content_source&.published_at&.to_date
    if root_date && root_date < MIN_PUBLISH_DATE
      Rails.logger.info "[PostGenerationService] Skipping bundle #{@bundle.id}: published #{root_date} is before #{MIN_PUBLISH_DATE}"
      return nil
    end
    # Create draft post with unique slug (force_unique to avoid race conditions)
    draft_title = "Draft: #{@bundle.display_headline || @bundle.root_content_source.raw_content.to_s.truncate(50)}"
    post = Post.create!(
      content_bundle: @bundle,
      author: User.garry_tan,
      title: draft_title,
      slug: unique_slug(draft_title, force_unique: true),
      status: :draft,
      generation_status: :generating,
      visibility: :public,
      display_date: @bundle.root_content_source&.published_at
    )

    begin
      # Build and store the prompt
      generation_prompt = prompt

      structured, raw_response = generate_with_tool_use(generation_prompt)

      new_slug = unique_slug(structured[:title])

      post.update!(
        title: structured[:title],
        subtitle: structured[:subtitle],
        structured_content: {
          "tldr" => structured[:tldr],
          "body" => structured[:body],
          "call_to_action" => structured[:call_to_action],
          "related_links" => structured[:related_links],
          "featured_image_index" => structured[:featured_image_index],
          "channels" => structured[:channels]
        },
        generation_prompt: generation_prompt,
        generation_response: raw_response,
        generation_status: :generated,
        generated_at: Time.current
      )

      # Update slug via permaslug system (preserves old URLs)
      post.update_slug!(new_slug) if new_slug != post.slug

      # Attach featured image if selected
      attach_featured_image(post, structured[:featured_image_index])

      # Save channel classifications from LLM response
      save_channel_classifications(post, structured[:channels])

    rescue => e
      post.update!(generation_status: :failed)
      Rails.logger.error("[PostGeneration] Failed for bundle #{@bundle.id}: #{e.message}")
      raise
    end

    post
  end

  private

  def generate_with_tool_use(generation_prompt)
    response = @llm.chat(
      messages: [{ role: :user, content: generation_prompt }],
      tools: [generation_tool],
      tool_choice: { type: "tool", name: "create_post" },
      max_tokens: 16384
    )

    # Extract tool use result from LlmClient response
    tool_use = response[:tool_use]&.first
    raise "No tool response from LLM" unless tool_use

    input = tool_use[:input]
    structured = input.is_a?(Hash) ? input.deep_symbolize_keys : input.to_h.deep_symbolize_keys

    # Format the raw response as JSON for storage
    raw_response = JSON.pretty_generate(tool_use[:input])

    [structured, raw_response]
  end

  def generation_tool
    {
      name: "create_post",
      description: "Create a blog post from political content",
      input_schema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Incendiary, punchy headline, 5-10 words. Make it provocative and attention-grabbing." },
          subtitle: { type: "string", description: "Provocative deck/subtitle, 100-150 characters. Should hook readers and add urgency." },
          tldr: { type: "string", description: "1-2 sentence summary that captures the key point. Be direct and specific." },
          body: { type: "string", description: "Full markdown body with inline links, tweet embeds, and formatting" },
          featured_image_index: { type: "integer", description: "0-based index of which image to use as featured image. Prefer large editorial photographs over small screenshots or icons. ALWAYS select one if images are available." },
          call_to_action: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["read", "apply", "sign", "attend", "email", "call", "share"],
                description: "read=link to prominent source article (Pirate Wires, Chronicle, etc.), apply=applications/programs, sign=petitions, attend=events, email=contact officials, call=phone campaigns, share=spread the word"
              },
              text: { type: "string", description: "Action in imperative form (e.g., 'Read the full investigation', 'Apply to the Leadership Program')" },
              url: { type: "string", description: "Link - REQUIRED for 'read' type, should link to the main source article" },
              deadline: { type: "string", description: "Date if mentioned" }
            },
            required: ["type", "text"]
          },
          related_links: {
            type: "array",
            description: "Links referenced or relevant to this post",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "Display title for the link" },
                url: { type: "string", description: "The URL" },
                source: { type: "string", description: "Source name (e.g., 'SF Chronicle', '@garrytan')" }
              },
              required: ["title", "url"]
            }
          },
          channels: {
            type: "array",
            description: "1-3 channel names this post belongs to. Use exact names from the provided list.",
            items: { type: "string" }
          }
        },
        required: ["title", "subtitle", "tldr", "body", "channels"]
      }
    }
  end

  def prompt
    PostPromptBuilder.new(@bundle).build
  end

  def save_channel_classifications(post, channel_names)
    return if channel_names.blank?

    channel_names.each do |name|
      channel = Channel.find_by(name: name)
      next unless channel

      post.post_classifications.find_or_create_by!(channel: channel) do |pc|
        pc.confidence = 1.0
        pc.inherited = false
      end
    end
  end

  def unique_slug(title, force_unique: false)
    # Generate base slug from title
    base_slug = title.to_s
      .parameterize
      .gsub(/_+/, "-")           # Replace underscores with hyphens
      .gsub(/-+/, "-")           # Collapse multiple hyphens
      .gsub(/\A-|-\z/, "")       # Remove leading/trailing hyphens

    # Fall back to UUID if slug is empty or invalid
    if base_slug.empty? || !base_slug.match?(/\A[a-z0-9-]+\z/)
      base_slug = "post-#{SecureRandom.uuid}"
    end

    # For drafts, always add random suffix to avoid race conditions
    if force_unique
      return "#{base_slug}-#{SecureRandom.hex(4)}"
    end

    slug = base_slug
    while Post.exists?(slug: slug)
      slug = "#{base_slug}-#{SecureRandom.hex(4)}"
    end

    slug
  end

  def attach_featured_image(post, image_index)
    return unless image_index.present? && image_index.is_a?(Integer)

    formatter = ContentBundleFormatter.new(@bundle)
    images = formatter.all_bundle_images

    return if image_index < 0 || image_index >= images.length

    source_image = images[image_index]
    return unless source_image

    # Try to get image data - prefer S3 (reliable), fall back to original URL
    if source_image.file&.attached?
      post.featured_image.attach(
        io: StringIO.new(source_image.file.download),
        filename: source_image.file.filename.to_s,
        content_type: source_image.file.content_type
      )
    elsif source_image.original_url.present?
      # Fall back to original URL (may fail due to Twitter blocks)
      require "open-uri"
      image_data = URI.open(source_image.original_url).read
      filename = File.basename(URI.parse(source_image.original_url).path)
      post.featured_image.attach(
        io: StringIO.new(image_data),
        filename: filename,
        content_type: "image/jpeg"
      )
    end
  rescue => e
    Rails.logger.warn("[PostGeneration] Failed to attach featured image: #{e.message}")
  end
end
