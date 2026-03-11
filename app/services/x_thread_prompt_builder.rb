# Packages Post data into a prompt for the X Thread Designer LLM.
#
# ┌──────────────────────────────────────────────────────────────┐
# │  Voice + Context Resolution                                   │
# │                                                               │
# │  VOICE (how you sound):                                       │
# │    WritingVoice.primary_for(author)                           │
# │    ├── found → voice_dna + channel_voices["x_thread"]        │
# │    └── nil   → XThread::VOICE_RULES (hardcoded Garry)        │
# │                                                               │
# │  CONTEXT (platform rules, structure):                         │
# │    WritingContext slug "x_thread"                              │
# │    ├── user-scoped → use it (with {{var}} interpolation)      │
# │    ├── global      → use it                                   │
# │    └── none        → hardcoded fallback                       │
# ├──────────────────────────────────────────────────────────────┤
# │  STRUCTURAL (universal, unchanged):                           │
# │    thread_design_rules — opener archetypes, structure, chars  │
# └──────────────────────────────────────────────────────────────┘
#
# Public methods used by both design (build_user_prompt) and assembly
# (XThreadDesignerService#build_assemble_prompt) flows:
#   - article_context_sections — Phase 1 outline + research context
#   - thread_design_rules — opener archetypes, structure, char counting
#   - voice_rules — voice + context (from WritingVoice/WritingContext or Garry fallback)
#
class XThreadPromptBuilder
  include GarryVoiceConcern
  include VoicePromptConcern

  def initialize(post, direction: nil, posting_mode: "auto", max_tweet_chars: nil, target_tweet_count: nil, account_handle: nil, writing_voice_id: nil)
    @post = post
    @direction = direction
    @posting_mode = posting_mode
    @max_tweet_chars = max_tweet_chars || 280
    @target_tweet_count = target_tweet_count  # nil = 3-8 range
    @bundle = post.content_bundle
    @account_handle = account_handle
    @voice_override_id = writing_voice_id
  end

  def build_system_prompt
    tweet_count_str = @target_tweet_count ? "exactly #{@target_tweet_count}" : "3-8"

    if @posting_mode == "manual"
      <<~PROMPT
        You are a thread designer on X/Twitter. Your job is to create
        a thread of #{tweet_count_str} tweets that promotes an article and drives engagement.

        You have tools available to research the topic before designing the thread.
        Use them to find supporting evidence, quote-tweet targets, and prior takes.

        CRITICAL: You MUST call the create_thread tool to submit your final thread design.
        Do NOT end your turn without calling create_thread. Never respond with a thread
        in plain text — always use the tool.

        #{thread_design_rules}

        #{voice_rules}
      PROMPT
    else
      <<~PROMPT
        You are a thread designer on X/Twitter. Your job is to create
        a thread of #{tweet_count_str} tweets that promotes an article and drives engagement.

        You have tools available to research the topic before designing the thread.
        Use them to find supporting evidence and prior takes.

        IMPORTANT: This thread will be posted via the X API, which blocks quote tweets
        and @mentions for automated accounts. Do NOT use quote_tweet_url. Do NOT use
        @mentions — refer to people by name instead.

        CRITICAL: You MUST call the create_thread tool to submit your final thread design.
        Do NOT end your turn without calling create_thread. Never respond with a thread
        in plain text — always use the tool.

        #{thread_design_rules}

        #{voice_rules}
      PROMPT
    end
  end

  def build_user_prompt
    sections = []

    sections << "## Article to Promote\n"
    sections << "Title: #{@post.title}"
    sections << "Subtitle: #{@post.subtitle}" if @post.subtitle.present?
    sections << "URL: #{@post.article_url}"
    sections << ""

    if @post.tldr.present?
      sections << "## TLDR\n#{@post.tldr}\n"
    end

    # Phase 1 context (shared with assembly prompt)
    sections += article_context_sections

    # Available media
    if @bundle.present?
      media = collect_available_media
      if media.any?
        sections << "## Available Media (can attach to tweets via media_content_media_ids)"
        sections << "Pick the most impactful images to attach. Match media to tweets where the image reinforces the point."
        sections << ""
        media.each do |m|
          sections << "### Media ID #{m[:id]} (#{m[:type]})"
          sections << "  #{m[:description]}"
          sections << ""
        end
      end

      # Available tweets for quoting — manual mode only (auto mode can't use quote tweets)
      if @posting_mode == "manual"
        quotable_tweets = collect_quotable_tweets
        if quotable_tweets.any?
          sections << "## Available Tweets to Quote"
          sections << "Pick tweets that directly support your argument. Do NOT quote tweets that are off-topic."
          sections << ""
          quotable_tweets.each do |t|
            sections << "- @#{t[:author]}: #{t[:text]}"
            sections << "  #{t[:url]}"
            sections << ""
          end
        end
      end
    end

    # User direction (if provided)
    if @direction.present?
      sections << "## Direction from Editor\n#{@direction}\n"
    end

    sections << "## Your Task"
    sections << "1. Call get_thread_examples first for voice reference"
    if @posting_mode == "manual"
      sections << "2. Use 1-3 more research tools for supporting evidence and quote targets."
      sections << "   grok_x_search finds tweets; exa_web_search finds articles and data."
    else
      sections << "2. Use 1-3 more research tools for supporting evidence."
      sections << "   exa_web_search finds articles and data; grok_x_search finds tweets for context."
    end
    sections << "3. Call create_thread with your final design — this is MANDATORY"
    sections << "\nIMPORTANT: You have a limited number of turns. Do NOT spend more than 4 turns"
    sections << "on research. You MUST call create_thread before your turns run out."
    sections << "\nThe last tweet MUST include the article URL: #{@post.article_url}"

    sections.join("\n")
  end

  # Shared Phase 1 context sections used by both design and assembly prompts.
  # Returns an array of prompt section strings covering:
  #   - Article Body (truncated 3000 chars)
  #   - Article Hook
  #   - Article Structure (sections with key_points)
  #   - Screenshottable Lines
  #   - Article Closing / Crescendo
  #   - Sounds-Like-Garry Elements
  #   - Article Type
  #   - Garry's Prior Takes
  #   - Key Facts
  #
  # Phase 1 data schema: post_research_service.rb complete_research tool (lines 1082-1310).
  def article_context_sections
    sections = []

    if @post.body.present?
      sections << "## Article Body\n#{@post.body.truncate(6000)}\n"
    end

    if @post.outline.present?
      outline = @post.outline
      if outline["hook"].present?
        sections << "## Article Hook\n#{outline["hook"]}\n"
      end
      if outline["sections"].present?
        sections << "## Article Structure"
        outline["sections"].each do |s|
          sections << "### #{s["header"]}"
          (s["key_points"] || []).each { |p| sections << "- #{p}" }
        end
        sections << ""
      end
      if outline["screenshottable_lines"].present?
        sections << "## Screenshottable Lines (high-impact quotes from the article)"
        outline["screenshottable_lines"].each { |l| sections << "- \"#{l}\"" }
        sections << ""
      end
      if outline["closing"].present?
        sections << "## Article Closing / Crescendo\n#{outline["closing"]}\n"
      end
      if outline["sounds_like_garry"].present?
        sections << "## Sounds-Like-Garry Elements"
        outline["sounds_like_garry"].each { |s| sections << "- #{s}" }
        sections << ""
      end
      if outline["article_type"].present?
        sections << "Article type: #{outline["article_type"]}\n"
      end
    end

    if @post.research_context.present?
      rc = @post.research_context
      if rc["prior_takes"].present?
        sections << "## Garry's Prior Takes on This Topic"
        rc["prior_takes"].each { |t| sections << "- #{t}" }
        sections << ""
      end
      if rc["key_facts"].present?
        sections << "## Key Facts"
        rc["key_facts"].each { |f| sections << "- #{f}" }
        sections << ""
      end
    end

    sections
  end

  def thread_design_rules
    quote_tweet_option = if @posting_mode == "manual"
      "* Quote tweet as evidence"
    else
      "* Reference another person's take by name (no quote tweets in auto mode)"
    end

    mentions_rule = if @posting_mode == "manual"
      <<~MENTIONS
        MENTIONS:
        - You CAN use @mentions where relevant (e.g. @garrytan, @elonmusk).
          Use them when quoting or referencing someone directly.
      MENTIONS
    else
      <<~MENTIONS
        MENTIONS:
        - NEVER use @mentions (e.g. @username) in tweet text. The X API rejects posts
          with @mentions on most access tiers. Refer to people by name instead.
      MENTIONS
    end

    <<~RULES
      ## Thread Design Rules

      OPENER ARCHETYPES (pick ONE, adapt to article):
      1. GUT PUNCH + MEDIA: Ultra-short (< 10 words), blunt moral claim. Image does the talking.
      2. MYSTERY BOX: Withhold the answer. Make them click for the reveal.
      3. BOLD CLAIM + SHOCKING MATH: Specific numbers that make you stop scrolling.
      4. CONTRARIAN PROVOCATION: Statement so bold people have to engage.
      5. INSIDER ACCESS: You were there, you saw it, authority from experience.
      6. PHILOSOPHICAL FOUNDER TAKE: Big-picture truth that resonates with builders.

      THREAD STRUCTURE:
      - #{@target_tweet_count ? "exactly #{@target_tweet_count}" : "3-8"} tweets, each max #{@max_tweet_chars} weighted chars
      - Tweet 1: BANGER opener. Attach compelling image if available. End with 🧵 if mystery-box style.
      - Tweet 2: Develop the argument. NOT a reply — a continuation. Must stand alone and be quotable.
      - Tweets 3-N-1: Each adds ONE new dimension. Options:
        #{quote_tweet_option}
        * Image/chart with data
        * Name a specific villain or ally
        * Specific numbers ("$60B tax bill", "2-4 per year at YC")
        * Personal stakes
      - Tweet N (last): CTA with link to the article. Keep it punchy: "Full story:" or "Read the breakdown:" + URL

      CHARACTER COUNTING:
      - URLs count as 23 characters (t.co wrapping), regardless of actual length
      - Emojis count as 2 characters each
      - CJK characters count as 2 each
      - Attached media (images/video) count as 0 characters
      - Stay under #{@max_tweet_chars} weighted characters per tweet

      #{mentions_rule}
    RULES
  end

  def voice_rules
    parts = []

    # Voice — from WritingVoice or hardcoded Garry fallback
    if voice_source
      parts << resolved_voice_dna
      x_voice = resolved_x_thread_voice
      parts << "\n## X/Twitter Voice\n#{x_voice}" if x_voice.present?
      banned = resolved_banned_phrases
      parts << "\n## Banned Phrases\n#{banned.map { |p| "- #{p}" }.join("\n")}" if banned.any?
      vocab = resolved_banned_vocabulary
      parts << "\n## Banned Vocabulary\n#{vocab.map { |v| "- #{v}" }.join("\n")}" if vocab.any?
    else
      parts << "## Voice Rules\n\n#{XThread::VOICE_RULES}"
    end

    # Context — from WritingContext "x_thread" (user-scoped → global → fallback)
    context = resolved_context_instructions(article_type: "x_thread", vars: context_vars)
    parts << "\n## X Thread Context\n#{context}"

    parts.join("\n")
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
      - Quote tweets are evidence, not decoration
      - Mix short punchy tweets with longer argument tweets
      - Engagement comes from CONTROVERSY + SPECIFICITY, not from length
      - Sound like a founder who's seen things, not a content marketer
      - First-person is fine. "I" is fine. Opinions are mandatory.
    FALLBACK
  end

  private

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

  def collect_available_media
    return [] unless @bundle

    media = []
    @bundle.content_sources.includes(:content_media).each do |source|
      source.content_media.each do |cm|
        next if cm.deleted_at.present?
        next unless cm.photo? || cm.video?

        desc = cm.visual_description.presence || cm.media_metadata["alt_text"].presence || cm.media_type

        # Build rich context: full description + source info + OCR text
        context_parts = [desc.to_s]
        context_parts << "From: #{source.author}" if source.respond_to?(:author) && source.author.present?
        context_parts << "Source article: #{source.title}" if source.respond_to?(:title) && source.title.present? && source.title != desc.to_s.truncate(50)
        context_parts << "Text in image: #{cm.extracted_text.truncate(300)}" if cm.extracted_text.present?

        media << {
          id: cm.id,
          type: cm.media_type,
          description: context_parts.join("\n  ")
        }
      end
    end
    media.first(20) # Cap at 20 media items
  end

  def collect_quotable_tweets
    return [] unless @bundle

    tweets = []
    seen_urls = Set.new

    @bundle.content_sources.where(source_type: "tweet").each do |source|
      # Skip pure retweets — resolve to the original tweet instead
      # (RTs add no commentary; quoting "RT @user: ..." looks bad)
      if source.raw_content.to_s.start_with?("RT @") && source.parent_content_source.present?
        source = source.parent_content_source
      end

      tweet_id = source.metadata&.dig("tweet_id")
      author = source.metadata&.dig("author_username") || source.metadata&.dig("author")
      next unless tweet_id && author

      url = "https://x.com/#{author}/status/#{tweet_id}"
      next if seen_urls.include?(url) # Deduplicate after RT resolution

      seen_urls << url

      # Include tweet text so LLM can judge relevance (not just a bare URL)
      text = source.raw_content.to_s.truncate(300)
      text = source.title.to_s.truncate(300) if text.blank?

      tweets << { url: url, author: author, text: text.presence || "(text unavailable)" }
    end
    tweets.first(10)
  end
end
