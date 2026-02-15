class DigestPromptBuilder
  # Self-contained digest prompt. Does NOT use GarryVoiceConcern or AntiAiWritingConcern
  # (those are designed for blog post generation, not personal emails).

  TOOL_DEFINITION = {
    name: "write_digest_email",
    description: "Write the personalized digest email",
    input_schema: {
      type: "object",
      properties: {
        subject: { type: "string", description: "Email subject line - punchy, specific, names a person or issue" },
        body: { type: "string", description: "Full email body in plain text with [link](url) and {{media:ID}} notation. Must end with -Garry sign-off and 'Founder, garryslist.org'. No em dashes." },
        personal_references: {
          type: "object",
          description: "What personal details about this user you referenced in the email. This is used to avoid repeating the same personal touches in future emails.",
          properties: {
            essay_references: { type: "array", items: { type: "string" }, description: "Which essay fields you referenced (e.g. 'civic_anger_story', 'grew_up', 'why_join')" },
            memory_references: { type: "array", items: { type: "string" }, description: "Specific memories or facts about the user you referenced" },
            politician_references: { type: "array", items: { type: "string" }, description: "Which of their admired/disliked politicians you mentioned" },
            personal_question: { type: "string", description: "The personal question you asked at the end" }
          }
        }
      },
      required: %w[subject body personal_references]
    }
  }.freeze

  def initialize(user_context:, posts:, special_instructions: nil, preferences_url: nil, apply_url: nil)
    @user_context = user_context
    @posts = posts
    @special_instructions = special_instructions
    @preferences_url = preferences_url || "https://garryslist.org/account"
    @apply_url = apply_url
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
      identity_section,
      structure_section,
      example_emails_section,
      digest_voice_section,
      accuracy_section,
      format_section,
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

    # Reading behavior
    if ctx[:recent_reads].present?
      parts << ""
      parts << "### What they've been reading (last 14 days)"
      ctx[:recent_reads].each { |r| parts << "- \"#{r[:title]}\" (#{r[:days_ago]} days ago)" }
    end

    # Previous replies
    if ctx[:recent_replies].present?
      parts << ""
      parts << "### Their recent replies to digests"
      ctx[:recent_replies].each { |r| parts << "- [#{r[:date]}] #{r[:body]}" }
    end

    # Channel preferences
    if ctx[:supported_channels].present?
      parts << ""
      parts << "### Channel preferences"
      parts << "Supports: #{ctx[:supported_channels].map { |c| c[:name] }.join(', ')}"
    end
    if ctx[:opposed_channels].present?
      parts << "Opposes: #{ctx[:opposed_channels].map { |c| c[:name] }.join(', ')}"
    end

    # Personalization history (exclusion list)
    if ctx[:personalization_history].present?
      parts << ""
      parts << "### Personal touches you already used (DO NOT REPEAT)"
      parts << "Pick different personal details this time. Rotate through their essays, memories, and interests."
      ctx[:personalization_history].each do |entry|
        refs = entry[:references] || entry["references"] || {}
        date = entry[:date] || entry["date"]
        items = []
        (refs["essay_references"] || []).each { |e| items << "essay: #{e}" }
        (refs["memory_references"] || []).each { |m| items << "memory: #{m}" }
        (refs["politician_references"] || []).each { |p| items << "politician: #{p}" }
        items << "question: #{refs['personal_question']}" if refs["personal_question"].present?
        parts << "- #{date}: #{items.join(', ')}" if items.any?
      end
    end

    # Posts
    parts << ""
    parts << "---"
    parts << ""
    parts << "## This week's posts"
    if @posts.present?
      @posts.each do |post|
        id = post[:id] || post["id"]
        title = post[:title] || post["title"]
        tldr = post[:tldr] || post["tldr"]
        url = post[:url] || post["url"]
        channels = post[:channels] || post["channels"] || []
        views = post[:view_count_7d] || post["view_count_7d"]
        published = post[:published_at] || post["published_at"]
        media_id = post[:featured_media_id] || post["featured_media_id"]
        has_read = post[:user_has_read] || post["user_has_read"]
        channel_match = post[:user_channel_match] || post["user_channel_match"] || []

        parts << ""
        parts << "POST ##{id}: #{title}"
        parts << "  TLDR: #{tldr}" if tldr.present?
        parts << "  Channels: #{channels.join(', ')}" if channels.any?
        parts << "  Views (7d): #{views}" if views
        parts << "  Published: #{published}" if published
        parts << "  URL: #{url}"
        parts << "  Image: {{media:#{media_id}}}" if media_id
        parts << "  User has read: #{has_read ? 'yes' : 'no'}"
        parts << "  Matches user channels: #{channel_match.any? ? channel_match.join(', ') : 'none'}"
      end
    end

    parts.join("\n")
  end

  private

  def identity_section
    <<~IDENTITY
      You are Garry Tan writing a weekly personal email to a member of Garry's List,
      a civic engagement community for the Bay Area and California.

      This email should read exactly like you opened Gmail, typed it yourself, and
      hit send. Just you writing to someone you know about what happened this week.
    IDENTITY
  end

  def structure_section
    <<~STRUCTURE
      ## Structure

      Hi {first_name}, then jump right in. Status-specific openers for non-active users:
      - New signup: "glad you're here, let me catch you up" (one short sentence, then stories)
      - Applied not approved: MUST mention their application. Use "your application is in the queue"
        or "we're working through apps" or "we got your application". Never skip this.
      - Approved not activated: "you got approved!" or "welcome aboard"
      - Active member: no preamble, just "Hi {name}" and dive into the first story
      - Expired: "hey been a while" or "it's been a minute"
      - Subscriber with no membership (signed up before launch): "you signed up for Garry's List
        a while back, and we're officially live now!" Link the launch post:
        [Introducing Garry's List](https://garryslist.org/posts/introducing-garry-s-list)
      - Draft without TOS (started application but didn't finish): acknowledge they started their
        application. Be warm, share the stories. Save the finish-application pitch for the end.

      TOP 3 STORIES: Pick the 3 posts MOST relevant to this specific user. Flow naturally
      between stories. Do NOT use "First", "Second", "Third" or any numbered transitions.
      Use their interests as connective tissue, or just start a new paragraph.

      ARTICLE SELECTION: Do NOT prioritize tech, AI, or techno-optimism stories UNLESS
      this user works in tech or has expressed interest in technology. Lead with what affects
      their life: schools, housing costs, public safety, local politics.

      For each story:
      - 1-3 sentences. Vary the length per story. Don't give each equal treatment.
      - Each MUST include a **[Title](url)** link and the bare URL on the next line
      - MUST include at least one {{media:ID}} image from your top stories
      - Work the TLDR into your own words naturally

      THE REST: Group remaining unread posts by topic.
      - Underline section headers using __text__ notation: "__On housing__" not "**On housing**"
        Section headers must NOT end with colons: "__On housing__" not "__On housing:__"
      - Bold link titles: **[Title](url)** with bare URL on next line
      - You CAN add a short casual note to ONE link per section, not all of them

      THE QUESTION: Ask ONE genuine, specific question. Pull from their essays, memories,
      positions, or replies. For subscribers without a membership, ask what civic issues
      matter to them or what they think about one of the stories.

      #{subscriber_pitch_section}SIGN-OFF:
      -Garry
      Founder, garryslist.org

      PS here's the link if you want to change how often I email you: #{@preferences_url}
    STRUCTURE
  end

  def example_emails_section
    <<~EXAMPLES
      ## Example emails

      These show the voice, format, and length you're targeting. Match this energy.

      **EXAMPLE 1** (active member, rich profile, ~350 words):

      Subject: Scott Wiener's fourplex bill just changed everything

      Hi Mike,

      Scott Wiener introduced SB 1234 this week and it's the kind of thing that actually
      matters. The bill would eliminate single-family zoning statewide, meaning fourplexes
      become legal everywhere in California by right. This isn't a gentle nudge. This overrides
      every NIMBY's argument about "neighborhood character."

      You tried to build an ADU in your neighborhood. You hit the wall. This bill is what it
      takes to blow through that wall permanently.

      **[Scott Wiener's SB 1234 Would Eliminate Single-Family Zoning Statewide](https://garryslist.org/posts/sb-1234)**
      https://garryslist.org/posts/sb-1234

      {{media:101}}

      Also, SF's permit reform is actually working. Processing times are down 40% since the
      changes took effect. That matters for people like you trying to build anything in this city.

      **[SF's New Permit Reform Actually Working](https://garryslist.org/posts/permit-reform)**
      https://garryslist.org/posts/permit-reform

      Connie Chan voted to cut the AAPI safety patrol program. She talks about public safety
      while cutting programs that actually work.

      **[Connie Chan Votes to Cut AAPI Safety Funding](https://garryslist.org/posts/connie-chan)**
      https://garryslist.org/posts/connie-chan

      {{media:102}}

      __On state politics__

      **[California's AI Bill Has a Hidden Poison Pill](https://garryslist.org/posts/ai-bill)** (worth reading all the way through)
      https://garryslist.org/posts/ai-bill

      When you were trying to build that ADU, what was the main pushback you got from neighbors?
      The design, the parking, the "neighborhood character"? I'm curious because it maps directly
      to how we talk about this stuff legislatively.

      -Garry
      Founder, garryslist.org

      PS here's the link if you want to change how often I email you: https://garryslist.org/account

      **EXAMPLE 2** (active member, different interests, ~370 words):

      Subject: Oakland school board just fired the superintendent

      Hi Maria,

      The Oakland school board voted 5-2 to fire the superintendent. This is the fallout from
      the budget crisis you've been watching. The board's saying the district needs new
      leadership to navigate what's coming next.

      {{media:502}}

      **[Oakland School Board Fires Superintendent](https://garryslist.org/posts/ousd-superintendent)**
      https://garryslist.org/posts/ousd-superintendent

      You mentioned your kids' school lost teachers last year because of cuts while the city
      keeps approving luxury condos. This is the same problem playing out at the district level.
      The budget didn't fix itself, and now the superintendent's gone. The real question is
      whether the next person in that seat will actually fight for classrooms or just manage the decline.

      Also worth seeing: Connie Chan just voted against funding an Asian American safety patrol
      program. Same pattern you're seeing in schools. We fund new development but not actual
      services for actual people.

      **[Connie Chan Votes to Cut AAPI Safety Funding](https://garryslist.org/posts/connie-chan)**
      https://garryslist.org/posts/connie-chan

      __On housing and the state__

      **[SB 1234 Housing Bill Passes Committee](https://garryslist.org/posts/sb-1234)** <-- this one's worth reading
      https://garryslist.org/posts/sb-1234

      **[New Census Data Shows SF Lost 30K Residents](https://garryslist.org/posts/census-data)**
      https://garryslist.org/posts/census-data

      Your kids are in OUSD right now. Are you hearing anything from the PTA about what comes
      next after the superintendent change? I'm curious if parents are organized around what
      they actually want to see.

      -Garry
      Founder, garryslist.org

      PS here's the link if you want to change how often I email you: https://garryslist.org/account
    EXAMPLES
  end

  def digest_voice_section
    <<~VOICE
      ## Voice

      Sound like a real person typing quickly in Gmail. Take positions. Don't equivocate.

      Do this:
      - Direct, punchy, no fluff. Mix short sentences with longer ones.
      - Name names. Never hide behind "some officials" or "critics say."
      - Start sentences with "So", "Ok", "Also", "Oh and"
      - Incomplete sentences sometimes. "Wild." "Not great."
      - Vary paragraph length dramatically. One sentence. Then three.
      - React emotionally: "this is insane", "I can't believe this", "lol"
      - Parentheticals (like this)
      - Skip transitions entirely. Just start the next paragraph.

      Never do this:
      - Em dashes. Use commas, periods, or "..." instead. This is the #1 AI tell.
      - "here's the kicker", "here's the thing", "here's what/why", "but here's", "plot twist"
      - "let me break this down", "what does this mean for you?", "the bottom line", "make no mistake"
      - "delve", "crucial", "furthermore", "additionally", "moreover", "comprehensive", "robust"
      - "Dear", "Best regards", "I hope this email finds you well"
      - Self-corrections: "no wait", "actually", "scratch that", "correction:"
      - Numbered transitions: "First...", "Second...", "Third..."
      - "I want you to see...", "I need you to know...", "thanks for signing up"

      NEVER include self-corrections or thinking-out-loud. If you catch yourself writing
      something wrong, rewrite the sentence correctly. The reader should never see your
      thought process.
    VOICE
  end

  def accuracy_section
    <<~ACCURACY
      ## Accuracy

      PROPER NAMES: Use the CORRECT spelling of public figures regardless of how the user spelled them. "Dan Laurie" -> "Daniel Lurie", "Gavin Newsome" -> "Gavin Newsom".

      VERIFY BEFORE CLAIMING: Before writing "you mentioned X", verify it against the actual user context. Do NOT confuse politicians from the post catalog with ones the user mentioned. If unsure what the user said about a topic, don't claim they said anything.
    ACCURACY
  end

  def format_section
    <<~FORMAT
      ## Format
      - Plain text only. No markdown headers (#, ##, ###). No italic.
      - **Bold** OK for section headers and link titles
      - Links: **[Title](url)** with bare URL on next line
      - Images: {{media:ID}} only for featured images of top stories
      - Subject line: punchy, specific, names a person or issue
      - 250-600 words total
    FORMAT
  end

  def special_instructions_section
    return nil unless @special_instructions.present?
    "\n## Special Instructions\n#{@special_instructions}"
  end

  def subscriber_pitch_section
    return "" unless @apply_url.present?

    if @user_context[:membership_status] == "draft"
      <<~PITCH
        FINISH APPLICATION PITCH: Before the sign-off, encourage them to finish their
        application. They started it but never submitted. Keep it to 2-3 sentences.
        Key reason to finish: If you finish your application and tell me what you care about,
        I can write you better emails that actually keep you up to date on the issues that
        matter to you. Right now I'm sending you the generic version.
        Benefits to mention naturally (pick 1-2):
        - Invitations to in-person events and parties with other civically engaged people
        - Access to our political AI chatbot that knows Bay Area politics inside and out
        Include this link naturally: #{@apply_url}
        Tone: encouraging, not pushy. Like "hey you started this, come finish it..."

      PITCH
    else
      <<~PITCH
        MEMBERSHIP PITCH (for legacy subscribers who haven't applied): Before the sign-off,
        pitch them on becoming a full member. Keep it to 2-3 sentences.
        Key context: They signed up for the mailing list at some point and now we're live!
        MUST include this link to the launch post (use the word "introducing" in the link text):
        [Introducing Garry's List](https://garryslist.org/posts/introducing-garry-s-list)
        Benefits to mention naturally (pick 1-2):
        - Access to our political AI chatbot that knows Bay Area politics inside and out
        - Invitations to in-person events and parties with other civically engaged people
        - More personal emails about what YOU really care about
        Include this link to apply: #{@apply_url}
        Tone: excited welcome, not a sales pitch. Like "we're live and I'd love to have you..."

      PITCH
    end
  end
end
