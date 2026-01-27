class PostPromptBuilder
  TWEET_TRUNCATION_THRESHOLD = 280 # Twitter embeds truncate around this length

  def initialize(bundle, research: nil, outline: nil)
    @bundle = bundle
    @research = research || {}
    @outline = outline
  end

  def build
    <<~PROMPT
      Generate a blog post from this political content for Garry's List, a civic engagement platform for the Bay Area.

      ## Source Content

      #{@bundle.formatted_context_for_ai}

      ## Linked Article Content

      #{format_linked_articles}

      ## Available Tweets to Embed

      #{format_available_tweets}

      ## Available Images (JSON)

      ```json
      #{format_available_images_json}
      ```

      #{format_research_context}

      #{format_outline}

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

      ### Body Content (CRITICAL - READ THIS CAREFULLY)

      **MANDATORY: USE THE LINKED ARTICLE CONTENT**
      The "Linked Article Content" section above contains the FULL TEXT of news articles linked in the tweets.
      You MUST extract and use specific details from these articles:
      - Names of people, organizations, amounts, dates
      - Direct quotes from officials or candidates
      - Specific policy proposals or positions
      - Background context that adds depth

      DO NOT just summarize the tweets. The articles contain crucial details the tweets don't have.

      **LONG-FORM ARTICLES REQUIRE HEADERS AND DEPTH**
      When you have a substantial article (1000+ words) in the Linked Article Content:
      1. USE MARKDOWN HEADERS (## Header Name) to break the post into 2-3 themed sections
      2. Each section should explore a DIFFERENT theme, story, or angle from the article
      3. The post should be LONGER (300-500 words) to do justice to the source material
      4. Extract SPECIFIC facts, statistics, and quotes for each section

      **Example structure for article-based posts:**
      ```
      Opening hook paragraph

      ## The Exodus Begins
      Specific facts about the main theme...

      ## Why Founders Are Scared
      Analysis of a second angle with quotes...

      ## Political Fallout
      Third theme with more article details...

      Closing with CTA
      ```

      For shorter content (just tweets, no substantial article), keep it tight at 3-6 paragraphs without headers.

      **TWEET EMBEDS:**
      - Use `{{tweet:URL}}` to embed tweets
      - For SHORT tweets (<280 chars): The embed shows full text, so don't repeat it
      - For LONG tweets (marked as LONG in Available Tweets): The embed shows only ~200 chars
      - **DO NOT repeat the tweet's text** in the surrounding paragraphs
      - Provide CONTEXT, ANALYSIS, or REACTION around the embed

      **HANDLING LONG TWEETS:**
      When embedding a LONG tweet, readers only see ~200 chars before "Show more".
      IMMEDIATELY after the embed, naturally continue with the key points from the rest.
      Don't mention truncation - just seamlessly continue the thought.

      **WHICH TWEETS TO EMBED:**
      - NEVER embed the same tweet URL twice
      - If this is a QUOTE TWEET: Embed the QUOTED tweet (the one being commented on)
      - If this is a THREAD: Embed the most important 1-2 tweets
      - Always include at least ONE @garrytan tweet embed if available

      **INLINE CITATIONS (MANDATORY):**
      When you use facts from the linked articles, you MUST cite with inline links:
      - Format: `[Source Name](url)` or `According to [the Chronicle](url), ...`
      - You MUST include at least 2 inline citations if article content was provided
      - NEVER cite sources whose content is NOT in "Linked Article Content"

      **EXAMPLES OF GOOD CITATIONS:**
      - `[The Chronicle reports](https://sfchronicle.com/...) that Kim launched her campaign with Bernie Sanders' endorsement`
      - `According to [the article](https://...), her three policy proposals include a state insurance option`
      - `She's the California director for [the Working Families Party](https://...)`

      **STRUCTURE:**
      - Open with the hook - the most outrageous part
      - **For article-based posts: USE 2-3 HEADERS (## Header) to organize by theme**
      - Add context and depth FROM THE ARTICLES (with citations)
      - Name names - call out specific politicians, orgs
      - Explain why this matters to regular Bay Area residents
      - End with: "Follow [@garrytan](https://x.com/garrytan) for more."

      ### Featured Image (REQUIRED)

      Look at the "Available Images" JSON above. You MUST set `featured_image_index` to select the best image.

      **Selection criteria (in order of importance):**
      1. AVOID images with text overlays, titles, logos, or promotional graphics - these look bad as featured images
      2. PREFER clean editorial photographs without any text burned into the image
      3. PREFER larger images (check dimensions - LARGE > medium > small)
      4. PREFER cinematic/editorial photos over screenshots, graphics, or social cards
      5. Check "text_in_image" field - if it has significant text, that's usually a screenshot or promotional graphic to AVOID
      6. If only one image is available, select index 0

      **Bad choices:** Screenshots of text, images with "READ NOW" buttons, social cards with article titles
      **Good choices:** High-resolution photographs, editorial images, movie stills, event photos

      ### Call to Action (IMPORTANT)

      Choose the most appropriate CTA type:

      - **read**: Use when there's a prominent source article (Pirate Wires, Chronicle, investigative piece, etc.)
        - ALWAYS include the article URL
        - Text like "Read the full investigation" or "Read the complete story"
        - This is the PREFERRED CTA when the post is based on a substantial article

      - **sign**: Petitions, recall campaigns, ballot initiatives
      - **attend**: Events, meetings, hearings
      - **apply**: Programs, fellowships, applications
      - **email/call**: Contact campaigns to officials
      - **share**: Only if nothing else fits

      **When to use "read":**
      If "Linked Article Content" above contains a substantial article (500+ words) from a publication,
      the CTA should be type="read" with url pointing to that article. Don't just say "share" when
      readers should go read the full source.

      ### Voice

      You're Garry Tan - tech founder, investor, and SF political activist. You're frustrated with how the city is run and you're not afraid to say it. No corporate speak. No hedging. Call bullshit when you see it.

      ### Channels (REQUIRED)

      Classify this post into 1-3 channels. Use the exact channel names from this list:

      #{format_channels}

      **Selection rules:**
      - Choose 1-3 most relevant channels (prefer fewer, more specific)
      - Only use "uncategorized" as a last resort
      - If a specific proposition/election channel applies, use it instead of the general category

      ### Meta Feedback (Optional)

      If you have feedback about the generation process, use the `meta` field:
      - **confusion**: What was unclear about the source material?
      - **missing_info**: What context would have helped? (e.g., "Garry's prior takes on this person", "background on this policy")
      - **prompt_suggestions**: How could these instructions be better?
      - **confidence**: How good is this post? Be honest - "low" is fine if the source material was weak.
      - **confidence_reason**: Brief explanation of your confidence rating.

      Use the create_post tool to return your post.
    PROMPT
  end

  def format_channels
    Channel.active.order(:name).map do |ch|
      "- `#{ch.name}`: #{ch.description || ch.display_name}"
    end.join("\n")
  end

  # Get linked articles from all tweets in the bundle
  def format_linked_articles
    articles = []

    @bundle.content_sources.each do |source|
      source.linked_articles.each do |article|
        # Prefer clean_content (LLM-extracted), fall back to cleaned raw_content
        content = article.clean_content.presence || clean_article_content(article.raw_content)
        next if content.blank?
        next if articles.any? { |a| a[:url] == article.source_url }

        articles << {
          url: article.source_url,
          title: article.title,
          content: content
        }
      end
    end

    return "No linked articles found." if articles.empty?

    articles.map do |article|
      parts = ["### #{article[:title] || 'Article'}"]
      parts << "URL: #{article[:url]}"
      parts << ""
      # Include more content - up to 8000 chars for better article usage
      parts << article[:content].to_s.truncate(8000)
      parts.join("\n")
    end.join("\n\n---\n\n")
  end

  # Clean article content by removing common junk patterns
  # Used as fallback when clean_content is not available
  def clean_article_content(content)
    return "" if content.blank?

    cleaned = content.dup

    # Remove URL-encoded sharing links and surrounding brackets
    cleaned.gsub!(/\[Share[^\]]*\]\([^)]+\)/i, '')

    # Remove raw URL-encoded junk (e.g., %26utm_source%3D...)
    cleaned.gsub!(/%[0-9A-Fa-f]{2}[^)\s]{50,}/, '')

    # Remove orphaned closing parens and brackets from removed sharing links
    cleaned.gsub!(/^[)\]]+$/, '')

    # Remove logo/header text patterns
    cleaned.gsub!(/^.*Logo.*Newspapers Logo\n?/i, '')
    cleaned.gsub!(/San Francisco Chronicle Logo.*?Logo\n?/i, '')

    # Remove "Advertisement" and "Article continues below" patterns
    cleaned.gsub!(/Advertisement\n?/i, '')
    cleaned.gsub!(/Article continues below this ad\n?/i, '')

    # Remove Google Preferred Source prompts
    cleaned.gsub!(/### See more.*?Preferred Source\]\([^)]+\)/m, '')

    # Remove "Most Popular" and "Top of the News" sections
    cleaned.gsub!(/Most Popular\n[\s\S]*?(?=\n##|\n---|\z)/m, '')
    cleaned.gsub!(/Top of the News\n[\s\S]*?(?=\n##|\n---|\z)/m, '')
    cleaned.gsub!(/Your Daily Puzzles[\s\S]*$/m, '')
    cleaned.gsub!(/Let's Play[\s\S]*$/m, '')

    # Remove reporter bio sections
    cleaned.gsub!(/Reporter\n\n[\s\S]*?(?=\n##|\n---|\z)/m, '')

    # Remove lines that are just URLs or URL-encoded text
    cleaned = cleaned.lines.reject { |line|
      line.strip.start_with?('http') ||
      line.strip.start_with?('%') ||
      line.strip.match?(/^[&=\w%]{100,}$/) ||
      line.strip.match?(/^find .* on (facebook|twitter|email)$/i)
    }.join

    # Remove excessive whitespace
    cleaned.gsub!(/\n{3,}/, "\n\n")
    cleaned.strip!

    cleaned
  end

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
      parts << "  LONG (#{char_count} chars) - embed will truncate" if is_long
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

  # Format images as structured JSON for reliable parsing
  def format_available_images_json
    formatter = ContentBundleFormatter.new(@bundle)
    images = formatter.all_bundle_images

    return "[]" if images.empty?

    images_data = images.map.with_index do |img, idx|
      data = {
        index: idx,
        source_type: img.content_source.source_type == "tweet" ? "tweet_attachment" : "article_og_image"
      }

      # Get dimensions from metadata or file
      width = img.metadata&.dig("width")
      height = img.metadata&.dig("height")

      begin
        if img.file&.attached? && img.file.analyzed?
          width ||= img.file.metadata[:width]
          height ||= img.file.metadata[:height]
        end
      rescue => e
        # S3 not configured, continue without
      end

      if width && height
        size_label = if width >= 1200 || height >= 800
          "LARGE"
        elsif width >= 600 || height >= 400
          "medium"
        else
          "small"
        end
        data[:dimensions] = "#{width}x#{height}"
        data[:size] = size_label
      end

      # Visual description is most important
      data[:visual_description] = img.visual_description.truncate(300) if img.visual_description.present?

      # OCR text if any
      data[:text_in_image] = img.extracted_text.truncate(200) if img.extracted_text.present?

      data
    end

    JSON.pretty_generate(images_data)
  end

  # Legacy method for backwards compatibility
  def format_available_images
    format_available_images_json
  end

  # Format research context from PostResearchService
  def format_research_context
    return "" if @research.blank? || (@research[:prior_takes].blank? && @research[:related_context].blank? && @research[:key_facts].blank?)

    parts = ["## Research Context (from Phase 1)", ""]

    if @research[:prior_takes].present?
      parts << "### Garry's Prior Takes on Related Topics"
      @research[:prior_takes].each do |take|
        parts << "- **#{take[:topic]}**: #{take[:position]}"
        parts << "  - Quote: \"#{take[:quote]}\"" if take[:quote].present?
        parts << "  - Source: #{take[:source]}" if take[:source].present?
      end
      parts << ""
    end

    if @research[:related_context].present?
      parts << "### Related Context"
      @research[:related_context].each do |ctx|
        parts << "- **#{ctx[:topic]}**: #{ctx[:summary]}"
        parts << "  - Source: #{ctx[:source]}" if ctx[:source].present?
      end
      parts << ""
    end

    if @research[:key_facts].present?
      parts << "### Key Facts to Consider"
      @research[:key_facts].each { |fact| parts << "- #{fact}" }
      parts << ""
    end

    parts << "**Use these prior takes and context to inform your post. Reference Garry's prior positions naturally where relevant.**"
    parts << ""

    parts.join("\n")
  end

  # Format outline from PostResearchService (Phase 1)
  def format_outline
    return "" if @outline.blank?

    parts = ["## Outline to Follow (from Research Phase)", ""]
    parts << "**IMPORTANT: You MUST follow this outline structure. Use the exact headers. Do not add or remove sections.**"
    parts << ""

    parts << "### Hook"
    parts << @outline[:hook]
    parts << ""

    @outline[:sections]&.each_with_index do |section, idx|
      parts << "### Section #{idx + 1}: #{section[:header]}"
      parts << "**Theme:** #{section[:theme]}"
      parts << "**Key points to expand (100-150 words per section):**"
      section[:key_points]&.each { |point| parts << "- #{point}" }
      if section[:sources].present?
        parts << "**Sources to cite:** #{section[:sources].join(', ')}"
      end
      parts << ""
    end

    parts << "### Closing"
    parts << @outline[:closing]
    parts << ""

    parts << "### Recommended CTA"
    parts << "Type: #{@outline[:cta_recommendation]}"
    parts << ""

    parts << "**Follow this outline exactly. Expand each section's key points into flowing prose. Keep the headers.**"
    parts << ""

    parts.join("\n")
  end
end
