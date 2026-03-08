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
  MAX_TEXT_CHARS = 255 # 280 total - 23 URL (t.co) - 2 newlines before URL

  def initialize(post, max_text_chars: nil)
    @post = post
    @max_text_chars = max_text_chars || MAX_TEXT_CHARS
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
    <<~PROMPT
      You write single tweets for @garrytan (800K followers, YC managing partner, angel investor, civic engagement advocate) promoting Garry's List articles on X.

      #{XThread::VOICE_RULES}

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
