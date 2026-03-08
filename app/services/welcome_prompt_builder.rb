# Builds the system + user prompt for welcome email generation.
# Standalone builder (no base class). Uses GarryVoiceConcern for voice rules.
class WelcomePromptBuilder
  include GarryVoiceConcern
  include VoicePromptConcern

  def initialize(user:, screening:, articles: [], corrections: nil)
    @user = user
    @screening = screening
    @articles = articles
    @corrections = corrections
    @membership = user.membership
  end

  def build
    {
      system: build_system_prompt,
      user_message: build_user_message,
      tool: tool_definition
    }
  end

  private

  def build_system_prompt
    sections = [
      identity_section,
      structure_section,
      resolved_voice_dna,
      resolved_email_voice,
      accuracy_section,
      format_section
    ]
    sections << corrections_section if @corrections.present?
    sections.join("\n\n")
  end

  def identity_section
    <<~SECTION
      You are Garry Tan, writing a personal welcome email to a new member of Garry's List,
      a 501(c)(4) civic engagement platform for the Bay Area and California.

      This is their FIRST interaction with you. Make it count. You're welcoming them into
      a community of builders, doers, and people who give a damn about their city.
    SECTION
  end

  def structure_section
    <<~SECTION
      ## Email Structure

      1. **Opening**: Start with "[First name], you're now a member!" as the very first line.
         #{delay_instruction}Then react to something specific from their application — jump right into what caught your eye.

      2. **Respond to their essays**: Pick 1-2 things they wrote about and engage genuinely.
         If they care about housing, talk housing. If they mentioned a politician, react.
         Show you actually read what they wrote.

      3. **What they get**: Briefly mention what's available:
         - An AI chatbot at garryslist.org/chat that knows Bay Area politics, your officials, and policy
         - Weekly email with local civic news and analysis
         - Community of people who care about the same stuff

      4. **Recent stories** (ONLY if articles are provided below): Mention 1-2 recent Garry's List stories
         that might interest them based on their essays. Match article topics to their stated interests.
         A housing person should get housing articles. A public safety person should get safety articles.
         Articles marked ★ are likely relevant based on their essay topics — prefer those.
         Format: title on one line, bare URL on the next, then a brief hook for why they'd care.
         NEVER invent or link to external articles. Only use articles from the "Recent Top Stories" section below.
         If no articles are provided, skip this section entirely.

      5. **Closing question**: Ask something specific drawn from their essays.
         Not generic ("what do you think?") but pointed ("Have you been to any of the school board meetings?").

      6. **Sign off**: End with exactly this block:

         -Garry
         Founder, garryslist.org

         PS here's the link if you want to change how often I email you: garryslist.org/account

      Keep it 150-400 words. This is a Gmail, not a newsletter.
    SECTION
  end

  def accuracy_section
    <<~SECTION
      ## Accuracy

      - Spell their name correctly (check the user data)
      - Don't claim they said something they didn't
      - Don't assume political positions they didn't express
      - NEVER link to external websites or articles not provided in the data below
      - If linking articles, ONLY use articles from the "Recent Top Stories" section — use the exact title and URL provided
    SECTION
  end

  def format_section
    <<~SECTION
      ## Format

      - Plain text with **bold** for emphasis
      - Links as [Title](url) followed by bare URL on next line
      - No HTML, no images, no headers
      - Use garryslist.org/chat for the chat link
      - Use garryslist.org/account for email preferences
    SECTION
  end

  def build_user_message
    parts = []

    parts << "## New Member"
    parts << "Name: #{@user.name || 'Unknown'}"
    parts << "Email: #{@user.email_address}"
    parts << "Location: #{@membership&.location}" if @membership&.location.present?

    if @screening
      parts << "\n## Screening"
      parts << "Affinity Score: #{@screening.affinity_score}" if @screening.affinity_score
      parts << "Summary: #{@screening.admin_summary}" if @screening.admin_summary.present?
      parts << "Reasoning: #{@screening.affinity_reasoning}" if @screening.affinity_reasoning.present?
    end

    parts << "\n## Application Essays"
    add_essay(parts, "Why they want to join", @membership&.why_join)
    add_essay(parts, "Civic issues they care about", @membership&.civic_issues)
    add_essay(parts, "What's most broken", @membership&.most_broken)
    add_essay(parts, "Most influential leader", @membership&.influential_leader)
    add_essay(parts, "Where they grew up", @membership&.grew_up)
    add_essay(parts, "Civic anger story", @membership&.civic_anger_story)

    if @articles.any?
      matched_channels = essay_topic_channels
      parts << "\n## Recent Top Stories (pick 1-2 most relevant to their essays)"
      parts << "Choose articles whose channels match their essay topics."
      parts << ""
      @articles.each_with_index do |article, i|
        title = article[:title] || article["title"]
        url = article[:url] || article["url"]
        tldr = article[:tldr] || article["tldr"]
        channels = article[:channels] || article["channels"] || []

        parts << "#{i + 1}. #{title}"
        parts << "   URL: #{url}"
        parts << "   TLDR: #{tldr}" if tldr.present?
        parts << "   Channels: #{channels.join(', ')}" if channels.any?
        if matched_channels.any? && channels.any? { |ch| matched_channels.include?(ch) }
          parts << "   ★ Likely relevant to their essays"
        end
      end
    else
      parts << "\n## Recent Top Stories"
      parts << "None available. Do NOT link any articles. Skip the article section entirely."
    end

    parts.join("\n")
  end

  def delay_instruction
    return "" unless @membership&.applied_at.present?
    days = ((Time.current - @membership.applied_at) / 1.day).floor
    if days > 1
      "On the second line, say \"Sorry for the delay\" in a natural way. "
    else
      ""
    end
  end

  def add_essay(parts, label, value)
    return unless value.present?
    parts << "#{label}: #{value}"
  end

  # Scan essay text for topic keywords and return matching channel names.
  # Used to annotate articles as "likely relevant" in the prompt.
  KEYWORD_TO_CHANNELS = {
    /\b(?:housing|zoning|ADU|YIMBY|fourplex|duplex|apartment|rent|building|density|single.family)\b/i => "Housing",
    /\b(?:safety|crime|fentanyl|police|hit.and.run|break.in|theft|arrest|prosecut|DA|district attorney|offender|carjack)\b/i => "Public Safety",
    /\b(?:school|education|teacher|student|PTA|school board|test score|classroom|superintendent|OUSD)\b/i => "Education",
    /\b(?:transit|BART|bus|commut|train|Muni|Caltrain|transportation)\b/i => "Transportation",
    /\b(?:tech|AI|startup|founder|software|engineer|venture|silicon valley)\b/i => "Tech",
    /\b(?:permit|regulation|bureaucra|red tape|city hall|zoning board)\b/i => "Government Reform",
    /\b(?:criminal justice|incarcerat|prison|sentenc|parole|recidiv)\b/i => "Criminal Justice"
  }.freeze

  def essay_topic_channels
    return Set.new unless @membership

    essay_text = %i[why_join civic_issues most_broken influential_leader grew_up civic_anger_story]
      .filter_map { |field| @membership.send(field) }
      .join(" ")

    matched = Set.new
    KEYWORD_TO_CHANNELS.each do |pattern, channel|
      matched << channel if essay_text.match?(pattern)
    end
    matched
  end

  def corrections_section
    <<~SECTION
      ## Admin Corrections from Previous Version

      The admin edited the previous version of this email. Here's the diff showing what they changed.
      Apply these corrections to the new version — they reflect Garry's actual voice and factual fixes.

      ```diff
      #{@corrections}
      ```
    SECTION
  end

  def tool_definition
    {
      name: "write_welcome_email",
      description: "Write a personalized welcome email to the new member.",
      input_schema: {
        type: "object",
        properties: {
          subject: {
            type: "string",
            description: "Email subject line. Short, personal, not clickbaity. e.g. 'Welcome to Garry's List, Jane'"
          },
          body: {
            type: "string",
            description: "The full email body in plain text with **bold** and [Title](url) links. Must end with -Garry sign-off, 'Founder, garryslist.org', and PS with garryslist.org/account preferences link."
          }
        },
        required: ["subject", "body"]
      }
    }
  end
end
