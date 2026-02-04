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

    # Get revision instructions and associated bundles from post (for regeneration)
    user_prompt = @post&.user_prompt.presence
    associated_bundles = @post&.associated_bundles.to_a || []

    if user_prompt.present?
      log_info "Found revision instructions (#{user_prompt.length} chars)"
    end
    if associated_bundles.any?
      log_info "Found #{associated_bundles.length} associated bundles"
    end

    # ─────────────────────────────────────────────────────────────
    # PHASE 1: RESEARCH + PLANNING (Agentic, includes optional outline)
    # ─────────────────────────────────────────────────────────────
    log_info "Phase 1: Research + Planning for bundle #{bundle_id}" + (post_id ? " (post #{post_id})" : "")
    @post&.update_column(:generation_status, "phase_1_research") # Don't trigger callbacks
    @processing_run&.start_phase_1!

    research_service = PostResearchService.new(
      @bundle,
      llm: @llm,
      post: @post,
      processing_run: @processing_run,
      associated_bundles: associated_bundles
    )
    research = research_service.research!

    # Log research results
    prior_takes_count = research[:prior_takes]&.length || 0
    context_count = research[:related_context]&.length || 0
    facts_count = research[:key_facts]&.length || 0
    tool_calls = research[:tool_log]&.length || 0
    log_info "Research complete: #{prior_takes_count} prior takes, #{context_count} context items, #{facts_count} key facts (#{tool_calls} tool calls)"

    # Complete Phase 1 with telemetry
    @processing_run&.complete_phase_1!(
      research_prompt: research[:research_prompt],
      research_response: research[:research_response]
    )

    # Outline comes from research phase (REQUIRED - all posts need planning)
    outline = research[:outline]
    # Ensure outline has symbol keys (may have string keys if from JSON parsing)
    outline = outline.deep_symbolize_keys if outline.is_a?(Hash)
    if outline
      sections = outline[:sections]&.map { |s| s.is_a?(Hash) ? (s[:header] || s["header"]) : nil }&.compact&.join(", ") || "none"
      featured = outline[:featured_media_id] ? "media ID #{outline[:featured_media_id]}" : "none"
      tweet_embeds = outline[:tweet_embeds]&.length || 0
      log_info "Outline: #{outline[:sections]&.length || 0} sections (#{sections}), featured: #{featured}, #{tweet_embeds} tweet embeds planned"
    else
      log_warn "No outline returned from research phase - this should not happen"
    end

    # ─────────────────────────────────────────────────────────────
    # PHASE 2: WRITE (Single call with structured tool)
    # ─────────────────────────────────────────────────────────────
    log_info "Phase 2: Write for bundle #{bundle_id}"
    @post&.update_column(:generation_status, "phase_2_write") # Don't trigger callbacks
    @processing_run&.start_phase_2!

    generation_prompt = PostPromptBuilder.new(
      @bundle,
      research: research,
      outline: outline,
      user_prompt: user_prompt,
      associated_bundles: associated_bundles,
      processing_run: @processing_run
    ).build
    log_info "Prompt built (#{generation_prompt.length} chars)"

    structured, raw_response = generate_with_tool_use(generation_prompt)

    # Complete Phase 2 with telemetry
    @processing_run&.complete_phase_2!(
      generation_prompt: generation_prompt,
      generation_response: raw_response
    )

    # Post-process: apply tweet embed modes from outline
    if outline&.dig(:tweet_embeds).present? && structured[:body].present?
      structured[:body] = apply_tweet_embed_modes(structured[:body], outline[:tweet_embeds])
    end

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
      "featured_media_rationale" => outline[:featured_media_rationale],
      "featured_media_caption" => outline[:featured_media_caption],
      "tweet_embeds" => outline[:tweet_embeds],
      "sections" => outline[:sections],
      "closing" => outline[:closing],
      "cta_recommendation" => outline[:cta_recommendation],
      "notable_figures" => outline[:notable_figures],
      "experimental_ideas" => outline[:experimental_ideas],
      "sounds_like_garry" => outline[:sounds_like_garry]
    }
  end

  # Build the structured_content hash for storage
  # Note: featured_media_id is now in the outline (Phase 1 decision), not Phase 2 output
  def build_structured_content(structured, outline: nil)
    content = {
      "tldr" => structured[:tldr],
      "body" => structured[:body],
      "call_to_action" => structured[:call_to_action],
      "related_links" => structured[:related_links],
      "channels" => structured[:channels],
      "read_time_minutes" => structured[:read_time_minutes],
      "meta" => structured[:meta]
    }
    # Include outline's featured_media_id for backward compatibility
    content["featured_media_id"] = outline[:featured_media_id] if outline&.dig(:featured_media_id)
    content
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
          body: { type: "string", description: "Full markdown body with inline links, tweet embeds ({{tweet:URL}} or {{tweet:URL|compact}}), inline media embeds ({{media:ID}}), and formatting. NEVER embed the featured_media_id from the outline in the body - it already appears as the hero image. Use the tweet_embeds plan from the outline for embed modes." },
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
          read_time_minutes: {
            type: "integer",
            description: "Estimated reading time in minutes. Calculate based on ~200 words per minute. Round up to nearest minute. Minimum 1 minute."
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

  # Apply tweet embed modes from outline to the body
  # Converts {{tweet:URL}} to {{tweet:URL|compact}} based on outline's tweet_embeds plan
  def apply_tweet_embed_modes(body, tweet_embeds)
    return body if tweet_embeds.blank?

    # Build a map of tweet URL to mode
    # Normalize URLs (x.com vs twitter.com)
    mode_map = {}
    tweet_embeds.each do |embed|
      url = embed[:tweet_url] || embed["tweet_url"]
      mode = embed[:mode] || embed["mode"]
      next unless url && mode

      # Normalize both x.com and twitter.com versions
      normalized = url.gsub("twitter.com", "x.com")
      mode_map[normalized] = mode
      mode_map[url] = mode
    end

    # Find all tweet embeds in the body and apply modes
    # Match {{tweet:URL}} or {{tweet:URL|mode}} - we'll override existing modes if needed
    processed = body.gsub(/\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+)(?:\|(\w+))?\}\}/) do |match|
      url = $1
      existing_mode = $2

      # Normalize URL for lookup
      normalized_url = url.gsub("twitter.com", "x.com")

      # Check if we have a planned mode for this tweet
      planned_mode = mode_map[url] || mode_map[normalized_url]

      if planned_mode == "compact"
        "{{tweet:#{url}|compact}}"
      else
        # Keep expanded (no suffix) - this is the default
        "{{tweet:#{url}}}"
      end
    end

    if processed != body
      compact_count = processed.scan(/\|compact\}\}/).length
      log_info "Applied tweet embed modes: #{compact_count} compact embeds"
    end

    processed
  end

  def attach_featured_image(post, media_id)
    return unless media_id.present? && media_id.is_a?(Integer)

    # Look up ContentMedia by ID
    source_media = ContentMedia.find_by(id: media_id)

    unless source_media
      log_warn "Featured media ID #{media_id} not found"
      return
    end

    # Set the FK directly (new system)
    post.featured_content_media_id = source_media.id
    log_info "Set featured_content_media_id to #{media_id}"

    # For videos, use thumbnail if available for the featured_image attachment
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
      image_data = source_image.file.download
      content_type = ImageFormatDetector.detect(image_data) || source_image.file.content_type
      post.featured_image.attach(
        io: StringIO.new(image_data),
        filename: source_image.file.filename.to_s,
        content_type: content_type
      )
      log_info "Attached featured image from S3: #{source_image.file.filename} (media ID #{media_id})"
    elsif source_image.original_url.present?
      require "open-uri"
      image_data = URI.open(source_image.original_url).read
      filename = File.basename(URI.parse(source_image.original_url).path)
      content_type = ImageFormatDetector.detect(image_data) || "image/jpeg"
      post.featured_image.attach(
        io: StringIO.new(image_data),
        filename: filename,
        content_type: content_type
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
