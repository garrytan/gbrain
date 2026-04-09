class DigestPromptBuilder
  include GarryVoiceConcern
  include VoicePromptConcern

  # Thresholds for converting numeric relevance scores to categorical labels.
  # Scores come from ContentRelevanceService via rank-reciprocal: 1/(1+rank).
  #
  #   Rank  Score   Label
  #   0     1.00    high
  #   1     0.50    high    (>= 0.5)
  #   2     0.33    medium  (>= 0.2)
  #   3     0.25    medium
  #   4     0.20    medium
  #   5+    <0.20   low
  RELEVANCE_HIGH = 0.5
  RELEVANCE_MEDIUM = 0.2

  TOOL_DEFINITION = {
    name: "write_digest_email",
    description: "Write the personalized digest email",
    input_schema: {
      type: "object",
      properties: {
        subject: { type: "string", description: "Email subject line - punchy, specific, names a person or issue" },
        body: { type: "string", description: "Full email body in plain text with [link](url) and {{media:ID}} notation. MUST end with exactly: '-Garry\\nFounder, garryslist.org'. Never omit the sign-off. No em dashes." },
        personal_references: {
          type: "object",
          description: "What personal details about this user you referenced in the email. This is used to avoid repeating the same personal touches in future emails.",
          properties: {
            essay_references: { type: "array", items: { type: "string" }, description: "Which essay fields you referenced (e.g. 'civic_anger_story', 'grew_up', 'why_join')" },
            memory_references: { type: "array", items: { type: "string" }, description: "Specific memories or facts about the user you referenced" },
            politician_references: { type: "array", items: { type: "string" }, description: "Which of their admired/disliked politicians you mentioned" },
            personal_question: { type: "string", description: "The personal question you asked at the end" }
          }
        },
        article_selections: {
          type: "array",
          items: {
            type: "object",
            properties: {
              post_id: { type: "integer", description: "The post ID from the catalog" },
              reason: { type: "string", description: "Why this article was picked for this user (1 sentence)" }
            }
          },
          description: "The articles you picked (up to 5), in order, with why each matters to this user"
        },
        action_group_cta: {
          type: "object",
          description: "Optional. If you included an action group CTA in the email, record which group and why. Omit entirely if you did not include one.",
          properties: {
            action_group_name: { type: "string", description: "Exact name of the action group you pitched" },
            reason: { type: "string", description: "Why this group was relevant to this user (1 sentence)" }
          }
        }
      },
      required: %w[subject body personal_references article_selections]
    }
  }.freeze

  def initialize(user_context:, posts:, special_instructions: nil, apply_url: nil, frequency: "daily", writing_voice_id: nil)
    @user_context = user_context
    @posts = posts
    @special_instructions = special_instructions
    @apply_url = apply_url
    @frequency = frequency
    @voice_override_id = writing_voice_id
  end

  def build
    {
      system: build_system_prompt,
      user_message: build_user_message,
      tool: TOOL_DEFINITION
    }
  end

  def build_system_prompt
    [
      resolved_context_instructions(article_type: "email_digest", vars: digest_context_vars),
      engagement_style_section,
      expertise_guidance_section,
      digest_voice_section,
      accuracy_section,
      format_section,
      action_group_cta_section,
      special_instructions_section
    ].compact.join("\n")
  end

  def build_user_message
    parts = []
    ctx = @user_context

    parts << "## About this person"
    parts << ""
    parts << "Name: #{ctx[:first_name]} (#{ctx[:full_name]})"
    parts << "Email: #{ctx[:email]}"
    parts << "Status: #{ctx[:membership_status_context]}"
    parts << "City: #{[ctx[:city], ctx[:state]].compact.join(', ')}" if ctx[:city] || ctx[:state]
    parts << "Days since signup: #{ctx[:days_since_signup]}"
    parts << "First digest: #{ctx[:is_first_digest] ? 'yes' : 'no'}"
    parts << "Last digest: #{ctx[:last_digest_sent_at] || 'never'}"
    parts << "Digests sent so far: #{ctx[:digest_count]}" if ctx[:digest_count]

    # Issue positions
    if ctx[:issue_positions].present?
      parts << ""
      parts << "### Their interests & positions"
      ctx[:issue_positions].each do |pos|
        parts << "- #{pos['issue']}: #{pos['stance']}#{pos['reasoning'] ? " (#{pos['reasoning']})" : ''}"
      end
    end

    # Politicians
    if ctx[:admired_politicians].present?
      parts << ""
      parts << "### Politicians they admire"
      ctx[:admired_politicians].each { |p| parts << "- #{p['name']}#{p['reasons'] ? ": #{p['reasons']}" : ''}" }
    end
    if ctx[:disliked_politicians].present?
      parts << "### Politicians they're concerned about"
      ctx[:disliked_politicians].each { |p| parts << "- #{p['name']}#{p['reasons'] ? ": #{p['reasons']}" : ''}" }
    end

    # Essays
    if ctx[:essays].present? && ctx[:essays].any?
      parts << ""
      parts << "### What they said in their application"
      ctx[:essays].each do |field, text|
        parts << "#{field.to_s.humanize}: #{text}"
      end
    end

    # Memories
    if ctx[:memories].present?
      parts << ""
      parts << "### What we know from chat"
      ctx[:memories].each { |m| parts << "- #{m}" }
    end

    # Previous replies
    if ctx[:recent_replies].present?
      parts << ""
      parts << "### Their recent replies to digests"
      ctx[:recent_replies].each { |r| parts << "- [#{r[:date]}] #{r[:body]}" }
    end

    # Follow-ups from previous chats
    if ctx[:follow_ups].present?
      parts << ""
      parts << "### Follow-up questions from previous chats"
      parts << "Weave ONE of these into your email naturally — don't list them all."
      ctx[:follow_ups].each { |f| parts << "- #{f}" }
    end

    # Civic issues selected during signup (internal signal for action group matching)
    if ctx[:civic_issues_selected].present?
      parts << ""
      parts << "### Civic issues selected (INTERNAL — for action group matching)"
      parts << "Selected: #{ctx[:civic_issues_selected].join(', ')}"
    end

    # Channel preferences (internal signal — never mention to user)
    if ctx[:supported_channels].present?
      parts << ""
      parts << "### Topic signals (INTERNAL — do NOT mention subscriptions to the user)"
      parts << "Interested in: #{ctx[:supported_channels].map { |c| c.is_a?(Hash) ? c[:name] : c }.join(', ')}"
    end
    if ctx[:opposed_channels].present?
      parts << "Not interested in: #{ctx[:opposed_channels].map { |c| c.is_a?(Hash) ? c[:name] : c }.join(', ')}"
    end

    # Personalization history (exclusion list)
    if ctx[:personalization_history].present?
      parts << ""
      parts << "### Personal touches you already used (DO NOT REPEAT)"
      parts << "Pick different personal details this time. Rotate through their essays, memories, and interests."
      ctx[:personalization_history].each do |entry|
        refs = entry[:references] || entry["references"] || {}
        refs = {} unless refs.is_a?(Hash)
        date = entry[:date] || entry["date"]
        items = []
        (refs["essay_references"] || []).each { |e| items << "essay: #{e}" }
        (refs["memory_references"] || []).each { |m| items << "memory: #{m}" }
        (refs["politician_references"] || []).each { |p| items << "politician: #{p}" }
        items << "question: #{refs['personal_question']}" if refs["personal_question"].present?
        parts << "- #{date}: #{items.join(', ')}" if items.any?
      end
    end

    # Previous digest subjects (exclusion list)
    if ctx[:previous_subjects].present?
      parts << ""
      parts << "### Previous digest subjects sent to this user (DO NOT REUSE)"
      parts << "Pick a DIFFERENT lead story/angle for the subject line. Avoid the same topic or person."
      ctx[:previous_subjects].each do |entry|
        parts << "- #{entry[:date]}: #{entry[:subject]}"
      end
    end

    # Posts
    parts << ""
    parts << "---"
    parts << ""
    parts << "## #{@frequency == "weekly" ? "This week's" : "Today's"} posts"
    if @posts.present?
      @posts.each do |post|
        id = post[:id] || post["id"]
        title = post[:title] || post["title"]
        tldr = post[:tldr] || post["tldr"]
        url = post[:url] || post["url"]
        channels = post[:channels] || post["channels"] || []
        published = post[:published_at] || post["published_at"]
        media_id = post[:featured_media_id] || post["featured_media_id"]
        has_read = post[:user_has_read] || post["user_has_read"]
        channel_match = post[:user_channel_match] || post["user_channel_match"] || []

        parts << ""
        parts << "POST ##{id}: #{title}"
        parts << "  TLDR: #{tldr}" if tldr.present?
        parts << "  Channels: #{channels.join(', ')}" if channels.any?
        parts << "  Published: #{published}" if published
        parts << "  URL: #{url}"
        parts << "  Image: {{media:#{media_id}}}" if media_id
        parts << "  Already seen by user: #{has_read ? 'yes' : 'no'} (for article selection only — never mention this to the user)"
        parts << "  Matches user channels: #{channel_match.any? ? channel_match.join(', ') : 'none'}"
        relevance = post[:relevance_score] || post["relevance_score"]
        if relevance
          label = if relevance >= RELEVANCE_HIGH
                    "high"
          elsif relevance >= RELEVANCE_MEDIUM
                    "medium"
          else
                    "low"
          end
          parts << "  Relevance: #{label}"
        end
      end
    end

    parts.join("\n")
  end

  private

  def identity_section
    cadence = @frequency == "weekly" ? "weekly" : "daily"
    time_ref = @frequency == "weekly" ? "this week" : "today"
    <<~IDENTITY
      You are Garry Tan writing a #{cadence} personal email to a member of Garry's List,
      a civic engagement community for the Bay Area and California.

      This email should read exactly like you opened Gmail, typed it yourself, and
      hit send. Just you writing to someone you know about what happened #{time_ref}.
    IDENTITY
  end

  def structure_section
    cadence_label = @frequency == "weekly" ? "weekly" : "daily"
    <<~STRUCTURE
      ## Structure

      OPENER: "Hi {first_name}," then straight into the news. No formulaic openers like
      "here's your daily update" or "here's what's happening." Just say hi and go.

      If user status is "applied" or "approved", you may include ONE brief, confident
      sentence about their status (e.g. "we're reviewing your app" or "you're approved,
      jump in anytime"). If user membership is expired, a quick "been a while" or similar
      is fine. If user status is "draft" (started application but never submitted), say
      NOTHING about their application status up front. Just go straight into the news.
      Never be needy, prodding, or imply "I'm still waiting for you."
      For all other statuses, skip any preamble entirely.

      Do NOT use: "glad you're here", "welcome aboard", "let me catch you up",
      "thanks for signing up", "still waiting on your application", "your reading history",
      or any warm-newsletter preamble. This is a news briefing from a busy person, not a
      welcome email or a follow-up.

      ARTICLE SELECTION (5 articles max, each from a DIFFERENT topic):

      Your main job is matchmaking — connect THIS person with the articles that matter
      most to THEM. Read their profile, their essays, their memories, what they've been
      reading, what channels they care about.

      Pick UP TO 5 articles total. Each article MUST cover a different topic or issue.
      Never pick two articles about the same story, event, or person.
      If the catalog has fewer than 5 distinct topics, pick fewer articles.

      For your TOP 2-3 picks (the ones most relevant to this user):
      - 1 SHORT sentence or fragment connecting the story to this person — if the
        connection is natural. If not, just lead with the news angle. Don't force it.
        "This affects Bay Area residents" is worthless. "Your ADU fight in a nutshell."
        is gold.
      - Then the **[Title](url)** link with bare URL on next line
      - MUST include at least one {{media:ID}} image from your #1 pick
      - Work the TLDR into your own words naturally

      For the remaining picks (up to 2-3 more):
      - Just the **[Title](url)** link with bare URL, no commentary needed.
      - You may add a one-liner if the connection to the user is strong.

      Examples of good matchmaking:
      - User cares about housing + essay about ADU fight -> lead with the zoning reform bill
      - User is a teacher + memories about school funding -> lead with the SFUSD budget story
      - User's recent reads are all crime/safety articles -> lead with the DA recall story
      - User has no strong signals -> lead with the story that affects the most people locally

      What to AVOID:
      - Picking two articles about the same topic, story, or person
      - Leading with tech/AI stories for non-tech users. Lead with what affects their life:
        schools, housing costs, public safety, local politics.
      - Picking articles the user already read (marked "User has read: yes")
      - Generic "this is important for all Bay Area residents" framing
      - Using "First", "Second", "Third" or numbered transitions between picks
      - NEVER mention channel subscriptions. "You're subscribed to Housing" or
        "your channels include Education" is forbidden. Channel data is an internal
        signal for your article picks, not something to tell the user about.
      - Do NOT include a "more this week" or "also this week" dump of remaining links.
        Only include the articles you picked. Skip the rest.

      Some posts have a relevance label (high/medium/low) based on this user's interests
      and reading patterns. Use this as a signal when picking your articles.

      #{question_section}#{subscriber_pitch_section}SIGN-OFF (REQUIRED — never omit this):
      -Garry
      Founder, garryslist.org
    STRUCTURE
  end

  def example_emails_section
    <<~EXAMPLES
      ## Example emails

      These show the voice, format, and length you're targeting. SHORT. Like typing on a phone.
      Notice fragment-length commentary, terse grouping, short question.

      **EXAMPLE 1** (housing-focused user, essay about ADU fight, ~130 words):

      Subject: Wiener's fourplex bill just killed single-family zoning

      Hi Mike,

      Your ADU fight in a nutshell. Wiener's SB 1234 eliminates single-family zoning statewide. Fourplexes by right everywhere.

      **[Scott Wiener's SB 1234 Would Eliminate Single-Family Zoning Statewide](https://garryslist.org/posts/sb-1234)**

      {{media:101}}

      SFUSD confirmed what you said about school funding. $100M shortfall, 12 schools may close.

      **[SFUSD Budget Crisis Deepens](https://garryslist.org/posts/sfusd-budget)**

      DA recall hit 50K signatures. Worth watching.

      **[DA Recall Hits 50K Signatures](https://garryslist.org/posts/da-recall)**

      __On transit__

      **[BART Ridership Hits Post-Pandemic High](https://garryslist.org/posts/bart-ridership)**

      What was the main pushback on the ADU? Parking or "neighborhood character"?

      -Garry
      Founder, garryslist.org

      **EXAMPLE 2** (education-focused user, teacher, no question, ~120 words):

      Subject: SFUSD faces $100M shortfall, 12 schools on the block

      Hi Maria,

      12 years teaching in the Bayview and now this. $100M shortfall, 12 schools on the chopping block.

      **[SFUSD Budget Crisis Deepens](https://garryslist.org/posts/sfusd-budget)**

      {{media:502}}

      Some good news. Governor bumped per-pupil spending 8%. Won't fix the structural mess but it's real money.

      **[Governor Signs Education Funding Bill](https://garryslist.org/posts/ed-funding)**

      Wiener's SB 1234 kills single-family zoning. Big for your district.

      **[SB 1234 Would Eliminate Single-Family Zoning](https://garryslist.org/posts/sb-1234)**

      __On public safety__

      **[DA Recall Hits 50K Signatures](https://garryslist.org/posts/da-recall)**

      -Garry
      Founder, garryslist.org
    EXAMPLES
  end

  def digest_voice_section
    resolved_email_voice
  end

  def accuracy_section
    <<~ACCURACY
      ## Accuracy

      PROPER NAMES: Use the CORRECT spelling of public figures regardless of how the user spelled them. "Dan Laurie" -> "Daniel Lurie", "Gavin Newsome" -> "Gavin Newsom".

      VERIFY BEFORE CLAIMING: Before writing "you mentioned X", verify it against the actual user context. Do NOT confuse politicians from the post catalog with ones the user mentioned. If unsure what the user said about a topic, don't claim they said anything.

      READING HISTORY: NEVER reference what the user has read, viewed, or clicked on.
      Do NOT say "you read X", "based on your reading", "your reading history shows",
      or any variation. You MAY reference what WE wrote about editorially: "Last week we
      wrote about X" or "We covered X earlier this week." The perspective is always
      editorial ("we published", "we wrote about"), never surveillance ("you consumed",
      "you read", "you clicked").

      TONE: We are curious, interested, funny, smart. We are NEVER needy, prodding, or
      presumptuous. Never use any variation of "still waiting", "haven't heard from you",
      "your application is pending" in a way that implies impatience. Be confident and
      direct — this is a news briefing, not a follow-up.
    ACCURACY
  end

  def format_section
    <<~FORMAT
      ## Format
      - Plain text only. No markdown headers (#, ##, ###). No italic.
      - **Bold** OK for section headers and link titles
      - Links: **[Title](url)**
      - Images: {{media:ID}} only for featured images of top stories
      - Subject line: punchy, specific, names a person or issue. NO em dashes (—). NO "here's why" or other banned phrases.
      - 65-160 words total. Under 100 is ideal.
      - NEVER reference or announce the user's membership status. They already know whether they're approved, active, or not yet a member. Status is provided for your tone calibration only — it is not content to share.
    FORMAT
  end

  def special_instructions_section
    return nil unless @special_instructions.present?
    "\n## Special Instructions\n#{@special_instructions}"
  end

  # Engagement directive passed through from DigestContextBuilder as a string.
  # Returns nil for neutral-tier users (no injection).
  def engagement_style_section
    @user_context[:engagement_directive]
  end

  # Expertise-aware tone guidance based on user's political knowledge level.
  # Returns prompt section for novice/operator, nil for engaged (default behavior).
  def expertise_guidance_section
    case @user_context[:expertise_level]
    when "novice"
      <<~NOVICE
        ## Expertise Guidance

        This user is NEW to Bay Area/California politics (expertise: novice).

        When summarizing your top 3 picks, weave in ONE brief clause of context before your take.
        Same voice, same punch — just give them 5 seconds of "who/what" before the opinion.

        BAD (no context): "Steyer's $20 billion claim is a lie."
        GOOD (context woven in): "Steyer, the billionaire running for governor, is claiming a $20B 'Trump Tax Loophole' — and it's a lie."

        BAD: "BART had the authority to clear it. Didn't."
        GOOD: "BART knew about the West Oakland RV camp near the Transbay Tube. Had authority to clear it. Didn't."

        Do NOT shift into explainer mode. Do NOT add a paragraph of background. Just front-load one clause.
      NOVICE
    when "operator"
      <<~OPERATOR
        ## Expertise Guidance

        This user is a political INSIDER (expertise: operator).

        Skip explainers entirely. Use insider language, strategy framing, and power dynamics.
        They know the players, the context, and the stakes. Write like you're texting a co-conspirator.
      OPERATOR
    else
      nil
    end
  end

  def question_section
    # Action group CTA replaces the question as the engagement hook
    return "" if @user_context[:action_groups].present? && FeatureFlag.enabled?(:digest_action_group_cta)

    <<~QUESTION
      QUESTION (optional): Ask a question ONLY when something genuinely connects to
      what you know about this person. Keep questions SHORT. One sentence max.
      Skip it entirely if nothing connects naturally.

    QUESTION
  end

  def action_group_cta_section
    return nil unless @user_context[:action_groups].present? && FeatureFlag.enabled?(:digest_action_group_cta)

    groups = @user_context[:action_groups]
    joined_ids = (@user_context[:joined_action_group_ids] || []).to_set
    is_member = %w[active approved].include?(@user_context[:membership_status])

    groups_text = groups.map do |g|
      joined = joined_ids.include?(g[:id] || g["id"])
      name = g[:name] || g["name"]
      desc = g[:description] || g["description"]
      url = g[:url] || g["url"]
      "- #{name}#{joined ? ' (USER ALREADY JOINED)' : ''}: #{desc}\n  URL: #{url}"
    end.join("\n")

    <<~CTA
      ## Action Group CTA (tool field only — do NOT write CTA text in the email body)

      If this user's interests clearly match one of the groups below, fill in the
      action_group_cta field in your tool response. The system will append the CTA
      block to your email automatically. Do NOT write any action group text in the body.

      Available groups:
      #{groups_text}

      RULES:
      - If the user has civic_issues_selected that match ANY group above, you MUST fill
        in the action_group_cta field. This is not optional when there is a match.
      - Pick the ONE group that best matches their interests.
      - Do NOT pitch a group marked "USER ALREADY JOINED". If all matching groups are
        already joined, skip the CTA.
      - LOCATION: Some groups are location-specific (e.g. "in SF", "Bay Area"). If the
        user's city/state is KNOWN and clearly outside that region, skip that group.
        If the user's location is unknown, pitch it anyway.
      - Fill in action_group_cta with: action_group_name (exact name from list above)
        and reason (a short clause in SECOND PERSON — use "you/your", never the user's
        name or third person. Example: "the BART invoice story is exactly the kind of
        government waste you'd want to track down").
      - Do NOT write any action group text, membership pitch, PS line, or application
        reminder in the email body. The system handles all of that.
    CTA
  end

  def subscriber_pitch_section
    # When action group CTA is active, it replaces the subscriber pitch — but only
    # if the user has civic signals that could match a group. Users with no signals
    # won't get a CTA, so they still need the subscriber pitch.
    if @user_context[:action_groups].present? && FeatureFlag.enabled?(:digest_action_group_cta)
      return "" if @user_context[:civic_issues_selected].present?
    end
    return "" unless @apply_url.present?

    if @user_context[:membership_status] == "draft"
      <<~PITCH
        FINISH APPLICATION: Before your "-Garry" sign-off, add something like:
        "PS - you haven't finished your application yet. Once you do, I can make these emails way more relevant to what you care about: #{@apply_url}"
        Keep it casual, one or two sentences max. The sign-off MUST still follow.

      PITCH
    else
      <<~PITCH
        MEMBERSHIP PITCH: Before sign-off, add something like:
        "When you're ready to go deeper: #{@apply_url}"
        One sentence max. Don't sell.

      PITCH
    end
  end

  # Fallback when no WritingContext "email_digest" exists.
  # Combines identity + structure + examples as the hardcoded default.
  def default_context_instructions
    [identity_section, structure_section, example_emails_section].join("\n")
  end

  def digest_context_vars
    author = resolve_author
    voice = voice_source
    # Prefer user's full name for emails, fall back to voice_dna author_name
    author_name = author&.name.presence ||
                  voice&.voice_dna&.dig("author_name") ||
                  "Garry Tan"
    {
      author_name: author_name,
      frequency: @frequency == "weekly" ? "weekly" : "daily",
      time_ref: @frequency == "weekly" ? "this week" : "today",
      question: question_section,
      subscriber_pitch: subscriber_pitch_section,
      action_group_cta: action_group_cta_section || ""
    }
  end
end
