# Single-tweet operations for the X Thread Designer.
#
# All methods save to DB before returning the full updated thread,
# preventing auto-save race conditions (server-save pattern).
#
# ─── Actions ────────────────────────────────────────────────────
#
#   Action          │ Model   │ What it does
#   ────────────────┼─────────┼──────────────────────────────────
#   rewrite_to_fit  │ Sonnet  │ Compress tweet to ≤280 chars
#   split           │ Sonnet  │ Split into 2-3 tweets, renumber
#   regenerate      │ Opus    │ Creative regen with thread context
#
# ─── Voice resolution ──────────────────────────────────────────
#
#   @x_thread.writing_voice_id  → @voice_override_id (priority 0)
#   ├── found + active → voice_rules_for_editing uses WritingVoice
#   └── nil/archived   → falls back to XThread::VOICE_RULES
#
class XThreadEditService
  include VerboseLogging
  include GarryVoiceConcern
  include VoicePromptConcern

  def initialize(x_thread)
    @x_thread = x_thread
    @voice_override_id = x_thread.writing_voice_id
  end

  # Rewrite a tweet to fit within 280 weighted characters.
  # Uses Sonnet for fast, constrained rewriting.
  def rewrite_to_fit!(position:)
    tweet = find_tweet!(position)
    raise_if_posted!(tweet)

    log "[XThreadEditService:#{@x_thread.id}].rewrite_to_fit! - position=#{position}"

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      messages: [{
        role: "user",
        content: <<~PROMPT
          Rewrite this tweet to fit within 280 weighted characters. Preserve the meaning, voice, and URLs.
          Do NOT include @mentions — refer to people by name. Keep it punchy — compress, don't dilute.

          #{voice_rules_for_editing}

          Current tweet (position #{position + 1} of #{@x_thread.tweets.length} in thread):
          #{tweet["text"]}

          Thread context:
          #{thread_context_summary}

          Return ONLY the rewritten tweet text, nothing else.
        PROMPT
      }]
    )

    new_text = response[:content].to_s.strip.gsub(/\A["']|["']\z/, "")
    update_tweet_text!(position, new_text)
  end

  # Split a long tweet into 2-3 tweets.
  # Uses Sonnet for mechanical splitting.
  def split!(position:)
    tweet = find_tweet!(position)
    raise_if_posted!(tweet)

    log "[XThreadEditService:#{@x_thread.id}].split! - position=#{position}"

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      messages: [{
        role: "user",
        content: <<~PROMPT
          Split this tweet into 2-3 separate tweets, each ≤280 weighted characters.
          Maintain the flow and voice. Each tweet should be a complete thought.

          #{voice_rules_for_editing}

          Tweet to split (position #{position + 1} of #{@x_thread.tweets.length} in thread):
          #{tweet["text"]}

          Thread context:
          #{thread_context_summary}

          Return ONLY the split tweets, one per line, separated by ---
          Do not include numbering, labels, or explanations.
        PROMPT
      }]
    )

    new_tweets_text = response[:content].to_s.strip
      .split(/\n---\n|\n-{3,}\n/)
      .map(&:strip)
      .reject(&:blank?)

    if new_tweets_text.length < 2
      # Fallback: try splitting on double newlines
      new_tweets_text = response[:content].to_s.strip
        .split(/\n\n+/)
        .map(&:strip)
        .reject(&:blank?)
    end

    replace_tweet_with_multiple!(position, new_tweets_text)
  end

  # Regenerate a single tweet with full thread context.
  # Uses Opus for creative work.
  def regenerate!(position:)
    tweet = find_tweet!(position)
    raise_if_posted!(tweet)

    log "[XThreadEditService:#{@x_thread.id}].regenerate! - position=#{position}"

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS)
    response = adapter.chat(
      messages: [{
        role: "user",
        content: <<~PROMPT
          Regenerate tweet #{position + 1} of this thread. Write a completely new version
          that serves the same purpose in the thread but with fresh phrasing and approach.
          Must be ≤280 weighted characters. Do NOT include @mentions — refer to people by name.

          #{voice_rules_for_editing}

          Full thread:
          #{thread_context_summary}

          The tweet to regenerate is position #{position + 1}:
          #{tweet["text"]}

          Article being promoted: #{@x_thread.post.title}
          Article URL: #{@x_thread.post.article_url}

          Return ONLY the new tweet text, nothing else.
        PROMPT
      }]
    )

    new_text = response[:content].to_s.strip.gsub(/\A["']|["']\z/, "")
    update_tweet_text!(position, new_text)
  end

  # Voice rules for editing operations. Uses WritingVoice when selected,
  # falls back to hardcoded XThread::VOICE_RULES.
  def voice_rules_for_editing
    if voice_source
      parts = [resolved_voice_dna]
      x_voice = resolved_x_thread_voice
      parts << "\n## X/Twitter Voice\n#{x_voice}" if x_voice.present?
      parts.join("\n")
    else
      XThread::VOICE_RULES
    end
  end

  def resolve_author
    @x_thread.post&.author
  end

  def resolve_post
    @x_thread.post
  end

  def default_context_instructions
    <<~FALLBACK
      ## X/Twitter Platform Conventions

      - NO hashtags. Ever.
      - Okay to use emoji sparingly
      - Quote tweets are evidence, not decoration
      - Mix short punchy tweets with longer argument tweets
      - Engagement comes from CONTROVERSY + SPECIFICITY, not from length
    FALLBACK
  end

  private

  def find_tweet!(position)
    tweet = @x_thread.tweets.find { |t| t["position"] == position }
    raise ActiveRecord::RecordNotFound, "Tweet at position #{position} not found" unless tweet
    tweet
  end

  def raise_if_posted!(tweet)
    if tweet["x_tweet_id"].present?
      raise "Cannot edit tweet at position #{tweet["position"]} — already posted to X (#{tweet["x_tweet_id"]})"
    end
  end

  def thread_context_summary
    @x_thread.tweets.map do |t|
      posted = t["x_tweet_id"].present? ? " [POSTED]" : ""
      "#{t["position"] + 1}. #{t["text"]}#{posted}"
    end.join("\n")
  end

  def update_tweet_text!(position, new_text)
    tweets = @x_thread.tweets.deep_dup
    tweet = tweets.find { |t| t["position"] == position }
    tweet["text"] = new_text

    @x_thread.update!(tweets: tweets)
    @x_thread
  end

  def replace_tweet_with_multiple!(position, new_texts)
    tweets = @x_thread.tweets.deep_dup
    index = tweets.index { |t| t["position"] == position }

    # Build new tweet entries
    new_entries = new_texts.map do |text|
      {
        "position" => 0, # will be renumbered
        "text" => text,
        "media_content_media_ids" => [],
        "quote_tweet_url" => nil,
        "card_url" => nil,
        "x_tweet_id" => nil,
        "posted_at" => nil
      }
    end

    # Replace the tweet at index with the new entries
    tweets = tweets[0...index] + new_entries + tweets[(index + 1)..]

    # Renumber all positions
    tweets.each_with_index { |t, i| t["position"] = i }

    @x_thread.update!(tweets: tweets)
    @x_thread
  end
end
