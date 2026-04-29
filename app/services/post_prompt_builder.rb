class PostPromptBuilder
  include TokenBudgetEnforcement
  include AntiAiWritingConcern
  include GarryVoiceConcern
  include VoicePromptConcern
  include ArticleContentCleaner
  include ResearchBriefingConcern

  TWEET_TRUNCATION_THRESHOLD = 280 # Twitter embeds truncate around this length
  ARTICLE_ROLES = %w[linked_article rag_discovered].freeze

  attr_reader :source_index

  def initialize(bundle, research: nil, outline: nil, user_prompt: nil, associated_bundles: [], processing_run: nil, fact_check_corrections: nil, research_briefing: nil, revise_context: nil, newsroom: nil)
    @bundle = bundle
    @research = research || {}
    @outline = outline
    @user_prompt = user_prompt
    @associated_bundles = associated_bundles || []
    @processing_run = processing_run
    @fact_check_corrections = fact_check_corrections
    @research_briefing = research_briefing
    @revise_context = revise_context  # Prior draft context for revise tier
    # bundle.newsroom is NOT NULL post-Schema C — drop the legacy
    # Newsroom.default fallback that would silently misroute prompts.
    @newsroom = newsroom || bundle.newsroom
    @source_stats = nil
    @excluded_raw_content_ids = Set.new  # Sources whose raw_content was removed for budget
    @source_index = []  # Populated by format_linked_articles_json as side effect
    @source_index_urls = Set.new  # Dedup by normalized URL across all source types
    @normalized_url_to_id = {}  # Built by format_linked_articles_json for O(1) source_id_for_url lookups
  end

  # Editorial guidance, parameterized by newsroom. Pulled from
  # newsrooms.editorial_focus JSONB (Schema E) so the prompt reflects each
  # newsroom's audience + tone instead of GL-hardcoded copy.
  def editorial_focus
    @editorial_focus ||= (@newsroom.editorial_focus || {})
  end

  def outlet
    @outlet ||= @newsroom.outlet
  end

  # Get all bundles (primary + associated)
  # Eager loads content_sources and content_media to reduce N+1 queries
  def all_bundles
    return @all_bundles_cache if @all_bundles_cache

    bundle_ids = [@bundle, *@associated_bundles].compact.map(&:id)
    @all_bundles_cache = ContentBundle.where(id: bundle_ids)
                                      .includes(content_sources: [:content_media, :linked_articles])
                                      .to_a
  end

  def build
    prompt = build_full_prompt
    initial_tokens = TokenCounter.count(prompt)
    Rails.logger.info "[PostPromptBuilder] Initial prompt: #{initial_tokens} tokens (limit: #{TokenCounter.max_prompt_tokens})"

    # Log to ProcessingRun for visibility
    @processing_run&.update_step_detail(
      prompt_initial_tokens: initial_tokens,
      prompt_token_limit: TokenCounter.max_prompt_tokens
    )

    final_prompt = enforce_token_budget(prompt, rebuild_method: :build_full_prompt)
    final_tokens = TokenCounter.count(final_prompt)

    if final_tokens != initial_tokens
      Rails.logger.info "[PostPromptBuilder] After enforcement: #{final_tokens} tokens (#{@excluded_raw_content_ids.size} sources excluded)"
      @processing_run&.update_step_detail(
        prompt_final_tokens: final_tokens,
        sources_excluded: @excluded_raw_content_ids.to_a,
        token_budget_enforced: true
      )
    else
      @processing_run&.update_step_detail(
        prompt_final_tokens: final_tokens,
        token_budget_enforced: false
      )
    end

    final_prompt
  end

  # Build the full Phase 2 prompt.
  #
  # INTENTIONAL SECTION ORDERING (do not drift):
  #
  #   ┌─────────────────────────────────────────────────────────────┐
  #   │  CONTEXT (before Instructions — LLM needs material first)  │
  #   │  ├── Source Content (formatted bundle)                     │
  #   │  ├── Associated Bundles                                    │
  #   │  ├── Linked Article Content (JSON)                         │
  #   │  ├── Available Tweets (JSON)                               │
  #   │  ├── Available Media (JSON)                                │
  #   │  ├── Research Context (Phase 1)                            │
  #   │  └── Outline (Phase 1)                                    │
  #   ├─────────────────────────────────────────────────────────────┤
  #   │  INSTRUCTIONS (voice-first ordering)                       │
  #   │  1. PUNCHY, INCENDIARY (energy setter)                    │
  #   │  2. Voice mandate + type-specific voice (EARLY)           │
  #   │  3. Garry voice guide (moved from buried position)        │
  #   │  4. Title/subtitle/headline guidance                      │
  #   │  5. Body content rules (citations, media, structure)      │
  #   │  6. Featured image, CTA, channels, meta                  │
  #   │  7. Anti-AI guide (polish pass, not directive)            │
  #   │  8. SOUNDS_LIKE_GARRY elements (reference material)       │
  #   ├─────────────────────────────────────────────────────────────┤
  #   │  OVERRIDES (end of prompt — highest priority for LLM)      │
  #   │  9. Verified factual corrections (from prior fact-check)  │
  #   │  10. Revision instructions (admin user_prompt)             │
  #   └─────────────────────────────────────────────────────────────┘
  #
  # Token budget enforcement only trims linked article raw_content,
  # never the Instructions block. Reordering is safe.
  #
  # NOTE: Closing discipline is voice-configurable via resolved_closing_discipline().
  # Default lives in garry_closing_discipline() (GarryVoiceConcern). Per-voice overrides
  # stored in channel_voices["closing"] (WritingVoice JSONB). The wording threads
  # the needle between evidence-first (berkeley_reader) and optimistic energy (voice_traits)
  # by banning generic advocacy while allowing evidence-backed conviction.
  #
  def build_full_prompt
    <<~PROMPT
      Generate a blog post from this content for #{outlet.site_name}#{outlet_tagline_clause}.

      #{newsroom_audience_clause}

      ## Source Content

      #{@bundle.formatted_context_for_ai}

      #{format_associated_bundles_context}
      ## Linked Article Content (JSON)

      The following JSON contains the full text of linked articles. Each article has an `id` for reference.

      ```json
      #{format_linked_articles_json}
      ```

      ## Available Tweets to Embed (JSON)

      ```json
      #{format_available_tweets}
      ```

      ## Available Media (JSON)

      ```json
      #{format_available_media_table}
      ```

      #{format_research_context}

      #{format_outline}

      ## Instructions

      Create a COMPELLING, EVIDENCE-DRIVEN post that builds to a powerful conclusion.
      The reader should nod along through facts before arriving at your thesis.
      This is persuasion through proof — earn every strong opinion with undeniable evidence first.

      **IMPORTANT: The body MUST be valid Markdown. Do NOT use horizontal rules (---) in the body.**

      #{voice_mandate_section}
      #{resolved_context_instructions(article_type: @outline&.dig(:article_type))}

      #{voice_dna}

      ### Title & Subtitle

      1. **Title**: Provocative, attention-grabbing. 5-10 words ideal, 12 words HARD MAX. Think tabloid energy but smart.
         Headlines should contain a specific number or proper noun. Create conflict. Be clickable
         outside your audience (someone who doesn't follow #{audience_short_name} should still want to read it).
         - BAD: "SF Supervisors Consider New Tax Policy" (boring, no conflict)
         - GOOD: "Backstabbing Supes Break Promise to SF Businesses" (names the betrayal)
         - BAD: "Why Housing Matters" (generic, no specifics)
         - GOOD: "Kim Killed 495 Housing Units. Now She Wants to Run Insurance." (specific, conflictual)

      2. **Subtitle**: A provocative hook, 100-150 characters. Add urgency.
         - BAD: "New taxes being considered by city officials"
         - GOOD: "They promised relief. Now they're breaking the deal while downtown dies."

      3. **TLDR**: 1-2 sentences, max 280 characters (tweet-length). Direct, specific, punchy.
         - If longer than 20 words, use **bold** on the single most important phrase (5-10 words)
         - Example: "The UC Regents have finally admitted what parents knew all along: **the SAT ban was a mistake**."

      ### HEADLINE GENERATION (GENERATE 3, PICK 1)
      Before finalizing the title, mentally generate 3 headline candidates. For each, check:
      1. Can you say it in 3 seconds? (Under 10 words)
      2. Does it make you FEEL something, not just THINK? ("Drowning" > "Controls")
      3. Does it contain a specific number or proper noun?
      4. Would someone outside the existing audience click this?

      Pick the one that scores highest. If none pass all 4, try again.

      The SUBHEAD complements the headline emotionally — it does NOT summarize the article's thesis.
      If the subhead contains the article's core analytical framework, move that to the body.
      Subheads should use vivid imagery, metaphor, or contrast. 1-2 sentences max.

      ### Body Content (CRITICAL - READ THIS CAREFULLY)

      **MANDATORY: USE THE LINKED ARTICLE CONTENT**
      The "Linked Article Content" section above contains the FULL TEXT of news articles linked in the tweets.
      You MUST extract and use specific details from these articles:
      - Names of people, organizations, amounts, dates
      - Direct quotes from officials or candidates
      - Specific policy proposals or positions
      - Background context that adds depth

      DO NOT just summarize the tweets. The articles contain crucial details the tweets don't have.

      **SOURCE AFFINITY:** Each linked article includes an `affinity_score` (-100 to +100) and `affinity_label`.
      - **Positive (aligned/strongly aligned)**: Reliable for our perspective. Use freely.
      - **Zero (neutral)**: Evaluate on substance. Objective reporting.
      - **Negative (opposed/strongly opposed)**: Treat skeptically. When citing, note the source's perspective
        (e.g., "according to 48 Hills, a progressive outlet..."). Don't dismiss facts from opposed sources,
        but be skeptical of framing and editorial claims.

      **VERBATIM QUOTES (CRITICAL):**
      Some article content contains `{{verbatim: "..."}}` tags, optionally with `source:` field for people.

      **ATTRIBUTION HIERARCHY:**
      1. **Use the EXACT quote text word-for-word** - never paraphrase verbatim content
      2. **If `source:` field present** → attribute to that PERSON
      3. **If NO `source:` field** → attribute to the ContentSource (publication, byline, organization)

      **EXAMPLES:**

      Person quote (has source: field):
        Input: `{{verbatim: "I'd owe $47 million in taxes", source: "Tony Xu, CEO of DoorDash"}}`
        Output: DoorDash CEO Tony Xu warned: "I'd owe $47 million in taxes"

      Statistic (no source: field) - attribute to ContentSource:
        Input: `{{verbatim: "73% of millennials cannot afford a home"}}`
        (from ContentSource: UC Berkeley Terner Center report)
        Output: According to the Terner Center, "73% of millennials cannot afford a home"

      Article finding (no source: field) - use author/publication:
        Input: `{{verbatim: "The city permitted just 3,847 units"}}`
        (from ContentSource with author: "Heather Knight", author_expertise: "Chronicle columnist")
        Output: The Chronicle's Heather Knight reports: "The city permitted just 3,847 units"

      **BAD - Unattributed quote:**
        "I'd owe $47 million in taxes on stock I can't sell."

      **USING AUTHOR/PUBLICATION INFO:**
      The Linked Article Content JSON includes `author`, `author_expertise`, and `publication_type` fields.
      Use these to craft appropriate attribution for statistics and article findings without source: fields.

      Articles marked `is_summarized: true` have been summarized to preserve the BEST content. The verbatim
      quotes in these summaries have already been curated - use them.

      **PDF SOURCES:** When citing specific numbers, percentages, or findings from a PDF source,
      use `{{cite:N|the finding}}` with the PDF's source number. Stating "the report says X" without a
      citation is NOT sufficient — the reader needs to be able to click through to verify.

      #{format_length_guidance}

      **Example structure for article-based posts:**
      ```
      Opening hook paragraph

      ## The Exodus Begins
      Specific facts about the main theme...

      {{media:21}}

      ## Why Founders Are Scared
      Analysis of a second angle with quotes...

      ## Political Fallout
      Third theme with more article details...

      Closing with CTA
      ```

      For shorter content (just tweets, no substantial article), keep it tight at 3-6 paragraphs without headers.

      **TWEET EMBEDS:**
      - Use `{{tweet:URL}}` for expanded mode or `{{tweet:URL|compact}}` for compact mode
      - Use `{{blockquote:URL|relevant quote}}` to excerpt a specific segment of a very long tweet
      - **IF the outline has a Tweet Embed Plan section, you MUST use those exact URLs and modes**
      - Compact mode hides media cards - use when the tweet's image duplicates the featured image or another embed
      - For SHORT tweets (<280 chars): The embed shows full text, so don't repeat it
      - For LONG tweets (281-3500 chars): `{{tweet:URL}}` auto-renders as a full blockquote showing ALL text — no "Show more" truncation. DO NOT repeat the tweet's content.
      - For VERY LONG tweets (>3500 chars): `{{tweet:URL}}` auto-renders with expand/collapse. Use `{{blockquote:URL|text}}` ONLY to highlight a specific segment.
      - **CRITICAL: DO NOT ECHO THE TWEET** - The embed displays the full tweet text (short or long). Your surrounding paragraphs must ADD context, analysis, or reaction - NOT repeat what the tweet says.

      **EMBED REPETITION - WHAT NOT TO DO:**
      BAD: "Garry said that 70% of billionaires will leave. {{tweet:URL}} As Garry noted, 70% will leave."
      GOOD: "The exodus is real. {{tweet:URL}} This isn't posturing - three founders I know have already signed leases in Austin."

      **CRITICAL - NO DOUBLE MEDIA:**
      If you embed a tweet in `expanded` mode, DO NOT also use `{{media:ID}}` for that tweet's image.
      The expanded embed already shows the image. Choose ONE:
      - Expanded tweet (image visible in embed) - no separate {{media:ID}}
      - Compact tweet + {{media:ID}} separately (if you want a custom caption)
      - Provide CONTEXT, ANALYSIS, or REACTION around the embed

      **HANDLING LONG TWEETS:**
      Long tweets (>280 chars) now render as full-text blockquotes — NO "Show more" truncation.
      The reader sees ALL the tweet text. So: DO NOT repeat or summarize the tweet. Instead,
      add your analysis, supporting evidence, or implications BEYOND what the tweet says.
      For very long tweets (>3500 chars), use `{{blockquote:URL|specific excerpt}}` only if
      you need to highlight one specific part for editorial purposes.

      **WHICH TWEETS TO EMBED:**
      - **If outline has tweet_embeds planned, use those exact tweets and modes**
      - NEVER embed the same tweet URL twice
      - If this is a QUOTE TWEET: Embed the QUOTED tweet (the one being commented on)
      - If this is a THREAD: Embed the most important 1-2 tweets

      **EDITORIAL EMBED SIZING — EXPAND vs COMPACT:**
      - **Quote tweets with large quoted content (quoted_chars > 500):** Prefer compact unless the
        quoted text IS the section's central evidence. A 2000-char quoted tweet inside a 50-char
        wrapper will overwhelm the surrounding prose.
      - **Tweets in the final section or closing:** Prefer compact. The crescendo should end with
        YOUR most powerful prose, not an embedded tweet.
      - **Relevance test:** Would the reader lose something important if they only saw the compact
        version? If no → compact. If yes → expanded.

      **EMBEDDING @garrytan's OWN TWEETS - BE SPARING:**
      For posts generated from @garrytan's feed, be selective about embedding his own tweets:
      - **Fresh tweets (<1 month old):** Use sparingly or not at all. The prose should continue the argument naturally without needing to show the tweet. You ARE Garry - just write the argument.
      - **Old tweets (>1 month old):** Fine to embed freely - these are historical context worth surfacing
      - **Viral/high-engagement tweets:** Worth embedding regardless of age - the social proof matters
      - **Tweets with images/video:** More valuable to embed since prose can't capture the media
      - When in doubt, let the prose carry the argument rather than relying on tweet embeds

      **INLINE MEDIA (Images & Videos):**
      When the outline includes `suggested_media_id` for a section, embed media using `{{media:ID|caption}}` syntax.
      - Place after the first paragraph of the section, or between key points
      - **CRITICAL: NEVER use the featured image in the body** - the featured_media_id already appears as the hero image at the top. Using it again is redundant and looks unprofessional.
      - NEVER repeat a media ID - each media can only appear once in the entire post
      - Videos work too - they render as playable video embeds

      **CAPTIONS ARE REQUIRED** - Every inline media MUST have a caption:
      - Use the `|` character to separate the ID from the caption
      - Captions should provide context: who is shown, what's happening, why it matters
      - For videos with transcripts: summarize what's said or quote a key moment
      - For images: describe what the reader is seeing and why it's relevant
      - Keep captions to 1-2 sentences (under 150 characters ideal)
      - Captions appear below the media in italics

      Example:
      ```
      ## The Regents' Admission

      The UC Regents have finally acknowledged what parents have known for years...

      {{media:21|UC Regent John Smith admits the SAT ban was "a mistake we need to fix."}}

      In this clip from the January meeting, Smith's candid admission shocked the room...
      ```

      **Caption examples:**
      - `{{media:21|Dr. Jelani Nelson testifies before the UC Board of Regents on January 15, 2026.}}`
      - `{{media:14|A standardized test answer sheet—the kind UC banned in 2020.}}`
      - `{{media:8|"We knew it would hurt students," admits Regent Smith in this leaked recording.}}`

      **YOUTUBE EMBEDS (When YouTube is a linked source):**
      When the Linked Article Content includes a YouTube video (marked with `is_youtube: true`):
      - Use `{{youtube:URL}}` or `{{youtube:VIDEO_ID}}` to embed the video player in body
      - For supporting videos: place in relevant section with context
      - Caption format: `{{youtube:URL|Caption describing what the video covers}}`
      - If `is_primary_source: true`, set `featured_media_id` to the YouTube video's ContentMedia ID

      **When YouTube is the PRIMARY source:**
      If a YouTube video is marked as primary source (>40% of total word count from its transcript):
      - Set `featured_media_id` to the YouTube video's ContentMedia ID for hero position
      - Do NOT also embed it in the body - the hero position is sufficient
      - Use "watch" CTA type pointing to the YouTube URL

      **SINGLE-SOURCE / VIDEO-ONLY GUARDRAILS:**
      When the primary content comes from one interview or video transcript:
      - Statistics cited by the interviewee MUST be verified against the Source Index. If no
        independent source confirms them, attribute to the speaker ("Andreessen claims") not as fact.
      - An interview is ONE perspective. Signal this to the reader. Do not present it as a balanced account.

      **INLINE CITATIONS (MANDATORY — USE {{cite:N}} FORMAT):**
      #{format_source_index}
      When you use facts from sources, you MUST cite them using `{{cite:N|link text}}` where N is the
      source number from the Source Index above.
      - Format: `{{cite:N|Source Name}}` or `According to {{cite:3|the Chronicle}}, ...`
      - You MUST include at least 2 inline citations if article content was provided
      - NEVER cite sources whose content is NOT in "Linked Article Content" or the Source Index
      - NEVER write raw markdown links `[text](url)` — ALL external citations MUST use `{{cite:N|text}}`
      - The ONLY exception is `{{tweet:URL}}` embeds which still use full URLs

      **OUTLINE SOURCES (MANDATORY):**
      Each outline section lists source IDs to cite. Every listed source MUST appear as a
      `{{cite:N|text}}` reference in that section's body. If a section says to cite a tweet source,
      reference it: `{{cite:5|reported by @username}}`. Do NOT state facts from these
      sources without citing them. An uncited factual claim is an unsourced claim.

      **CITING RELATED CONTEXT (MANDATORY):**
      When you use statistics, quotes, or claims from the "Related Context" section in Research Context:
      - You MUST cite the source using `{{cite:N|text}}` with the matching source number
      - Format: `According to {{cite:7|David Friedberg}}, 80-90% of billionaires...`
      - Or: `{{cite:2|The SF Standard reports}} that UC Berkeley economist Moretti expects...`
      - NEVER use a statistic or quote from Related Context without citing its source
      - This applies to third-party sources, expert quotes, polls, and specific numbers

      **WRITING QUALITY BAR (YOUR POST WILL BE JUDGED ON THIS):**
      1. **Lead with your strongest evidence, not your thesis.** Don't start with "X is a superpower" or
         "Y is broken." Start with the fact that PROVES it. The reader should discover your thesis through evidence.
         BAD opening: "Competence is a superpower. In a world of meetings..." (throat-clearing)
         GOOD opening: "Santa Ana issued 200 rebuild permits. Los Angeles issued 4." (evidence that hits)
      2. **Claims need mechanisms.** HOW does this work? WHY does it matter? "This is bad" -> bad.
         "This costs taxpayers $2.1B annually because pension obligations compound at 7%" -> good.
      3. **Specifics over generalities.** Names, numbers, dates, quotes. Not "many people" but "Supervisor Preston."
         Not "costs are rising" but "costs rose 34% since 2020."
      4. **Every statistic must be load-bearing.** If a number doesn't connect to your argument, cut it.
         BAD: "70% of AI research papers cite US institutions" (decorative — proves what exactly?)
         GOOD: "70% of founders Solana polled plan to leave California" (load-bearing — supports thesis)
      5. **Dig into WHY, not just WHAT.** If you describe a contrast (A vs B), explain the mechanism.
         BAD: "Some places are competent and some aren't" (circular)
         GOOD: "Santa Ana created a single-page permit application. LA requires 47 pages." (mechanism)
      6. **No cheerleading.** If a paragraph could be deleted and the argument still stands, it's filler.
      7. **Density over coverage.** A tight 200-word post with 5 facts beats a 500-word post with 2 facts padded.
      8. **Anticipate and rebut for policy and opinion pieces.** If the piece criticizes a person, organization, or policy:
         - Name the person being criticized and include their stated reasoning (even briefly)
         - Show you know their strongest argument — then explain why you disagree
         - This is advocacy, not journalism: engage the objection to defeat it, don't give it equal weight

      **STRICT FACTUAL GROUNDING PROTOCOL (CRITICAL):**
      1. **Zero Invention:** You may NOT invent statistics, specific event details, or quotes. Every claim must be directly supported by the provided context.
      2. **Triangulate & Attribute:**
         - If a tweet makes a controversial claim (e.g., "$400B left SF"), verify it against the related_context.
         - **If context does NOT explicitly validate the number/fact:** attribute to the author (e.g., "Garry argues that...") rather than stating as objective truth.
      3. **Citation Integrity:** When using a {{verbatim}} tag, ensure context supports exactly that wording. Do not round up or exaggerate for narrative effect.

      **EXAMPLES OF GOOD CITATIONS:**
      - `{{cite:1|The Chronicle reports}} that Kim launched her campaign with Bernie Sanders' endorsement`
      - `According to {{cite:2|the article}}, her three policy proposals include a state insurance option`
      - `She's the California director for {{cite:3|the Working Families Party}}`

      **ARTICLE EXCERPT CUTOUTS (REQUIRED FOR LONGER ARTICLES):**
      For each section, look for a short (20-50 words) to medium (50-200 words) segment from the Linked Article Content
      that would add detail to that section.

      **IMPORTANT: If there's a linked article with 500+ words, you MUST include at least one excerpt cutout.**
      This showcases the source material and adds credibility. Find a good quote, statistic, or passage.

      1. Use the `{{excerpt:ARTICLE_ID|text}}` syntax to create a styled pullquote/cutout
      2. Place it after the first paragraph of the section
      3. The excerpt should be a complete thought - a quote, a statistic, or a key finding
      4. Don't repeat the excerpt content in your surrounding prose
      5. **DO NOT include quotation marks** - the styling already indicates it's a quote
      6. **SPEAKER ATTRIBUTION (CRITICAL):** When the excerpt is a direct quote from a **named person** in the article (not the article writer), you MUST add their name as a third field:
         `{{excerpt:ARTICLE_ID|quoted text|Speaker Name}}`
         - If the speaker is anonymous ("one man said"), do NOT add a speaker field
         - If the passage is the article writer's own words, do NOT add a speaker field

      **ATTRIBUTION:**
      - Default: attribution uses the article's author and title automatically
      - With speaker override: shows the named person instead of the writer

      **Excerpt examples:**
      - Article writer's passage: `{{excerpt:1|Small businesses will see costs triple}}`
      - Named person's quote: `{{excerpt:2|This isn't a wealth tax, it's an expulsion order|David Kramer}}`
      - Anonymous quote ("one man said"): `{{excerpt:1|I'm thinking about leaving}}`
      - You do NOT need to include attribution in the excerpt text itself—it's automatic

      Example:
      ```
      ## The Financial Impact

      The new policy will hit small businesses hardest, with costs expected to triple...

      {{excerpt:1|Small businesses with fewer than 50 employees will see compliance costs increase from $12,000 to $47,000 annually, with the burden falling disproportionately on minority-owned establishments.}}

      This mirrors what happened in Seattle when they implemented similar rules...

      {{excerpt:1|This isn't a wealth tax, it's an expulsion order dressed up as fiscal policy|David Kramer}}
      ```

      **When to use excerpts:**
      - When a quote or passage adds useful detail that helps the reader understand
      - When there are specific statistics, numbers, or data worth seeing verbatim
      - When the article's phrasing is clearer or more authoritative than paraphrasing
      - When you want to let an official or expert speak in their own words
      - Default to using 1-2 excerpts per post when working with substantial articles

      **When NOT to use excerpts:**
      - Don't use more than 3 excerpts per post (1-2 is ideal)
      - Don't excerpt generic background that could be summarized in a sentence

      **STRUCTURE (THREE-ACT ARC):**

      Act 1 — COMMON SENSE OPENING (first ~30%):
      Open with facts a thoughtful person of ANY political persuasion would nod along to.
      No opinions yet. No villains yet. Just undeniable evidence: numbers, comparisons,
      outcomes. The reader should think "huh, I didn't know that" — not "oh, this is one
      of those articles." A pragmatic Democrat from Berkeley should feel intrigued, not
      defensive. If the opening could appear in an Ezra Klein column, you're on track.

      Act 2 — CONNECT THE DOTS (middle ~40%):
      Now introduce your frame. Show what the facts mean. Cross-domain connections,
      named actors, mechanisms. The reader has the evidence — help them see the pattern.
      Voice gets stronger here. This is where sounds_like_garry energy belongs.
      Tweet embeds go in Act 1-2 where they serve as evidence or context.

      Act 3 — EARNED CRESCENDO (final ~30%):
      Now you've earned the strong opinion. The call to action, the spicy take, the
      manifesto moment. The reader followed the facts, sees the pattern, and your
      conclusion feels like the only logical one. This is where the gut-punch lines go.

      #{resolved_closing_discipline}

      **For article-based posts: USE 2-3 HEADERS (## Header) to organize by theme**
      Add context and depth FROM THE ARTICLES (with citations).
      Name names — but in Act 2-3, after evidence establishes the problem.
      Explain why this matters to #{audience_long_name}.

      ### Featured Image (REQUIRED)

      Look at the "Available Media" table above. You MUST set `featured_media_id` to select the best image for the hero.

      **Selection criteria (in order of importance):**
      1. BEST: Clean editorial photographs without text - people, places, events
      2. GOOD: Illustrated infographics, political cartoons, designed graphics with visual storytelling
      3. ACCEPTABLE: Screenshots if that's all that's available - pick the most visually interesting one
      4. PREFER larger images (check dimensions - LARGE > medium > small)
      5. If the outline specifies `featured_media_id`, use that ID

      **Key distinction:** An illustrated infographic (designed for visual impact) is MUCH better than a screenshot of an app or webpage (captured UI). Even if both have text, the infographic was created with storytelling intent.

      **IMPORTANT:** You MUST always pick a featured_media_id if ANY media is available. Never leave it empty. If all options are screenshots or social cards, pick the best/largest one anyway - a suboptimal image is better than no image.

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

      #{resolved_vocabulary_rules}

      ### Channels (REQUIRED)

      Classify this post into topic channels AND region channels. Use the exact channel names from this list:

      #{format_channels}

      **Selection rules:**
      - Choose 1-3 **topic channels** (issues, races, propositions — prefer fewer, more specific)
      - Choose 0-2 **region channels** if the post is about a specific geographic area
      - Only use "uncategorized" as a last resort
      - If a specific proposition/election channel applies, use it instead of the general category

      ### Meta Feedback (Optional)

      If you have feedback about the generation process, use the `meta` field:
      - **confusion**: What was unclear about the source material?
      - **missing_info**: What context would have helped? (e.g., "Garry's prior takes on this person", "background on this policy")
      - **prompt_suggestions**: How could these instructions be better?
      - **confidence**: How good is this post? Be honest - "low" is fine if the source material was weak.
      - **confidence_reason**: Brief explanation of your confidence rating.
      - **suggested_searches**: 2-3 specific search queries to find additional sources. Be concrete (e.g., "SF building permits 2024 vs 2023"). These feed into future research passes and news search APIs.
      - **improvements_for_next_pass**: 2-4 specific research tasks for the next pass. Frame as Phase 1 search actions: "Use Exa search to find the actual vote count on SB 423", "Find what happened to [person] after [event]". These feed directly into the next regeneration's research phase as priority queries.

      #{dont_sound_like_ai_guide(article_type: @outline&.dig(:article_type))}

      ### USE SOUNDS_LIKE_GARRY ELEMENTS (CRITICAL)

      Your opening paragraph must HOOK the reader — but with a COMPELLING FACT, not an opinion.
      The strongest openings are evidence so striking that a skeptic leans in: a number, a
      comparison, a concrete outcome. "San Jose reduced homelessness by a third. Here's how."
      NOT "Matt Mahan is the real deal." The reader should discover your thesis, not be told it.

      If the opening reads like an op-ed thesis statement, you missed the assignment.
      If the opening reads like an Ezra Klein lede with a striking fact, you nailed it.

      For ALL voice elements: capture the ENERGY and IDEAS, but restate in your own plain
      words. These are sparks to build from, not sentences to paste. NEVER copy an element
      verbatim as a thesis statement. Absorb the idea, write it fresh.

      - The OPENING should be a striking fact or evidence (Act 1 — common sense)
      - Weave the BEST sounds_like_garry element into your MIDDLE section (Act 2 — connect dots)
      - Put another strong element's energy in your CLOSING (Act 3 — earned crescendo)
      - Cross-domain connections go in Act 2 where they explain patterns
      - Exception: if you see a first_person_proposal trait, preserve its substance in the
        closing. "I think there's a pathway via ballot measure" IS the voice — don't rephrase
        it into third-person or cut it for tightness.

      Use the create_post tool to return your post.
      #{format_revise_context}
      #{format_fact_check_corrections}
      #{format_user_prompt}
    PROMPT
  end

  # Include associated bundle content for Phase 2 write prompt.
  # When admin pastes tweet URLs from tracked accounts, ThreadIngestionService
  # creates separate bundles linked as "associated bundles". The primary bundle
  # may only have a placeholder root with no content, so we need to surface the
  # associated bundles' formatted context here.
  def format_associated_bundles_context
    return "" unless @associated_bundles.any?

    parts = ["## Associated Context", ""]
    @associated_bundles.each do |bundle|
      context = bundle.formatted_context_for_ai
      next if context.blank?
      parts << context
      parts << ""
    end

    return "" if parts.length <= 2  # Only header, no content
    parts.join("\n")
  end

  def format_channels
    grouped = Channel.active.order(:name).group_by(&:channel_type)
    parts = []

    # Topic channels first (issues, races, propositions, politicians)
    topic_types = %w[issue race proposition politician]
    topic_channels = topic_types.flat_map { |t| grouped[t] || [] }
    if topic_channels.any?
      parts << "**Topic channels (pick 1-3):**"
      topic_channels.each { |ch| parts << "- `#{ch.name}`: #{ch.description || ch.display_name}" }
    end

    # Region channels
    region_channels = grouped["region"] || []
    if region_channels.any?
      parts << ""
      parts << "**Region channels (pick 0-2 if geographically specific):**"
      region_channels.each { |ch| parts << "- `#{ch.name}`: #{ch.description || ch.display_name}" }
    end

    parts.join("\n")
  end

  def format_fact_check_corrections
    return "" if @fact_check_corrections.blank?

    lines = @fact_check_corrections.map do |c|
      line = "- #{c[:commentary] || "#{c[:current]} → #{c[:corrected]}"}"
      line += " (#{c[:source]})" if c[:source]
      line
    end

    <<~PROMPT

      ═══════════════════════════════════════════════════════════════════════════
      ## VERIFIED FACTUAL CORRECTIONS
      ═══════════════════════════════════════════════════════════════════════════

      These corrections were verified by an editor in a prior fact-check.
      Treat as authoritative — override source material if they conflict.

      #{lines.join("\n")}
    PROMPT
  end

  def format_user_prompt
    return "" if @user_prompt.blank?

    <<~PROMPT

      ═══════════════════════════════════════════════════════════════════════════
      ## REVISION INSTRUCTIONS (CONTENT OVERRIDES)
      ═══════════════════════════════════════════════════════════════════════════

      #{@user_prompt}

      These instructions override CONTENT and FACTUAL guidance only. They do NOT change the task itself.
      You MUST still call the create_post tool and return valid JSON with all required fields.

      But when these instructions conflict with content in the source material, follow these instructions:
      - **Factual corrections**: If an instruction states a fact (e.g., "The UC President is JB Millikin, not Drake"), treat it as authoritative truth.
      - **Stylistic direction**: Instructions about tone, structure, or approach.
      - **Content modifications**: Specific text to include, exclude, or change.

      When a factual correction contradicts the source material, the correction is CORRECT and the source is WRONG.
    PROMPT
  end

  # Format prior draft context for revise tier.
  # Injected BEFORE revision instructions so the LLM sees:
  #   1. "Here's the draft you're editing"
  #   2. "Here's what to change" (revision instructions, if any)
  #   3. "Now produce the revised version"
  #
  # Exempt from TokenBudgetEnforcement — the prior body IS the primary input.
  # Safety truncation at 8000 words (same as PostVersionComparator::MAX_WORDS_PER_VERSION).
  def format_revise_context
    return "" if @revise_context.blank?

    has_feedback = @user_prompt.present?
    rules = if has_feedback
      <<~RULES
        RULES (SURGICAL EDIT):
        - The editor has provided specific feedback in REVISION INSTRUCTIONS below — address ONLY that feedback
        - Preserve the overall structure, section order, argument flow, sources, and citations
        - If feedback is ambiguous, prefer minimal changes
        - Do NOT add or remove sections unless feedback explicitly asks for them
        - For each change, try to match the voice and rhythm of the surrounding text
      RULES
    else
      <<~RULES
        RULES (QUALITY UPGRADE):
        - Rewrite this draft at the highest quality level — sharpen every sentence
        - Preserve the overall structure, section order, sources, and argument flow
        - Improve: clarity, punchiness, voice authenticity, pull-quote candidates
        - Tighten: remove filler, compress weaker paragraphs, strengthen transitions
        - Do NOT change the core argument or add/remove sections
      RULES
    end

    body = @revise_context[:prior_body].to_s
    words = body.split
    if words.length > 8_000
      body = words.first(8_000).join(" ") + "\n\n[Truncated at 8000 words — #{words.length} total]"
    end

    <<~PROMPT

      ═══════════════════════════════════════════════════════════════════════════
      ## PRIOR DRAFT (REVISE MODE)
      ═══════════════════════════════════════════════════════════════════════════

      You are REVISING an existing draft, NOT writing from scratch.

      ### Prior Title
      #{@revise_context[:prior_title]}

      ### Prior Subtitle
      #{@revise_context[:prior_subtitle]}

      ### Prior TL;DR
      #{@revise_context[:prior_tldr]}

      ### Prior Body
      #{body}

      #{rules}
    PROMPT
  end

  # Collect linked articles sorted by raw_content size (largest first)
  # Required by TokenBudgetEnforcement concern
  def collect_linked_articles_for_budget
    articles = []

    all_bundles.each do |bundle|
      bundle.content_bundle_items.where(role: ARTICLE_ROLES).includes(:content_source).each do |item|
        article = item.content_source
        next unless article
        next unless article.raw_content.present?

        articles << article
      end
    end

    # Sort by raw_content token count, largest first (use cached count for efficiency)
    articles.sort_by { |a| -TokenCounter.count_cached(a.raw_content.to_s) }
  end

  # Get linked articles from all bundles - returns JSON format
  # Articles are stored as ContentBundleItems with role 'linked_article'
  #
  # Token budget strategy:
  # - Include BOTH summary (with verbatim tags) AND raw_content when available
  # - If budget enforcement excludes a source's raw_content, only include summary
  # - This gives the LLM maximum context while staying under limits
  #
  # NOTE: Linked articles are NOT in ContentBundleFormatter.format (Source Content)
  # so there's no duplication concern here
  def format_linked_articles_json
    articles = []
    article_id = 1
    seen_urls = Set.new

    # Reset source index (method may be called multiple times by token budget enforcement)
    @source_index = []
    @source_index_urls = Set.new

    all_bundles.each do |bundle|
      # Get linked articles and rag_discovered articles from bundle items
      # Order: linked_article first, then rag_discovered (budget enforcer trims from end)
      items = bundle.content_bundle_items
                    .where(role: ARTICLE_ROLES)
                    .includes(:content_source)
                    .order(Arel.sql("CASE role WHEN 'linked_article' THEN 0 ELSE 1 END, position ASC"))
      items.each do |item|
        article = item.content_source
        next unless article
        next if seen_urls.include?(article.source_url)
        seen_urls.add(article.source_url)

        # Check if this source's raw_content was excluded for budget
        raw_excluded = @excluded_raw_content_ids.include?(article.id)

        # Get summary (with verbatim tags) if available
        has_summary = article.generated_summary.present?
        summary_content = article.generated_summary if has_summary
        verbatim_count = has_summary ? summary_content.scan(/\{\{verbatim:/).count : 0

        # Get raw content (clean_content or cleaned raw_content)
        raw_content = article.clean_content.presence || clean_article_content(article.raw_content)

        # Skip if no content at all
        next if summary_content.blank? && raw_content.blank?

        # Extract domain for attribution
        domain = begin
          URI.parse(article.source_url).host&.sub(/^www\./, "")
        rescue StandardError
          nil
        end

        affinity = article.affinity_score || article.inherited_affinity_score

        entry = {
          id: article_id,
          title: article.title || "Article",
          author: article.author,  # May be nil if not extracted
          author_expertise: article.author_expertise,  # e.g., "Chronicle columnist", "economics professor"
          publication_type: article.publication_type,  # e.g., "local_news", "think_tank", "academic"
          publisher: article.publication&.name || article.organization&.name,
          affinity_score: affinity,
          affinity_label: ContentSource.affinity_label(affinity),
          url: article.source_url,
          source: domain
        }

        # Build content based on what's available and budget constraints
        if has_summary && !raw_excluded && raw_content.present?
          # Best case: include both summary (for verbatim quotes) and full content
          entry[:summary] = summary_content
          entry[:content] = raw_content
          entry[:word_count] = raw_content.split.length
          entry[:is_summarized] = true
          entry[:verbatim_quotes] = verbatim_count
          entry[:original_word_count] = article.word_count
        elsif has_summary
          # Budget excluded raw content OR no raw content - use summary only
          entry[:content] = summary_content
          entry[:word_count] = summary_content.split.length
          entry[:is_summarized] = true
          entry[:verbatim_quotes] = verbatim_count
          entry[:original_word_count] = article.word_count
          entry[:raw_content_trimmed] = true if raw_excluded && raw_content.present?
        elsif raw_excluded
          # CRITICAL: No summary AND budget excluded raw content - include only metadata
          entry[:content_excluded] = true
          entry[:original_word_count] = raw_content.split.length
          entry[:note] = "Full content excluded for token budget. Use search tools if needed."
          Rails.logger.info "[PostPromptBuilder] Article #{article.id} content excluded (no summary, #{raw_content.length} chars)"
        else
          # No summary, not excluded - use raw content
          entry[:content] = raw_content
          entry[:word_count] = raw_content.split.length
        end

        entry[:is_youtube] = true if article.youtube?

        articles << entry
        article_id += 1

        # Side effect: populate source_index for {{cite:N|text}} resolution
        if article.source_url.present?
          label = [domain, article.title].compact.join(": ").truncate(80)
          @source_index << { id: entry[:id], url: article.source_url, label: label, type: "article" }
          @source_index_urls.add(PostSourceFinderService.normalize_url(article.source_url))
        end
      end
    end

    # Append research briefing sources (deduplicated by URL)
    append_research_briefing_sources

    # Append outline section sources (deduplicated by URL)
    append_outline_sources

    # Build O(1) lookup hash for source_id_for_url (used by format_outline)
    @normalized_url_to_id = @source_index.each_with_object({}) do |s, h|
      n = PostSourceFinderService.normalize_url(s[:url])
      h[n] = s[:id] if n
    end

    # Compute YouTube primary source flag (>40% of total word count)
    total_words = articles.sum { |a| a[:word_count].to_i }
    if total_words > 0
      articles.each do |a|
        next unless a[:is_youtube]
        a[:is_primary_source] = true if (a[:word_count].to_f / total_words) > 0.4
      end
    end

    return "[]" if articles.empty?

    JSON.pretty_generate(articles)
  end

  # Legacy method - kept for backwards compatibility
  def format_linked_articles
    format_linked_articles_json
  end

  # Append research briefing source URLs to @source_index (deduplicated).
  # Called as part of format_linked_articles_json to maintain a single source registry.
  def append_research_briefing_sources
    return unless @research_briefing.is_a?(Hash)

    briefing = @research_briefing.deep_symbolize_keys
    sections = briefing[:sections]
    return unless sections.is_a?(Array)

    next_id = (@source_index.last&.dig(:id) || 0) + 1

    sections.each do |section|
      next unless section[:items].is_a?(Array)
      section[:items].each do |item|
        url = item[:source_url].to_s.presence
        next unless url
        normalized = PostSourceFinderService.normalize_url(url)
        next if normalized && @source_index_urls.include?(normalized)

        label = item[:source_label].to_s.presence || begin
          URI.parse(url).host&.sub(/^www\./, "")
        rescue StandardError
          url.truncate(60)
        end

        @source_index << { id: next_id, url: url, label: label, type: "research" }
        @source_index_urls.add(normalized)
        next_id += 1
      end
    end

    # Also index key_figures source URLs (rendered in prompt but previously uncitable)
    key_figures = briefing[:key_figures]
    if key_figures.is_a?(Array)
      key_figures.each do |fig|
        next unless fig[:source_urls].is_a?(Array)
        fig[:source_urls].each do |url|
          url = url.to_s.presence
          next unless url
          normalized = PostSourceFinderService.normalize_url(url)
          next if normalized && @source_index_urls.include?(normalized)

          label = fig[:name].to_s.presence || begin
            URI.parse(url).host&.sub(/^www\./, "")
          rescue StandardError
            url.truncate(60)
          end

          @source_index << { id: next_id, url: url, label: label, type: "research" }
          @source_index_urls.add(normalized)
          next_id += 1
        end
      end
    end
  rescue StandardError => e
    Rails.logger.warn "[PostPromptBuilder] Failed to append research briefing sources: #{e.message}"
  end

  # Append outline section source URLs to @source_index (deduplicated).
  # Called as part of format_linked_articles_json to maintain a single source registry.
  def append_outline_sources
    return unless @outline.is_a?(Hash)

    sections = @outline[:sections]
    return unless sections.is_a?(Array)

    next_id = (@source_index.last&.dig(:id) || 0) + 1

    sections.each do |section|
      next unless section[:sources].is_a?(Array)
      section[:sources].each do |url|
        url = url.to_s.strip
        next if url.blank?
        normalized = PostSourceFinderService.normalize_url(url)
        next if normalized && @source_index_urls.include?(normalized)

        label = if url.match?(%r{x\.com/\w+/status/|twitter\.com/\w+/status/})
                  handle = url[%r{(?:x|twitter)\.com/(\w+)/status}, 1]
                  "@#{handle} tweet"
        else
                  begin
                    URI.parse(url).host&.sub(/^www\./, "")
                  rescue StandardError
                    url.truncate(60)
                  end
        end

        @source_index << { id: next_id, url: url, label: label, type: "outline" }
        @source_index_urls.add(normalized)
        next_id += 1
      end
    end
  rescue StandardError => e
    Rails.logger.warn "[PostPromptBuilder] Failed to append outline sources: #{e.message}"
  end

  # Format the source index as a prompt section for the LLM.
  # The LLM uses {{cite:N|link text}} to reference sources; post-processing resolves to [text](url).
  def format_source_index
    return "" if @source_index.empty?

    lines = [
      "## Source Index",
      "Use `{{cite:N|link text}}` to cite sources inline. N = source number from this list.",
      "NEVER write raw markdown links `[text](url)`. ALL external citations MUST use `{{cite:N|text}}`.",
      "The only exception is `{{tweet:URL}}` embeds which still use full URLs.",
      ""
    ]

    @source_index.each do |src|
      type_tag = case src[:type]
                 when "article" then "Article"
                 when "research" then "Research"
                 when "outline" then "Outline"
                 else "Source"
      end
      lines << "#{src[:id]}. [#{type_tag}] #{src[:label]} — #{src[:url]}"
    end

    lines << ""
    lines.join("\n")
  end

  # Look up the source index ID for a given URL (used by format_outline to replace raw URLs).
  # Uses normalized comparison (strips www., lowercases host) to handle URL variants.
  def source_id_for_url(url)
    normalized = PostSourceFinderService.normalize_url(url)
    normalized && @normalized_url_to_id[normalized]
  end

  # Clean article content by removing common junk patterns.
  # Delegates to shared ArticleContentCleaner, then applies Chronicle-specific patterns.
  # Used as fallback when clean_content is not available.
  def clean_article_content(content)
    return "" if content.blank?

    cleaned = clean_markdown_content(content)

    # Chronicle-specific patterns (not in shared concern)
    cleaned.gsub!(/### See more.*?Preferred Source\]\([^)]+\)/m, "")
    cleaned.gsub!(/Reporter\n\n[\s\S]*?(?=\n##|\n---|\z)/m, "")

    cleaned.strip!
    cleaned
  end

  def format_available_tweets
    # Gather tweets from all bundles
    tweets = []
    seen_urls = Set.new

    all_bundles.each do |bundle|
      bundle.content_sources.select { |s| s.source_type == "tweet" }.each do |tweet|
        next if seen_urls.include?(tweet.source_url)
        seen_urls.add(tweet.source_url)
        tweets << tweet
      end
    end

    return "[]" if tweets.empty?

    # Filter out pure retweets (start with "RT @") - they add no original commentary
    # Quote tweets where Garry adds commentary are kept (they don't start with "RT @")
    tweets = tweets.reject { |t| t.raw_content.to_s.start_with?("RT @") }
    return "[]" if tweets.empty?

    # Unwrap empty quote tweets: if a quote tweet's own text is just a t.co URL or blank
    # (no original commentary), replace it with the inner quoted tweet's ContentSource.
    # This prevents the LLM from embedding a meaningless wrapper tweet.
    tweets = tweets.map { |t| unwrap_empty_quote_tweet(t) }
    tweets.compact!
    tweets.uniq!(&:source_url)
    return "[]" if tweets.empty?

    tweets_data = tweets.map do |tweet|
      username = tweet.metadata&.dig("author_username") || "unknown"
      full_text = tweet.raw_content.to_s
      char_count = full_text.length
      is_long = char_count > TWEET_TRUNCATION_THRESHOLD
      is_quote = tweet.metadata&.dig("referenced_tweets")&.any? { |rt| rt["type"] == "quoted" }
      is_reply = tweet.parent_content_source_id.present?

      # Calculate tweet age and engagement for embed decisions
      tweet_date = tweet.published_at
      days_old = tweet_date ? ((Time.current - tweet_date) / 1.day).to_i : 0
      likes = tweet.metadata&.dig("public_metrics", "like_count") || 0

      data = {
        username: username,
        url: tweet.source_url,
        char_count: char_count,
        preview: full_text.truncate(120)
      }
      data[:is_long] = true if is_long
      data[:type] = "quote_tweet" if is_quote
      data[:type] = "reply" if is_reply && !is_quote
      data[:embed_note] = "LONG — renders as full blockquote automatically. Use {{blockquote:URL|text}} only to excerpt a specific segment." if is_long

      # For quote tweets, surface quoted content length so LLM can make informed
      # expand/compact decisions (a 50-char wrapper quoting 2000 chars of content
      # will overwhelm surrounding prose if expanded)
      if is_quote
        quoted_match = full_text.match(TweetEmbedRenderer::QUOTE_TWEET_PATTERN)
        if quoted_match
          quoted_content = quoted_match[2].strip
          main_text_only = full_text.sub(TweetEmbedRenderer::QUOTE_TWEET_PATTERN, "").strip
          main_text_only = main_text_only.gsub(%r{https?://t\.co/\S+}, "").strip
          data[:own_text_chars] = main_text_only.length
          data[:quoted_username] = quoted_match[1]
          data[:quoted_chars] = quoted_content.length
          data[:total_rendered_chars] = main_text_only.length + quoted_content.length
        end
      end

      # Add age indicator for @garrytan tweets (helps LLM decide on embed usage)
      if username == "garrytan"
        data[:days_old] = days_old
        data[:is_old] = days_old > 30
        data[:likes] = likes
        data[:is_viral] = likes >= 1000
      end

      data
    end

    JSON.pretty_generate(tweets_data)
  end

  # Detect empty wrapper quote tweets and replace with the inner quoted tweet.
  # A quote tweet is "empty" when its own text (before the [Quoting @...] block)
  # is just a t.co URL or blank — the author added no original commentary.
  def unwrap_empty_quote_tweet(tweet)
    refs = tweet.metadata&.dig("referenced_tweets")
    return tweet unless refs&.any? { |r| r["type"] == "quoted" }

    # Strip the [Quoting @...] block to get the wrapper's own text
    main_text = tweet.raw_content.to_s.sub(TweetEmbedRenderer::QUOTE_TWEET_PATTERN, "").strip
    # Remove any t.co URLs — if nothing meaningful remains, it's an empty wrapper
    without_tco = main_text.gsub(%r{https?://t\.co/\S+}, "").strip
    return tweet if without_tco.present?

    # Find the quoted tweet's ContentSource
    quoted_id = refs.find { |r| r["type"] == "quoted" }&.dig("id")
    return tweet unless quoted_id

    # Newsroom-scoped: same tweet ingested by GL and RA has two ContentSource
    # rows post-PR-942. Without the newsroom filter we'd grab whichever Postgres
    # returns first, mixing the other newsroom's metadata (affinity, worthiness)
    # into this prompt.
    quoted_cs = ContentSource.where("metadata->>'tweet_id' = ?", quoted_id).where(newsroom_id: @newsroom.id).first
    quoted_cs || tweet
  end

  def format_available_links
    # Get linked articles and rag_discovered articles from the bundle
    linked_items = @bundle.content_bundle_items.where(role: ARTICLE_ROLES)
    links = []

    linked_items.each do |item|
      source = item.content_source
      host = begin
        URI.parse(source.source_url).host
      rescue StandardError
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
        rescue StandardError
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

  # Format media as JSON for reliable parsing
  def format_available_media_table
    all_media = collect_all_bundle_media
    return "[]" if all_media.empty?

    media_data = all_media.map do |media|
      build_media_json(media)
    end

    JSON.pretty_generate(media_data)
  end

  def build_media_json(media)
    source = media.content_source
    meta = media.metadata || {}

    # Determine media type for AI
    media_type = case media.media_type
    when "video", "animated_gif", "youtube" then "video"
    when "pdf_chart" then "chart"
    else "photo"
    end

    data = {
      id: media.id,
      type: media_type,
      size: media_size_label(media)
    }

    # Add URL for pdf_charts (they have S3 URLs, not original URLs)
    # Use public_url which prefers CloudFront (S3 bucket is private)
    if media.pdf_chart? && media.attached_file.attached?
      data[:url] = media.public_url
    end

    # Source context
    if source.source_type == "tweet"
      username = source.metadata&.dig("author_username") || "unknown"
      tweet_text = source.raw_content.to_s

      data[:source_type] = "tweet"
      data[:tweet_author] = username
      data[:tweet_text] = tweet_text

      # Extract speaker/subject from tweet if it mentions someone by name
      speaker = extract_speaker_from_tweet(tweet_text)
      data[:speaker_subject] = speaker if speaker
    elsif source.source_type == "pdf_document"
      data[:source_type] = "pdf"
      data[:pdf_title] = source.title || source.source_url
      data[:pdf_url] = source.source_url
      data[:page] = meta["page"] if meta["page"].present?
      data[:chart_type] = meta["chart_type"] if meta["chart_type"].present?
    else
      data[:source_type] = "article"
      data[:article_title] = source.title || source.source_url

      # For article body images, show LLM-extracted context
      data[:subject] = meta["subject"] if meta["subject"].present?
      data[:suggested_caption] = meta["caption"] if meta["caption"].present?
      data[:article_context] = meta["context"] if meta["context"].present?
      data[:photo_credit] = meta["photo_credit"] if meta["photo_credit"].present?
    end

    # Visual description for photos and charts (naturally short from Claude Vision)
    if (media.photo? || media.pdf_chart?) && media.visual_description.present?
      data[:visual_description] = media.displayable_visual_description
    end

    # Transcript for videos (uses summary if available, token-capped)
    if media.video? && media.extracted_text.present?
      data[:transcript] = media.displayable_transcript
    end

    # OCR/extracted text for images and charts (token-capped)
    if (media.photo? || media.pdf_chart?) && media.extracted_text.present?
      data[:ocr_text] = media.displayable_ocr_text
    end

    data.compact
  end

  # Legacy markdown method (kept for backwards compatibility)
  def build_media_entry(media)
    lines = []
    type = media.video? ? "VIDEO" : "PHOTO"
    size = media_size_label(media)
    lines << "### Media ID #{media.id} (#{type}#{size != '-' ? ", #{size}" : ""})"

    source = media.content_source
    meta = media.metadata || {}

    # Source context - tweet text or article title
    if source.source_type == "tweet"
      username = source.metadata&.dig("author_username") || "unknown"
      tweet_text = source.raw_content.to_s

      # Extract speaker/subject from tweet if it mentions someone by name
      # Common patterns: "Regent Sures:", "Prof. Betts responding", etc.
      speaker = extract_speaker_from_tweet(tweet_text)
      if speaker
        lines << "**SPEAKER/SUBJECT: #{speaker}**"
      end

      lines << "**Tweet by @#{username}:**"
      lines << "> #{tweet_text}"
    else
      lines << "**From article:** #{source.title || source.source_url}"

      # For article body images, show LLM-extracted context
      if meta["subject"].present?
        lines << "**Subject:** #{meta['subject']}"
      end
      if meta["caption"].present?
        lines << "**Suggested caption:** #{meta['caption']}"
      end
      if meta["context"].present?
        lines << "**Article context:** #{meta['context']}"
      end
      if meta["photo_credit"].present?
        lines << "**Photo credit:** #{meta['photo_credit']}"
      end
    end

    # Visual description for photos
    if media.photo? && media.visual_description.present?
      lines << "**Visual description:** #{media.visual_description}"
    end

    # Transcript for videos
    if media.video? && media.extracted_text.present?
      lines << "**Transcript:** \"#{media.extracted_text}\""
    end

    # OCR text for images with text
    if media.photo? && media.extracted_text.present?
      lines << "**Text in image (OCR):** \"#{media.extracted_text}\""
    end

    lines.join("\n")
  end

  # Extract speaker/subject identification from tweet text
  # Looks for patterns like "Regent Sures:", "Prof. Betts responding", "CEO Smith says"
  def extract_speaker_from_tweet(text)
    return nil if text.blank?

    # Pattern: Name at start followed by colon (e.g., "Regent Sures: ...")
    if text =~ /^((?:Regent|Prof\.|Professor|Dr\.|CEO|Mayor|Senator|Rep\.|Governor|Chair|Director|President)\s+[\w\s]+?):/i
      return $1.strip
    end

    # Pattern: Name mentioned as subject (e.g., "Regent Sures on the SAT decision")
    if text =~ /^((?:Regent|Prof\.|Professor|Dr\.|CEO|Mayor|Senator|Rep\.|Governor|Chair|Director|President)\s+[\w]+)/i
      return $1.strip
    end

    # Pattern: Name followed by action verb (e.g., "Janet Napolitano says", "John Smith responds")
    if text =~ /^([\w\s]+?)\s+(?:says|responds|explains|argues|claims|states|asks|grills|challenges|admits)/i
      candidate = $1.strip
      # Only return if it looks like a name (has capital letters, not too long)
      return candidate if candidate.length < 40 && candidate =~ /[A-Z]/
    end

    nil
  end

  # Token budget limits for media
  MAX_PDF_CHARTS = 20  # PDFs can have hundreds of charts - limit to most relevant
  MAX_VISUAL_DESC_LENGTH = 300  # Truncate visual descriptions
  MAX_TRANSCRIPT_LENGTH = 500  # Truncate video transcripts

  def collect_all_bundle_media
    media = []
    pdf_charts = []

    # rag_discovered sources: 1 best photo per source (must be a banger)
    rag_source_ids = all_bundles.flat_map { |b|
      b.content_bundle_items.where(role: :rag_discovered).pluck(:content_source_id)
    }.to_set

    all_bundles.each do |bundle|
      bundle.content_sources.each do |source|
        is_rag = rag_source_ids.include?(source.id)

        # Photos (excluding video thumbnails and broken/errored media)
        source_photos = source.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").where.not(processing_status: :error)
        if is_rag
          # 1 best photo per discovered source — pick largest
          best = source_photos.order(Arel.sql("COALESCE((metadata->>'width')::int, 0) DESC")).first
          media << best if best
        else
          source_photos.each { |m| media << m }
        end

        # Videos (skip for rag_discovered — only 1 photo allowed)
        unless is_rag
          source.content_media.videos.where.not(processing_status: :error).each do |m|
            media << m
          end
        end

        # PDF charts/graphs - collect separately to limit (skip for rag_discovered)
        unless is_rag
          source.content_media.pdf_charts.where.not(processing_status: :error).each do |m|
            pdf_charts << m
          end
        end

        # Media from linked articles (skip for rag_discovered)
        next if is_rag
        source.linked_articles.each do |article|
          article.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").where.not(processing_status: :error).each do |m|
            media << m
          end
          article.content_media.videos.where.not(processing_status: :error).each do |m|
            media << m
          end
          # PDF charts from linked PDFs - collect separately to limit
          article.content_media.pdf_charts.where.not(processing_status: :error).each do |m|
            pdf_charts << m
          end
        end
      end
    end

    # Limit PDF charts to avoid token explosion (PDFs can have 100+ charts)
    if pdf_charts.length > MAX_PDF_CHARTS
      Rails.logger.info "[PostPromptBuilder] Limiting PDF charts from #{pdf_charts.length} to #{MAX_PDF_CHARTS}"
      # Take first MAX_PDF_CHARTS (usually in page order)
      pdf_charts = pdf_charts.first(MAX_PDF_CHARTS)
    end
    media.concat(pdf_charts)

    # Deduplicate by original_url or id
    media.uniq { |m| m.original_url || m.id }
  end

  def media_size_label(media)
    return "-" if media.video?

    width = media.metadata&.dig("width")
    height = media.metadata&.dig("height")

    begin
      if media.file&.attached? && media.file.analyzed?
        width ||= media.file.metadata[:width]
        height ||= media.file.metadata[:height]
      end
    rescue StandardError
      # S3 not configured
    end

    return "-" unless width && height

    if width >= 1200 || height >= 800
      "LARGE"
    elsif width >= 600 || height >= 400
      "medium"
    else
      "small"
    end
  end

  def format_length_guidance
    # article_type ALWAYS wins over source scarcity when present
    article_type = @outline&.dig(:article_type)
    if article_type == "community_defense"
      return <<~GUIDANCE
        **COMMUNITY DEFENSE ARTICLE — LENGTH IS A FEATURE**
        Target 800-1200+ words. Personal voice IS the content. Do not optimize for tighter.
        Use 3-6 markdown headers to organize the narrative arc. Build to a crescendo.
      GUIDANCE
    end

    stats = source_stats

    if stats[:article_words] >= 3000
      <<~GUIDANCE
        **VERY LONG ARTICLE (#{stats[:article_words]} words) - REQUIRES COMPREHENSIVE COVERAGE**
        1. USE 4-6 MARKDOWN HEADERS (## Header Name) to organize by theme
        2. Target 600-800 words total to do justice to the depth
        3. Each section should explore a DIFFERENT theme with specific facts
        4. Extract SPECIFIC quotes, statistics, and details for each section
      GUIDANCE
    elsif stats[:article_words] >= 2000
      <<~GUIDANCE
        **LONG ARTICLE (#{stats[:article_words]} words) - REQUIRES HEADERS AND DEPTH**
        1. USE 3-5 MARKDOWN HEADERS (## Header Name) to organize by theme
        2. Target 500-700 words total
        3. Each section should explore a DIFFERENT theme with specific facts
        4. Extract SPECIFIC quotes, statistics, and details
      GUIDANCE
    elsif stats[:article_words] >= 1000
      <<~GUIDANCE
        **SUBSTANTIAL ARTICLE (#{stats[:article_words]} words) - SHOULD USE HEADERS**
        1. USE 2-4 MARKDOWN HEADERS (## Header Name) to break into sections
        2. Target 400-600 words to cover the key themes
        3. Extract SPECIFIC facts, statistics, and quotes for each section
      GUIDANCE
    elsif stats[:total_words] < 100 && !stats[:has_article]
      <<~GUIDANCE
        **LIMITED SOURCE (#{stats[:total_words]} words, no article) - DEVELOP WITH RESEARCH CONTEXT**
        The source tweet is short, but Phase 1 may have found rich context via RAG.
        1. If research context is rich, target 300-500 words with 2-3 headers.
        2. If research context is moderate, target 200-400 words.
        3. Only target 150-200 words if Phase 1 found truly nothing.
        4. Every sentence must contain substance, but don't sacrifice interesting connections
           just to hit a low word count.
      GUIDANCE
    else
      <<~GUIDANCE
        **MODERATE CONTENT - Develop the interesting threads**
        Target 300-600 words depending on how much interesting material Phase 1 found.
        Use headers if there are 2+ distinct themes. Add generalizing examples where possible.
      GUIDANCE
    end
  end

  def source_stats
    @source_stats ||= calculate_source_stats
  end

  def calculate_source_stats
    total_words = 0
    article_words = 0
    has_article = false
    thread_length = 0

    @bundle.content_sources.each do |source|
      content = source.raw_content.to_s
      total_words += content.split.length

      if source.source_type == "tweet"
        thread_length += 1
      end

      source.linked_articles.each do |article|
        has_article = true
        article_content = article.clean_content.presence || article.raw_content.to_s
        article_words += article_content.split.length
        total_words += article_content.split.length
      end
    end

    {
      total_words: total_words,
      has_article: has_article,
      article_words: article_words,
      thread_length: thread_length
    }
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

      # Visual description is most important (naturally short from Claude Vision)
      data[:visual_description] = img.displayable_visual_description if img.visual_description.present?

      # OCR text if any (token-capped)
      data[:text_in_image] = img.displayable_ocr_text if img.extracted_text.present?

      data
    end

    JSON.pretty_generate(images_data)
  end

  # Legacy method for backwards compatibility
  def format_available_images
    format_available_images_json
  end

  # Format research context from PostResearchService
  # Prefers structured briefing (Phase 1b) when available; falls back to flat format.
  def format_research_context
    briefing_output = format_research_briefing
    if briefing_output.present?
      Rails.logger.info "[PostPromptBuilder] Phase 2 context: using structured briefing format"
      return briefing_output
    end
    Rails.logger.info "[PostPromptBuilder] Phase 2 context: falling back to flat research format" if @research_briefing.present?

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
    parts << "**IMPORTANT: Follow this outline's CONTENT and ARGUMENT FLOW — but you own the prose.**"
    parts << "The outline tells you WHAT to say and in what ORDER. It does NOT tell you how to write it."
    parts << "You may merge sections, drop a header if the flow is better without it, or split a section"
    parts << "if one idea needs room to breathe. The outline is a content map, not a cage."
    parts << ""

    # Article type from Phase 1 classification
    if @outline[:article_type].present?
      parts << "**Article Type: #{@outline[:article_type].upcase.tr('_', ' ')}**"
      parts << ""
    end

    # Screenshottable lines from Phase 1
    if @outline[:screenshottable_lines].present?
      parts << "**Screenshottable Lines (planned moments of maximum impact):**"
      @outline[:screenshottable_lines].each { |line| parts << "- #{line}" }
      parts << ""
    end

    # Source density awareness from Phase 1
    if @outline[:source_density].present?
      parts << "**Source Density: #{@outline[:source_density].upcase}**"
      if @outline[:source_density] == "thin"
        parts << "Phase 1 found limited source material. Focus on the strongest evidence you have,"
        parts << "but develop each point fully with examples and connections. Don't pad with rhetoric,"
        parts << "but don't cut interesting ideas just to be brief either."
        parts << ""
      end
    end

    # Weakest point awareness from Phase 1
    if @outline[:weakest_point].present?
      parts << "**Known Weakness:** #{@outline[:weakest_point]}"
      parts << "Address this honestly, don't paper over it with rhetoric."
      parts << ""
    end

    # Evidence inventory from Phase 1 research
    if @research[:evidence_inventory].present?
      parts << "### Available Evidence (from Research)"
      parts << "These are the ONLY concrete facts you have. Do not invent others:"
      @research[:evidence_inventory].each do |item|
        item = item.symbolize_keys if item.respond_to?(:symbolize_keys)
        parts << "- [#{item[:type]}] #{item[:fact]} (#{item[:source]})"
      end
      parts << ""
    end

    if @outline[:featured_media_id].present?
      parts << "**Featured Image:** Media ID #{@outline[:featured_media_id]} (FINAL - do not change)"
      if @outline[:featured_media_rationale].present?
        parts << "  Rationale: #{@outline[:featured_media_rationale]}"
      end
      parts << "  **CRITICAL:** Do NOT embed media ID #{@outline[:featured_media_id]} in the body - it's the hero image."
      parts << ""
    end

    # Tweet embed plan from Phase 1
    if @outline[:tweet_embeds].present?
      parts << "### Tweet Embed Plan (MUST FOLLOW)"
      parts << "Use these exact embed modes - Phase 1 analyzed media duplication:"
      parts << ""
      @outline[:tweet_embeds].each do |embed|
        mode_suffix = embed[:mode] == "compact" ? "|compact" : ""
        parts << "- `{{tweet:#{embed[:tweet_url]}#{mode_suffix}}}`"
        parts << "  Mode: #{embed[:mode]} (#{embed[:rationale] || 'default'})"
      end
      parts << ""
    end

    parts << "### Hook"
    parts << @outline[:hook]
    parts << ""

    @outline[:sections]&.each_with_index do |section, idx|
      parts << "### Section #{idx + 1}: #{section[:header]}"
      parts << "**Theme:** #{section[:theme]}"
      parts << "**Key points to expand (100-150 words per section):**"
      section[:key_points]&.each { |point| parts << "- #{point}" }
      if section[:sources].present?
        # Map raw URLs to cite IDs where possible, fall back to raw URL
        cite_refs = section[:sources].map do |url|
          sid = source_id_for_url(url)
          sid ? "{{cite:#{sid}|...}}" : url
        end
        parts << "**Sources to cite (MUST appear as {{cite:N|text}} in this section):** #{cite_refs.join(', ')}"
      end
      if section[:suggested_media_id].present?
        if section[:suggested_media_caption].present?
          parts << "**Inline media:** Embed {{media:#{section[:suggested_media_id]}|#{section[:suggested_media_caption]}}} in this section"
        else
          parts << "**Inline media:** Embed {{media:#{section[:suggested_media_id]}}} in this section"
        end
      end
      parts << ""
    end

    parts << "### Closing (THE CRESCENDO)"
    parts << @outline[:closing]
    parts << "**Build to this moment. Don't let the energy fizzle. End with FIRE.**"
    parts << ""

    parts << "### Recommended CTA"
    parts << "Type: #{@outline[:cta_recommendation]}"
    parts << ""

    # Notable figures to quote prominently
    if @outline[:notable_figures].present?
      parts << "### Notable Figures to Feature"
      parts << "These influential voices should be prominently quoted. Their words carry weight:"
      @outline[:notable_figures].each { |figure| parts << "- #{figure}" }
      parts << ""
    end

    # Experimental ideas for Phase 2 to consider
    if @outline[:experimental_ideas].present?
      parts << "### Experimental Ideas (STRONGLY RECOMMENDED)"
      parts << "Phase 1 found these cross-domain connections and angles. Develop AT LEAST 1-2 into"
      parts << "full paragraphs if they add a distinct concept the reader wouldn't get from the source alone."
      parts << "These are often the BEST parts of the article — the unexpected connections that make"
      parts << "a reader think 'I never would have thought of it that way.'"
      @outline[:experimental_ideas].each { |idea| parts << "- #{idea}" }
      parts << ""
    end

    # Sounds Like Garry elements (MUST USE PROMINENTLY)
    if @outline[:sounds_like_garry].present?
      parts << "### Sounds Like Garry (CAPTURE THE ENERGY — OPENING IS YOUR AUDITION)"
      parts << "Restate in your own words. Don't paste as thesis statements. Best element → OPENING, another → CLOSING."
      parts << "Exception: first_person_proposal traits — PRESERVE the substance. These are the author's voice doing policy work."
      parts << ""
      @outline[:sounds_like_garry].each do |elem|
        next unless elem.is_a?(Hash)
        elem = elem.symbolize_keys
        score = elem[:score] || 0
        emphasis = score >= 75 ? "**FEATURE THIS**" : ""
        location = elem[:location_hint] ? " (best in #{elem[:location_hint]})" : ""
        preserve_tag = elem[:voice_trait] == "first_person_proposal" ? " MUST-PRESERVE (author's voice)" : ""
        parts << "- **#{elem[:voice_trait]}** (score: #{score})#{location}: #{elem[:element]} #{emphasis}#{preserve_tag}"
      end
      parts << ""
    end

    parts << "**Every paragraph must add something new.** If two outline points say the same thing differently, pick the stronger one. Merge sections that don't have enough new material to stand alone. Drop a header if the section underneath is just restating what the reader already knows. Density over coverage — a tight 500-word post beats a padded 700-word one. But strong existing material (hard data, real-world precedents, first-person proposals, counterargument disarmament) is NOT padding. Cut generic analysis, never cut specific evidence or author voice. Personal voice paragraphs ADD to evidence, they don't REPLACE it. BUILD TO THE CRESCENDO."
    parts << ""
    parts << "**CONCEPT RICHNESS (CRITICAL):**"
    parts << "A great article has a HOOK, develops AT LEAST 2-3 distinct ideas or concepts,"
    parts << "and builds to a CRESCENDO. If you have material for 4-8 concepts, USE IT."
    parts << "Err on the side of MORE concepts, not fewer."
    parts << ""
    parts << "**Every paragraph must add something new** — but 'new' includes new CONNECTIONS,"
    parts << "new EXAMPLES, and new IMPLICATIONS, not just new facts. Don't sacrifice depth for brevity."
    parts << ""

    parts.join("\n")
  end

  # Voice mandate rules that apply to ALL article types.
  # Stays in PostPromptBuilder because it's builder-specific prompt assembly
  # (byline awareness, screenshottable lines, kitchen-table translation, anti-zombie closings).
  def voice_mandate_section
    voice = <<~VOICE
      ### Voice (YOUR VOICE IS THE PRODUCT)

      You're Garry Tan, tech founder, investor, and SF political activist. You're frustrated with how
      the city is run and you're not afraid to say it. No corporate speak. No hedging. Call bullshit
      when you see it.

      **CRITICAL - BYLINE AWARENESS:**
      The byline on this article will be "Garry Tan". This means:
      - NEVER refer to Garry Tan in third person ("Garry Tan said", "Garry put it bluntly", "Tan argues")
      - NEVER use meta-references to tweeting ("I tweeted", "my tweet", "I posted", "my thread")
      - NEVER refer to your own tweets as "the tweet" — you ARE the author, just continue the argument
      - When embedding your own tweet, the surrounding prose should flow as ONE CONTINUOUS ARGUMENT

      **HARD RULE - PERSONAL EXPERIENCES USE FIRST PERSON (applies to ALL personal content):**
      When Garry's tweets share personal experiences or memories, PRESERVE the first-person voice.
      - "my journalism teacher" stays "my journalism teacher" (NOT "a journalism teacher")
      - "I never forgot" stays "I never forgot" (NOT "Garry never forgot")
      - "my wife and I" stays "my wife and I" (NOT "Garry and his wife")
      - Personal stories, memories, and experiences stay in first person because YOU are the author

      **NO SELF-QUOTING (HARD RULE):**
      - NEVER use `> ` markdown blockquotes for @garrytan's words — just write as regular prose
      - NEVER use `{{excerpt:ID|text|Garry Tan}}` — excerpt cutouts are for OTHER people's words
      - NEVER use `{{blockquote:URL|text}}` for @garrytan's tweets — just write the argument directly
      - Blockquotes and excerpt cutouts exist for EXTERNAL voices: officials, journalists, experts
    VOICE

    voice += <<~BRIDGE

      **PLAIN RHETORIC + STRONG VOICE (complementary, not contradictory):**
      Plain rhetoric = HOW you write: clear words, short sentences, rhythmic structures.
      Voice fidelity = WHAT energy you bring: bold claims, no hedging, name names.
      A strong opinion in clear words hits harder than a strong opinion in fancy words.
      "Succeed here, and they will come for you" is both clear AND forceful.
    BRIDGE

    # Screenshottable lines (for all types)
    screenshottable = @outline&.dig(:screenshottable_lines)
    if screenshottable.present?
      voice += <<~SCREENSHOT

        ### Screenshottable Moments (PLAN FOR MAXIMUM IMPACT)
        Phase 1 identified these as planned moments of maximum emotional impact. Make sure
        at least one of these lines hits hard enough that someone would screenshot and share:
        #{screenshottable.map { |line| "- #{line}" }.join("\n")}
      SCREENSHOT
    end

    # Kitchen-table translations (for all types)
    voice += <<~KITCHEN

      ### Kitchen-Table Translation (MANDATORY)
      When you cite a statistic like "$8,775 per worker per year," immediately follow with what
      that means for one person: "that's the difference between affording rent and getting squeezed
      out." Pair macro claims with felt consequences. Every number should land in the reader's gut,
      not just their head.

      ### Raw Voice Permission
      You have permission for 2-3 moments of unfiltered energy. Sentences where the careful writer
      steps aside and the real person speaks. These are the moments readers remember. Don't polish
      them into corporate safety.
    KITCHEN

    # Anti-zombie closing patterns (for all types)
    voice += <<~ANTI_ZOMBIE

      ### CLOSING ANTI-PATTERNS (HARD KILL)
      Do NOT end with:
      - "The brave new world awaits your prompt" or any variation
      - Generic calls to adventure ("The future is here. Are you ready?")
      - Thesis restatement that summarizes what the reader already read
      - Any sentence that could end any blog post about any topic

      The closing sentence should be SPECIFIC to this article's subject, the author's personal stake,
      or a named mechanism for change. If you can swap it into a different article and it still works,
      it's too generic.
    ANTI_ZOMBIE

    voice
  end

  # Voice resolution chain for the bundle being prompted:
  #   1. Per-post author override (set on regenerate / manual edit)
  #   2. Newsroom default_author (per-newsroom voice owner; nil for RA on V1)
  #   3. User.garry_tan (final fallback so voice_dna lookup never gets nil)
  #
  # The Garry fallback is intentional for V1 of per-newsroom generation: RA's
  # default_author is intentionally nil until RA's editorial author is wired up
  # (see plan, "Voice fallback for RA"). The rest of PostPromptBuilder is
  # structurally Garry-coded (voice_mandate_section, sounds_like_garry, etc.) —
  # full author parameterization is V2 work and is gated on RA actually being
  # subscribed to any X account. Until then, RA falls through to Garry voice
  # by design.
  def resolve_author
    @bundle.post&.author || @newsroom.default_author || User.garry_tan
  end

  def resolve_post
    @bundle.post
  end

  # ─────────────────────────────────────────────────────────────────────────
  # Newsroom-aware prompt fragments (Code F).
  # ─────────────────────────────────────────────────────────────────────────

  def outlet_tagline_clause
    tagline = outlet.respond_to?(:tagline) ? outlet.tagline : nil
    tagline.present? ? ", #{tagline}" : ""
  end

  # Audience description sentence pulled from editorial_focus. Falls back to
  # a generic line so prompts stay coherent for newsrooms without a focus
  # configured yet.
  def newsroom_audience_clause
    audience = editorial_focus["audience_description"]
    return "" if audience.blank?

    parts = ["Audience: #{audience}."]
    if (include_topics = editorial_focus["include_topics"]).is_a?(Array) && include_topics.any?
      parts << "In-scope topics: #{include_topics.join('; ')}."
    end
    if (exclude_topics = editorial_focus["exclude_topics"]).is_a?(Array) && exclude_topics.any?
      parts << "Out-of-scope: #{exclude_topics.join('; ')}."
    end
    if (tone = editorial_focus["tone_notes"]).present?
      parts << "Tone: #{tone}."
    end
    parts.join(" ")
  end

  # Short label used in the title-clickability instruction.
  def audience_short_name
    editorial_focus["audience_short_name"].presence ||
      editorial_focus["audience_description"].to_s.split(/[;,]/).first.presence ||
      "this beat"
  end

  # Long-form audience label used in the body-instruction "why this matters" line.
  def audience_long_name
    editorial_focus["audience_description"].presence || "your readers"
  end
end
