# Shared logic for post generation (new posts) and regeneration (existing posts)
# Both PostGenerationService and PostRegenerationService include this module.
module PostGenerationCore
  extend ActiveSupport::Concern

  private

  # Run the 2-phase generation pipeline: Research → Write
  # Returns: { research:, outline:, structured:, raw_response:, generation_prompt: }
  def run_generation_pipeline
    bundle_id = @bundle.id
    post_id = @post&.id

    # ─────────────────────────────────────────────────────────────
    # PHASE 1: RESEARCH + PLANNING (Agentic, includes optional outline)
    # ─────────────────────────────────────────────────────────────
    log_info "Phase 1: Research + Planning for bundle #{bundle_id}" + (post_id ? " (post #{post_id})" : "")
    research_service = PostResearchService.new(@bundle, llm: @llm)
    research = research_service.research!

    # Log research results
    prior_takes_count = research[:prior_takes]&.length || 0
    context_count = research[:related_context]&.length || 0
    facts_count = research[:key_facts]&.length || 0
    tool_calls = research[:tool_log]&.length || 0
    log_info "Research complete: #{prior_takes_count} prior takes, #{context_count} context items, #{facts_count} key facts (#{tool_calls} tool calls)"

    # Outline comes from research phase (may be nil for simple content)
    outline = research[:outline]
    if outline
      sections = outline[:sections]&.map { |s| s[:header] }&.join(", ") || "none"
      log_info "Outline generated with #{outline[:sections]&.length || 0} sections: #{sections}"
    else
      log_info "No outline (skip_outline: #{research[:skip_outline]}, reason: #{research[:skip_outline_reason]})"
    end

    # ─────────────────────────────────────────────────────────────
    # PHASE 2: WRITE (Single call with structured tool)
    # ─────────────────────────────────────────────────────────────
    log_info "Phase 2: Write for bundle #{bundle_id}"
    generation_prompt = PostPromptBuilder.new(@bundle, research: research, outline: outline).build
    log_info "Prompt built (#{generation_prompt.length} chars)"

    structured, raw_response = generate_with_tool_use(generation_prompt)

    # Log generation results
    log_info "Generated: \"#{structured[:title]}\" (#{structured[:body]&.length || 0} chars body)"
    if structured[:meta]&.dig(:confidence)
      log_info "Confidence: #{structured[:meta][:confidence]} - #{structured[:meta][:confidence_reason]}"
    end

    {
      research: research,
      outline: outline,
      structured: structured,
      raw_response: raw_response,
      generation_prompt: generation_prompt
    }
  end

  def log_info(message)
    Rails.logger.info "[#{self.class.name}] #{message}"
  end

  def log_warn(message)
    Rails.logger.warn "[#{self.class.name}] #{message}"
  end

  def log_error(message)
    Rails.logger.error "[#{self.class.name}] #{message}"
  end

  # Build the research_context hash for storage
  def build_research_context(research)
    {
      "prior_takes" => research[:prior_takes],
      "related_context" => research[:related_context],
      "key_facts" => research[:key_facts],
      "tool_log" => research[:tool_log],
      "skip_outline" => research[:skip_outline],
      "skip_outline_reason" => research[:skip_outline_reason],
      "research_prompt" => research[:research_prompt],
      "research_response" => research[:research_response]
    }
  end

  # Build the outline hash for storage (or nil if no outline)
  def build_outline_data(outline)
    return nil unless outline

    {
      "hook" => outline[:hook],
      "featured_media_id" => outline[:featured_media_id],
      "sections" => outline[:sections],
      "closing" => outline[:closing],
      "cta_recommendation" => outline[:cta_recommendation]
    }
  end

  # Build the structured_content hash for storage
  def build_structured_content(structured)
    {
      "tldr" => structured[:tldr],
      "body" => structured[:body],
      "call_to_action" => structured[:call_to_action],
      "related_links" => structured[:related_links],
      "featured_media_id" => structured[:featured_media_id],
      "channels" => structured[:channels],
      "meta" => structured[:meta]
    }
  end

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
          body: { type: "string", description: "Full markdown body with inline links, tweet embeds ({{tweet:URL}}), inline media embeds ({{media:ID}}), and formatting. NEVER embed the featured_media_id in the body - it already appears as the hero image." },
          featured_media_id: { type: "integer", description: "ContentMedia ID for the hero image (from Available Media table). Prefer large editorial photographs. ALWAYS select one if media is available. Do NOT use this ID as inline media." },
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
          },
          meta: {
            type: "object",
            description: "Optional feedback on this generation - report struggles, missing context, or suggestions",
            properties: {
              confusion: {
                type: "array",
                items: { type: "string" },
                description: "Things that were unclear or ambiguous in the source content"
              },
              missing_info: {
                type: "array",
                items: { type: "string" },
                description: "Information you wished you had access to (prior coverage, background, etc.)"
              },
              prompt_suggestions: {
                type: "array",
                items: { type: "string" },
                description: "Ways the prompt could be improved for better results"
              },
              confidence: {
                type: "string",
                enum: ["high", "medium", "low"],
                description: "Your confidence in this post's quality"
              },
              confidence_reason: {
                type: "string",
                description: "Why you rated confidence this way"
              }
            }
          }
        },
        required: ["title", "subtitle", "tldr", "body", "channels"]
      }
    }
  end

  def attach_featured_image(post, media_id)
    return unless media_id.present? && media_id.is_a?(Integer)

    # Look up ContentMedia by ID
    source_media = ContentMedia.find_by(id: media_id)

    unless source_media
      log_warn "Featured media ID #{media_id} not found"
      return
    end

    # For videos, use thumbnail if available
    source_image = source_media.video? ? source_media.thumbnail : source_media

    unless source_image
      log_warn "No displayable image for media ID #{media_id} (video without thumbnail)"
      return
    end

    # Remove existing featured image if regenerating
    if post.featured_image.attached?
      post.featured_image.purge
      log_info "Purged existing featured image"
    end

    # Try to get image data - prefer S3 (reliable), fall back to original URL
    if source_image.file&.attached?
      post.featured_image.attach(
        io: StringIO.new(source_image.file.download),
        filename: source_image.file.filename.to_s,
        content_type: source_image.file.content_type
      )
      log_info "Attached featured image from S3: #{source_image.file.filename} (media ID #{media_id})"
    elsif source_image.original_url.present?
      require "open-uri"
      image_data = URI.open(source_image.original_url).read
      filename = File.basename(URI.parse(source_image.original_url).path)
      post.featured_image.attach(
        io: StringIO.new(image_data),
        filename: filename,
        content_type: "image/jpeg"
      )
      log_info "Attached featured image from URL: #{filename} (media ID #{media_id})"
    else
      log_warn "No image data available for media ID #{media_id}"
    end
  rescue => e
    log_warn "Failed to attach featured image: #{e.message}"
  end

  def save_channel_classifications(post, channel_names, replace: false)
    return if channel_names.blank?

    # Remove old classifications if replacing (regeneration)
    if replace
      old_count = post.post_classifications.count
      post.post_classifications.destroy_all
      log_info "Removed #{old_count} old channel classifications" if old_count > 0
    end

    added = []
    channel_names.each do |name|
      channel = Channel.find_by(name: name)
      unless channel
        log_warn "Channel not found: #{name}"
        next
      end

      post.post_classifications.find_or_create_by!(channel: channel) do |pc|
        pc.confidence = 1.0
        pc.inherited = false
      end
      added << name
    end

    log_info "Added channel classifications: #{added.join(', ')}" if added.any?
  end
end
