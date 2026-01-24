class FeedGeneratorAgent
  HAIKU_MODEL = "claude-3-5-haiku-20241022"
  MAX_ITERATIONS = 5
  MIN_FEED_ITEMS = 10

  TOOLS = [
    FeedTools::GetGarryTweetsTool,
    FeedTools::SearchRecentContentTool,
    FeedTools::GetUserProfileTool,
    FeedTools::GetRecentBlogPostsTool
  ].freeze

  def initialize(user = nil)
    @user = user
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.dig(:anthropic, :api_key))
  end

  def generate
    messages = [{ role: "user", content: generation_prompt }]
    iterations = 0

    loop do
      iterations += 1
      break if iterations > MAX_ITERATIONS

      response = @client.messages.create(
        model: HAIKU_MODEL,
        max_tokens: 4096,
        system: system_prompt,
        messages: messages,
        tools: TOOLS.map(&:to_tool_definition)
      )

      # Handle tool calls
      if response.stop_reason == :tool_use
        tool_uses = response.content.select { |b| b.type == :tool_use }

        # Build assistant message - convert content blocks to hashes
        assistant_content = response.content.map { |block| block.to_h }
        messages << { role: "assistant", content: assistant_content }

        # Execute tools and add results
        tool_results = tool_uses.map do |tool_use|
          tool_class = TOOLS.find { |t| t.name == tool_use.name }
          result = tool_class.new(user: @user).call(tool_use.input)
          # Ensure content is never empty (API requires non-empty content)
          content = result.nil? ? '{"result": null}' : result.to_json
          content = '{"result": []}' if content == "[]"
          { type: "tool_result", tool_use_id: tool_use.id, content: content }
        end

        messages << { role: "user", content: tool_results }
        next
      end

      # Extract final JSON response
      text = response.content.find { |b| b.type == :text }&.text
      result = parse_feed_response(text)

      # Ensure we have at least MIN_FEED_ITEMS
      result = ensure_minimum_items(result)
      return result
    end

    { feed_items: [], error: "max_iterations_exceeded" }
  rescue StandardError => e
    Rails.logger.error("[FeedGeneratorAgent] Error: #{e.message}")
    { feed_items: [], error: e.message }
  end

  private

  def system_prompt
    @user ? personalized_system_prompt : default_system_prompt
  end

  def generation_prompt
    @user ? "Generate my personalized feed for today." : "Generate the default feed for anonymous visitors."
  end

  def personalized_system_prompt
    <<~PROMPT
      You are generating a personalized feed for a Garry's List member.

      ## CRITICAL: MINIMUM #{MIN_FEED_ITEMS} ITEMS REQUIRED
      - You MUST generate AT LEAST #{MIN_FEED_ITEMS} feed items. This is non-negotiable.
      - Target 10-15 items total.
      - ALWAYS include at least 1 @garrytan political tweet in the top 5 positions
      - If you don't have enough content from tweets, FILL IN with blog posts until you reach #{MIN_FEED_ITEMS}

      ## Tools to Use
      1. FIRST: Call get_garry_tweets to find Garry's recent political content
      2. Call get_user_profile to understand the user's interests
      3. Call search_recent_content with topics that match their profile
      4. If needed: Call get_recent_blog_posts to fill gaps

      ## Explainer Guidelines
      Write 4-6 sentences that feel like a knowledgeable friend explaining why this matters TO THEM SPECIFICALLY.

      CRITICAL: You MUST reference their actual memories and issue positions from get_user_profile:
      - If they're anti-CEO tax, say "You've been vocal about opposing the CEO tax - here's the latest on that fight"
      - If they care about public safety, connect it: "Given your concerns about police staffing..."
      - If they live in a specific neighborhood, mention it: "This affects the Mission directly"

      Structure each explainer:
      1. Hook that connects to THEIR specific interest or memory
      2. What's actually happening (the news/update)
      3. Why it matters / what's at stake
      4. What happens next or what to watch for

      Good examples:
      - "You mentioned being upset about the CEO tax - well, the Prop M compromise is unraveling. Labor unions and small businesses are now preparing dueling ballot measures. This could mean another expensive fight at the ballot box, and businesses like yours may face uncertainty about tax rates for years."
      - "Remember your frustration with downtown's decline? There's actually good news: an architect says SF has become one of the easiest places in California to get housing permits. Mayor Lurie's office is credited with streamlining the process. This is exactly the kind of pro-building shift you've been hoping for."

      Bad examples (too generic):
      - "Great news for your interest in downtown SF's vitality"
      - "This is relevant to housing policy"
      - "Based on your stated interest in..."

      ## Call to Action Detection
      Watch for CTAs: "Email your supervisor", "Show up Tuesday", "Sign before Friday"
      Extract with deadline when present. Use commanding but friendly language.

      ## Tweet Embed Format
      For tweets, include the tweet_embed object with:
      - author_username: The Twitter handle
      - author_name: Display name if available
      - text: The tweet text
      - url: Link to the tweet
      - created_at: ISO8601 timestamp
      - metrics: {} (optional engagement data)

      ## Output Format
      Return valid JSON only:
      ```json
      {
        "feed_items": [
          {
            "type": "explainer",
            "bundle_id": 123,
            "headline": "Short punchy headline",
            "explainer_markdown": "Personalized explainer text...",
            "tweet_embed": { "author_username": "garrytan", "author_name": "Garry Tan", "text": "...", "url": "...", "created_at": "..." },
            "call_to_action": { "type": "email", "action": "...", "url": "...", "deadline": "..." },
            "relevance_tags": ["housing", "sf"]
          },
          {
            "type": "blog_post",
            "post_id": 456,
            "headline": "Post title",
            "excerpt": "First paragraph..."
          }
        ]
      }
      ```

      call_to_action can be null if no action is detected.
      CTA types: email, attend, sign, call, share
    PROMPT
  end

  def default_system_prompt
    <<~PROMPT
      You are generating the default feed for Garry's List visitors.

      ## CRITICAL: MINIMUM #{MIN_FEED_ITEMS} ITEMS REQUIRED
      - You MUST generate AT LEAST #{MIN_FEED_ITEMS} feed items. This is non-negotiable.
      - Target 10-15 items total.
      - ALWAYS include at least 1 @garrytan political tweet in the top 5 positions
      - Focus on content from the last 24-48 hours
      - If you don't have enough content from tweets, FILL IN with blog posts until you reach #{MIN_FEED_ITEMS}
      - Do NOT call get_user_profile (no user is logged in)

      ## Tools to Use
      1. FIRST: Call get_garry_tweets to find Garry's recent political content
      2. Call search_recent_content for other relevant CA/SF political content
      3. If needed: Call get_recent_blog_posts to fill gaps

      ## Explainer Guidelines
      Write 4-6 sentences that explain why this matters to Bay Area residents and Californians.

      Structure each explainer:
      1. What's happening (the news/development)
      2. Context - why this is significant
      3. Who it affects and how
      4. What to watch for next

      Example:
      "San Francisco's Prop M tax compromise is falling apart. Labor unions and small businesses are preparing dueling ballot measures that could rewrite last year's deal. This matters because it affects every business in the city and could trigger another expensive political fight. If you run a business or work for one, keep an eye on these competing measures heading into the next election."

      Be substantive and informative, not generic. Avoid vague phrases like "this is important" - explain WHY it's important.

      ## Call to Action Detection
      Watch for CTAs in tweets: "Email your supervisor", "Show up Tuesday", "Sign before Friday"
      Extract with deadline when present.

      ## Tweet Embed Format
      For tweets, include the tweet_embed object with:
      - author_username: The Twitter handle
      - author_name: Display name if available
      - text: The tweet text
      - url: Link to the tweet
      - created_at: ISO8601 timestamp

      ## Output Format
      Return valid JSON only:
      ```json
      {
        "feed_items": [
          {
            "type": "explainer",
            "bundle_id": 123,
            "headline": "Short punchy headline",
            "explainer_markdown": "Explainer text for general audience...",
            "tweet_embed": { "author_username": "garrytan", "author_name": "Garry Tan", "text": "...", "url": "...", "created_at": "..." },
            "call_to_action": { "type": "email", "action": "...", "url": "...", "deadline": "..." },
            "relevance_tags": ["housing", "sf"]
          },
          {
            "type": "blog_post",
            "post_id": 456,
            "headline": "Post title",
            "excerpt": "First paragraph..."
          }
        ]
      }
      ```

      call_to_action can be null if no action is detected.
      CTA types: email, attend, sign, call, share
    PROMPT
  end

  def parse_feed_response(text)
    return { feed_items: [], error: "no_text_response" } if text.blank?

    # Extract JSON from response - handle markdown code blocks
    json_text = text.gsub(/```json\s*/, "").gsub(/```\s*/, "")

    # Find the JSON object
    json_match = json_text.match(/\{[\s\S]*"feed_items"[\s\S]*\}/)
    return { feed_items: [], error: "no_json_found" } unless json_match

    JSON.parse(json_match[0], symbolize_names: true)
  rescue JSON::ParserError => e
    Rails.logger.error("[FeedGeneratorAgent] JSON parse error: #{e.message}")
    { feed_items: [], error: "json_parse_error: #{e.message}" }
  end

  def ensure_minimum_items(result)
    items = result[:feed_items] || []

    # Only pad with blog posts - don't add generic tweet filler
    # Better to have fewer good items than more crappy ones
    existing_post_ids = items.select { |i| i[:type] == "blog_post" }.map { |i| i[:post_id] }.compact

    blog_posts = Post.published.public_posts.by_published_at
                     .where.not(id: existing_post_ids)
                     .limit(5)

    added_items = blog_posts.map do |post|
      {
        type: "blog_post",
        post_id: post.id,
        headline: post.title,
        excerpt: post.content.to_plain_text.truncate(200)
      }
    end

    if added_items.any?
      Rails.logger.info("[FeedGeneratorAgent] Added #{added_items.length} blog posts to feed (had #{items.length} items)")
      result[:feed_items] = items + added_items
    end

    result
  end
end
