# Composes a single tweet promoting a Post on X/Twitter.
#
# Uses Sonnet to evaluate the post's title, TLDR, and subtitle,
# then picks the best approach (TLDR alone, title combo, or custom mashup)
# that fits within X's 280-char limit (255 chars for text + 25 for URL + newlines).
#
# ─── Flow ─────────────────────────────────────────────────────
#
#   Post (title, tldr, subtitle)
#       │
#       ▼
#   Build prompt with voice rules + char budget
#       │
#       ▼
#   Sonnet LLM call (~1-2s sync)
#       │
#       ▼
#   Parse JSON → validate char count → return tweet text
#
class XTweetComposerService
  include GarryVoiceConcern
  include VoicePromptConcern

  MAX_TEXT_CHARS = 255 # 280 total - 23 URL (t.co) - 2 newlines before URL

  def initialize(post, max_text_chars: nil, account_handle: nil, writing_voice_id: nil)
    @post = post
    @max_text_chars = max_text_chars || MAX_TEXT_CHARS
    @account_handle = account_handle
    @voice_override_id = writing_voice_id
    @llm = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
  end

  # Returns the tweet text (without the article URL — caller appends that).
  # Raises on unrecoverable LLM errors.
  def compose!
    response = @llm.chat(
      system: system_prompt,
      messages: [{ role: "user", content: user_prompt }],
      max_tokens: 1024
    )

    parse_response(response[:content])
  end

  private

  def system_prompt
    voice_section = if voice_source
      parts = [resolved_voice_dna]
      x_voice = resolved_x_thread_voice
      parts << "\n## X/Twitter Voice\n#{x_voice}" if x_voice.present?
      parts.join("\n")
    else
      XThread::VOICE_RULES
    end

    context = resolved_context_instructions(article_type: "x_thread", vars: context_vars)

    <<~PROMPT
      You write single tweets promoting articles on X.

      #{voice_section}

      #{context}

      ## Your Task
      Given a post's title, subtitle, and TLDR, compose ONE tweet that drives clicks to the article.
      The article URL will be appended automatically — do NOT include any URL in your tweet text.

      ## Character Budget
      - Your tweet text must be ≤ #{@max_text_chars} characters (the URL is added separately and counts as 23 chars)
      - URLs in your text count as 23 chars each (t.co wrapping) — but you should NOT include URLs
      - Emojis count as 2 chars each
      - Shorter is punchier. Aim for 80-180 chars when possible.

      ## Strategy
      Pick the best approach:
      - **tldr**: Use the TLDR directly if it's punchy and fits
      - **title**: Rework the title + subtitle into a tweet
      - **custom**: Write something original that captures the article's hook

      ## Output Format
      Respond with ONLY a JSON object, no other text:
      {"tweet_text": "your tweet here", "strategy": "tldr|title|custom"}
    PROMPT
  end

  def resolve_post
    @post
  end

  def resolve_author
    @post&.author || User.find_by(email_address: User::GARRY_TAN_EMAIL)
  end

  def default_context_instructions
    <<~FALLBACK
      ## Identity

      You are posting on X/Twitter.

      ## X/Twitter Platform Conventions

      - NO hashtags. Ever.
      - Okay to use emoji sparingly
      - Sound like a founder who's seen things, not a content marketer
      - First-person is fine. "I" is fine. Opinions are mandatory.
    FALLBACK
  end

  def context_vars
    author = resolve_author
    voice = voice_source
    {
      author_name: voice&.voice_dna&.dig("author_name") || author&.first_name || "the author",
      account_handle: @account_handle || author_x_handle || "@garrytan"
    }
  end

  def author_x_handle
    author = resolve_author
    return nil unless author
    conn = author.social_connections.active.x.personal.first
    return nil unless conn
    name = conn.raw_data&.dig("user_info", "username") || conn.raw_data&.dig("username")
    name.present? ? "@#{name}" : nil
  end

  def user_prompt
    parts = []
    parts << "Title: #{@post.title}" if @post.title.present?
    parts << "Subtitle: #{@post.subtitle}" if @post.subtitle.present?
    parts << "TLDR: #{@post.tldr}" if @post.tldr.present?
    parts.join("\n")
  end

  def parse_response(content)
    # Extract JSON from response (may have markdown code fences)
    json_str = content.strip
    json_str = json_str.gsub(/\A```(?:json)?\s*/, "").gsub(/\s*```\z/, "")

    parsed = JSON.parse(json_str)
    tweet_text = parsed["tweet_text"].to_s.strip

    raise "Empty tweet text from LLM" if tweet_text.blank?

    # Validate and truncate if needed
    if XThread.weighted_char_count(tweet_text) > @max_text_chars
      Rails.logger.warn "[XTweetComposerService] LLM returned #{XThread.weighted_char_count(tweet_text)} chars, truncating to #{@max_text_chars}"
      tweet_text = truncate_to_limit(tweet_text)
    end

    tweet_text
  rescue JSON::ParserError => e
    Rails.logger.error "[XTweetComposerService] Failed to parse LLM response: #{e.message}\nRaw: #{content}"
    raise "Could not parse tweet from LLM response"
  end

  def truncate_to_limit(text)
    result = ""
    text.each_char do |c|
      char_weight = c.match?(/\p{Emoji_Presentation}|\p{Emoji}\uFE0F/) ? 2 : 1
      break if XThread.weighted_char_count(result + c) > @max_text_chars
      result += c
    end
    result.rstrip
  end
end
