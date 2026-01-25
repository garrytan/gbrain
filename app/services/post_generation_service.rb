class PostGenerationService
  OPUS_MODEL = "claude-opus-4-5-20251101"

  def initialize(content_bundle)
    @bundle = content_bundle
  end

  def generate!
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
      structured = generate_with_tool_use

      post.update!(
        title: structured[:title],
        subtitle: structured[:subtitle],
        slug: unique_slug(structured[:title]),
        structured_content: {
          "tldr" => structured[:tldr],
          "body" => structured[:body],
          "call_to_action" => structured[:call_to_action],
          "related_links" => structured[:related_links]
        },
        generation_status: :generated,
        generated_at: Time.current
      )

      # Attach featured image if selected
      attach_featured_image(post, structured[:featured_image_index])

      # Inherit channel classifications from bundle
      inherit_classifications(post)

    rescue => e
      post.update!(generation_status: :failed)
      Rails.logger.error("[PostGeneration] Failed for bundle #{@bundle.id}: #{e.message}")
      raise
    end

    post
  end

  private

  def generate_with_tool_use
    client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
    response = client.messages.create(
      model: OPUS_MODEL,
      max_tokens: 16384,
      tools: [generation_tool],
      tool_choice: { type: "tool", name: "create_post" },
      messages: [{ role: "user", content: prompt }]
    )

    tool_use = response.content.find { |c| c.type.to_s == "tool_use" }
    # Input may be a hash or have an accessor
    input = tool_use.input.is_a?(Hash) ? tool_use.input : tool_use.input.to_h
    input.deep_symbolize_keys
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
                enum: ["apply", "sign", "attend", "email", "call", "share"],
                description: "apply=applications/programs/fellowships, sign=petitions/change.org/signature gathering, attend=events/meetings, email=contact officials, call=phone campaigns, share=spread the word"
              },
              text: { type: "string", description: "Action in imperative form (e.g., 'Apply to the Leadership Program', 'Sign the recall petition')" },
              url: { type: "string", description: "Link if available" },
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
          }
        },
        required: ["title", "subtitle", "tldr", "body"]
      }
    }
  end

  def prompt
    <<~PROMPT
      Generate a blog post from this political content for Garry's List, a civic engagement platform for the Bay Area.

      ## Source Content

      #{@bundle.formatted_context_for_ai}

      ## Linked Article Content

      #{format_linked_articles}

      ## Available Tweets to Embed

      #{format_available_tweets}

      ## Available Images

      #{format_available_images}

      ## Instructions

      Create a PUNCHY, INCENDIARY post. This is activism, not journalism. We're trying to get people fired up and taking action.

      **IMPORTANT: The body MUST be valid Markdown.**

      ### Title & Subtitle

      1. **Title**: Provocative, attention-grabbing. 5-10 words max. Think tabloid energy but smart.
         - BAD: "SF Supervisors Consider New Tax Policy"
         - GOOD: "Backstabbing Supes Break Promise to SF Businesses"

      2. **Subtitle**: A provocative hook, 100-150 characters. Add urgency.
         - BAD: "New taxes being considered by city officials"
         - GOOD: "They promised relief. Now they're breaking the deal while downtown dies."

      3. **TLDR**: 1-2 sentences. Direct, specific, punchy.

      ### Body Content (CRITICAL)

      Write 3-6 paragraphs that tell the story. **Use the linked article content to add depth and context.**

      **TWEET EMBEDS - READ CAREFULLY:**
      - Use `{{tweet:URL}}` to embed tweets
      - For SHORT tweets (<280 chars): The embed shows full text, so don't repeat it
      - For LONG tweets (marked ⚠️ in Available Tweets): The embed shows only ~200 chars with "Show more" link
      - **DO NOT repeat the tweet's text** in the surrounding paragraphs
      - Provide CONTEXT, ANALYSIS, or REACTION around the embed

      **HANDLING LONG TWEETS (CRITICAL):**
      When embedding a tweet marked as "LONG TWEET", readers only see ~200 chars before "Show more".
      IMMEDIATELY after the embed, naturally continue the argument with the key points from the rest of the tweet.
      Do NOT mention "Show more" or that the tweet is truncated - just seamlessly continue the thought.

      **Example for LONG tweet:**
      ```
      Here's the math that should terrify every founder:

      {{tweet:https://x.com/garrytan/status/123}}

      Because their shares have 10x voting power, selling half wouldn't just cost them money—it would strip them of control over the company they built. That's the real threat of the wealth tax.
      ```

      **Example for SHORT tweet (normal handling):**
      ```
      The hard left is at it again.

      {{tweet:https://x.com/garrytan/status/456}}

      What they don't tell you is that this "CEO tax" isn't about CEOs at all.
      ```

      **WHICH TWEETS TO EMBED:**
      - NEVER embed the same tweet URL twice - each tweet should appear at most once
      - If this is a QUOTE TWEET: Embed the QUOTED tweet (the one being commented on), not the parent
      - If this is a THREAD: Embed the most important 1-2 tweets, not all of them
      - Embed tweets from OTHER people if they add value (e.g., the person being quote-tweeted)
      - Always include at least ONE @garrytan tweet embed if one is available

      **USING LINKED ARTICLES (CRITICAL):**
      - Extract specific facts, quotes, and numbers from the "Linked Article Content" section
      - EVERY fact from an article MUST have an inline link citation
      - Add context and depth that wasn't in the original tweets

      **INLINE LINKS & ATTRIBUTION (MANDATORY):**
      - ALWAYS cite sources with inline markdown links when using their facts
      - Format: `[Source Name](url)` - e.g., `[GrowSF reports](https://growsf.org/...)` or `[according to the SF Treasurer](https://sftreasurer.org/...)`
      - You MUST include at least 2 inline citations to the linked articles if article content was provided
      - NEVER say "according to the Chronicle" or cite any source whose content is NOT in "Linked Article Content"
      - If you want to reference something not in the provided content, say "as reported in local media" WITHOUT a link

      **EXAMPLES:**
      - GOOD: `[GrowSF reports](https://growsf.org/news/...) that the tax would raise rates by 800%`
      - GOOD: `According to [SF Treasurer data](https://sftreasurer.org/...), Prop M raised the exemption to $5 million`
      - BAD: `The Chronicle reports...` (Chronicle content not provided)
      - BAD: `GrowSF says the tax is bad` (no inline link)

      **STRUCTURE:**
      - Open with the hook - the most outrageous part
      - Add context and depth from articles
      - Name names - call out specific politicians, orgs
      - Explain why this matters to regular Bay Area residents
      - End with: "Follow [@garrytan](https://x.com/garrytan) for more."

      ### Featured Image (REQUIRED if images available)

      If images are listed in "Available Images" above, you MUST set `featured_image_index` to select one.
      - Look at the OCR text to understand what each image shows
      - Pick the most compelling/relevant image for the post
      - Use index 0 if there's only one image

      ### Voice

      You're Garry Tan - tech founder, investor, and SF political activist. You're frustrated with how the city is run and you're not afraid to say it. No corporate speak. No hedging. Call bullshit when you see it.

      Use the create_post tool to return your post.
    PROMPT
  end

  # Get linked articles from all tweets in the bundle
  def format_linked_articles
    articles = []

    @bundle.content_sources.each do |source|
      source.linked_articles.each do |article|
        next if article.raw_content.blank?
        next if articles.any? { |a| a[:url] == article.source_url }

        articles << {
          url: article.source_url,
          title: article.title,
          content: article.raw_content.truncate(4000)
        }
      end
    end

    return "No linked articles found." if articles.empty?

    articles.map do |article|
      parts = ["### #{article[:title] || 'Article'}"]
      parts << "URL: #{article[:url]}"
      parts << ""
      parts << article[:content]
      parts.join("\n")
    end.join("\n\n---\n\n")
  end

  TWEET_TRUNCATION_THRESHOLD = 280 # Twitter embeds truncate around this length

  def format_available_tweets
    tweets = @bundle.content_sources.select { |s| s.source_type == "tweet" }
    return "No tweets available" if tweets.empty?

    # Filter out pure retweets (start with "RT @") - they add no original commentary
    # Quote tweets where Garry adds commentary are kept (they don't start with "RT @")
    tweets = tweets.reject { |t| t.raw_content.to_s.start_with?("RT @") }
    return "No tweets available" if tweets.empty?

    tweets.map do |tweet|
      username = tweet.metadata&.dig("author_username") || "unknown"
      url = tweet.source_url
      full_text = tweet.raw_content.to_s
      char_count = full_text.length
      is_long = char_count > TWEET_TRUNCATION_THRESHOLD
      is_quote = tweet.metadata&.dig("referenced_tweets")&.any? { |rt| rt["type"] == "quoted" }
      is_reply = tweet.parent_content_source_id.present?

      parts = ["- @#{username}: #{url}"]
      parts << "  Type: Quote Tweet" if is_quote
      parts << "  Type: Reply" if is_reply && !is_quote
      parts << "  ⚠️ LONG TWEET (#{char_count} chars) - embed will show \"Show more\" link" if is_long
      parts << "  Full text: \"#{full_text}\""
      parts.join("\n")
    end.join("\n\n")
  end

  def format_available_links
    # Get linked articles from the bundle
    linked_items = @bundle.content_bundle_items.where(role: :linked_article)
    links = []

    linked_items.each do |item|
      source = item.content_source
      host = begin
        URI.parse(source.source_url).host
      rescue
        "external"
      end
      links << {
        title: source.title || "Article",
        url: source.source_url,
        source: host
      }
    end

    # Also get any tweet_links
    @bundle.content_sources.each do |source|
      source.tweet_links.includes(:linked_content).each do |tl|
        linked = tl.linked_content
        host = begin
          URI.parse(linked.source_url).host
        rescue
          "external"
        end
        links << {
          title: linked.title || "Link",
          url: linked.source_url,
          source: host
        }
      end
    end

    return "No external links available" if links.empty?

    links.uniq { |l| l[:url] }.map do |link|
      "- [#{link[:title]}](#{link[:url]}) (#{link[:source]})"
    end.join("\n")
  end

  def format_available_images
    formatter = ContentBundleFormatter.new(@bundle)
    images = formatter.all_bundle_images

    return "No images available" if images.empty?

    images.map.with_index do |img, idx|
      parts = ["[#{idx}]"]

      # Source type (tweet attachment vs article og:image)
      source_type = img.content_source.source_type
      if source_type == "tweet"
        parts << "(tweet attachment)"
      else
        parts << "(article og:image)"
      end

      # Dimensions (safely check file)
      begin
        if img.file.attached? && img.file.analyzed?
          w = img.file.metadata[:width]
          h = img.file.metadata[:height]
          if w && h
            size_label = if w >= 1200 || h >= 800
              "LARGE"
            elsif w >= 600 || h >= 400
              "medium"
            else
              "small"
            end
            parts << "#{w}x#{h} (#{size_label})"
          end
        end
      rescue => e
        # S3 not configured
      end

      # Visual description (most important for selection)
      if img.visual_description.present?
        parts << "\n    Visual: #{img.visual_description.truncate(300)}"
      end

      # OCR text (secondary)
      if img.extracted_text.present?
        parts << "\n    Text in image: \"#{img.extracted_text.truncate(200)}\""
      end

      parts.join(" ")
    end.join("\n\n")
  end

  def inherit_classifications(post)
    @bundle.content_classifications.find_each do |cc|
      post.post_classifications.find_or_create_by!(channel: cc.channel) do |pc|
        pc.confidence = cc.confidence
        pc.inherited = true
      end
    end
  end

  def unique_slug(title, force_unique: false)
    base_slug = title.parameterize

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
