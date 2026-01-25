class PostPromptBuilder
  TWEET_TRUNCATION_THRESHOLD = 280 # Twitter embeds truncate around this length

  def initialize(bundle)
    @bundle = bundle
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
        if img.file&.attached? && img.file.analyzed?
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
end
