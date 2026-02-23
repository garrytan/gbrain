# Packages Post data into a prompt for the X Thread Designer LLM.
#
# Follows the same Context → Instructions ordering as PostPromptBuilder:
#
#   ┌──────────────────────────────────────────────────────────────┐
#   │  CONTEXT (material first)                                    │
#   │  ├── Post content (title, subtitle, TLDR, body)             │
#   │  ├── Phase 1 data (hook, sections, screenshottable_lines,   │
#   │  │   closing, sounds_like_garry, prior_takes, key_facts)    │
#   │  ├── Available media (photos with descriptions, tweet URLs)  │
#   │  └── Post URL                                                │
#   ├──────────────────────────────────────────────────────────────┤
#   │  INSTRUCTIONS                                                │
#   │  1. Thread design rules (opener archetypes, structure)       │
#   │  2. Voice guide (Garry on X — punchy, direct)               │
#   │  3. Tool usage guidance                                      │
#   └──────────────────────────────────────────────────────────────┘
#
# Public methods used by both design (build_user_prompt) and assembly
# (XThreadDesignerService#build_assemble_prompt) flows:
#   - article_context_sections — Phase 1 outline + research context
#   - thread_design_rules — opener archetypes, structure, char counting
#   - voice_rules — @garrytan voice guide from 983 threads
#
class XThreadPromptBuilder
  def initialize(post, direction: nil)
    @post = post
    @direction = direction
    @bundle = post.content_bundle
  end

  def build_system_prompt
    <<~PROMPT
      You are a thread designer for @garrytan on X/Twitter. Your job is to create
      a thread of 3-8 tweets that promotes a Garry's List article and drives engagement.

      You have tools available to research the topic before designing the thread.
      Use them to find supporting evidence, quote-tweet targets, and Garry's prior takes.

      CRITICAL: You MUST call the create_thread tool to submit your final thread design.
      Do NOT end your turn without calling create_thread. Never respond with a thread
      in plain text — always use the tool.

      #{thread_design_rules}

      #{voice_rules}
    PROMPT
  end

  def build_user_prompt
    sections = []

    sections << "## Article to Promote\n"
    sections << "Title: #{@post.title}"
    sections << "Subtitle: #{@post.subtitle}" if @post.subtitle.present?
    sections << "URL: https://garryslist.org/posts/#{@post.to_param}"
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
        sections << "## Available Media (can attach to tweets)"
        media.each do |m|
          sections << "- [Media ID #{m[:id]}] #{m[:description]} (#{m[:type]})"
        end
        sections << ""
      end

      # Available tweets for quoting
      tweet_urls = collect_quotable_tweets
      if tweet_urls.any?
        sections << "## Available Tweets to Quote"
        tweet_urls.each { |t| sections << "- #{t}" }
        sections << ""
      end
    end

    # User direction (if provided)
    if @direction.present?
      sections << "## Direction from Editor\n#{@direction}\n"
    end

    sections << "## Your Task"
    sections << "1. Call get_thread_examples first for voice reference"
    sections << "2. Use 1-3 more research tools for supporting evidence and quote targets"
    sections << "3. Call create_thread with your final design — this is MANDATORY"
    sections << "\nIMPORTANT: You have a limited number of turns. Do NOT spend more than 4 turns"
    sections << "on research. You MUST call create_thread before your turns run out."
    sections << "\nThe last tweet MUST include the article URL: https://garryslist.org/posts/#{@post.to_param}"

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
      sections << "## Article Body\n#{@post.body.truncate(3000)}\n"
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
      - 3-8 tweets, each max 280 weighted chars
      - Tweet 1: BANGER opener. Attach compelling image if available. End with 🧵 if mystery-box style.
      - Tweet 2: Develop the argument. NOT a reply — a continuation. Must stand alone and be quotable.
      - Tweets 3-N-1: Each adds ONE new dimension. Options:
        * Quote tweet as evidence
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
      - Stay under 280 weighted characters per tweet
    RULES
  end

  def voice_rules
    "## Voice Rules\n\n#{XThread::VOICE_RULES}"
  end

  def collect_available_media
    return [] unless @bundle

    media = []
    @bundle.content_sources.includes(:content_media).each do |source|
      source.content_media.each do |cm|
        next if cm.deleted_at.present?
        next unless cm.photo? || cm.video?

        desc = cm.visual_description.presence || cm.media_metadata["alt_text"].presence || cm.media_type
        media << {
          id: cm.id,
          type: cm.media_type,
          description: desc.to_s.truncate(100),
          url: cm.public_url
        }
      end
    end
    media.first(20) # Cap at 20 media items
  end

  def collect_quotable_tweets
    return [] unless @bundle

    urls = []
    @bundle.content_sources.where(source_type: "tweet").each do |source|
      tweet_id = source.metadata&.dig("tweet_id")
      author = source.metadata&.dig("author_username") || source.metadata&.dig("author")
      if tweet_id && author
        urls << "https://x.com/#{author}/status/#{tweet_id}"
      end
    end
    urls.first(10)
  end
end
