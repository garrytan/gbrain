class PostRegenerationService
  def initialize(post, llm: nil)
    @post = post
    @bundle = post.content_bundle
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
  end

  def regenerate!
    raise "Cannot regenerate posts without content bundle" unless @bundle.present?

    # Mark as generating
    @post.update!(generation_status: :generating, status: :draft)

    # Build and store the prompt
    generation_prompt = prompt

    structured, raw_response = generate_with_tool_use(generation_prompt)

    # Generate a new slug if title changed
    new_slug = unique_slug(structured[:title])

    # Update post content
    @post.update!(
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
    @post.update_slug!(new_slug) if new_slug != @post.slug

    # Attach new featured image if selected
    attach_featured_image(structured[:featured_image_index])

    # Update channel classifications (replace old ones)
    update_channel_classifications(structured[:channels])

    @post
  rescue => e
    @post.update!(generation_status: :failed)
    Rails.logger.error("[PostRegeneration] Failed for post #{@post.id}: #{e.message}")
    raise
  end

  private

  def generate_with_tool_use(generation_prompt)
    response = @llm.chat(
      messages: [{ role: :user, content: generation_prompt }],
      tools: [generation_tool],
      tool_choice: { type: "tool", name: "create_post" },
      max_tokens: 16384
    )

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

  def unique_slug(title)
    base_slug = title.parameterize

    # Check if this slug is already used by another post
    existing = Post.where.not(id: @post.id).where(slug: base_slug).exists?

    if existing
      "#{base_slug}-#{SecureRandom.hex(4)}"
    else
      base_slug
    end
  end

  def attach_featured_image(image_index)
    return unless image_index.present? && image_index.is_a?(Integer)

    formatter = ContentBundleFormatter.new(@bundle)
    images = formatter.all_bundle_images

    return if image_index < 0 || image_index >= images.length

    source_image = images[image_index]
    return unless source_image

    # Remove existing featured image
    @post.featured_image.purge if @post.featured_image.attached?

    # Attach new image
    if source_image.file&.attached?
      @post.featured_image.attach(
        io: StringIO.new(source_image.file.download),
        filename: source_image.file.filename.to_s,
        content_type: source_image.file.content_type
      )
    elsif source_image.original_url.present?
      require "open-uri"
      image_data = URI.open(source_image.original_url).read
      filename = File.basename(URI.parse(source_image.original_url).path)
      @post.featured_image.attach(
        io: StringIO.new(image_data),
        filename: filename,
        content_type: "image/jpeg"
      )
    end
  rescue => e
    Rails.logger.warn("[PostRegeneration] Failed to attach featured image: #{e.message}")
  end

  def update_channel_classifications(channel_names)
    return if channel_names.blank?

    # Remove old classifications
    @post.post_classifications.destroy_all

    # Add new ones
    channel_names.each do |name|
      channel = Channel.find_by(name: name)
      next unless channel

      @post.post_classifications.create!(
        channel: channel,
        confidence: 1.0,
        inherited: false
      )
    end
  end
end
