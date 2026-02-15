# Builds the system + user prompt for welcome email generation.
# Standalone builder (no base class). Uses GarryVoiceConcern for voice rules.
class WelcomePromptBuilder
  include GarryVoiceConcern

  def initialize(user:, screening:, articles: [])
    @user = user
    @screening = screening
    @articles = articles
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
    [
      identity_section,
      structure_section,
      voice_dna,
      email_voice_section,
      accuracy_section,
      format_section
    ].join("\n\n")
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

      1. **Opening**: Welcome them by first name. React to something specific from their application.
         Don't say "thanks for signing up" or "welcome aboard." Jump right into what caught your eye.

      2. **Respond to their essays**: Pick 1-2 things they wrote about and engage genuinely.
         If they care about housing, talk housing. If they mentioned a politician, react.
         Show you actually read what they wrote.

      3. **What they get**: Briefly mention what's available:
         - Cody, the AI assistant at garryslist.org/chat (knows local politics, your officials, policy)
         - Weekly email with local civic news and analysis
         - Community of people who care about the same stuff

      4. **Relevant articles** (if any): Link 1-2 articles that match their interests.
         Format: "[Title](url)" with a one-line hook for why they'd care.

      5. **Closing question**: Ask something specific drawn from their essays.
         Not generic ("what do you think?") but pointed ("Have you been to any of the school board meetings?").

      6. **Sign off**: Just "-Garry" on its own line. Nothing else.

      Keep it 150-400 words. This is a Gmail, not a newsletter.
    SECTION
  end

  def accuracy_section
    <<~SECTION
      ## Accuracy

      - Spell their name correctly (check the user data)
      - Don't claim they said something they didn't
      - Don't assume political positions they didn't express
      - If linking articles, make sure the title and URL match what's provided
    SECTION
  end

  def format_section
    <<~SECTION
      ## Format

      - Plain text with **bold** for emphasis
      - Links as [Title](url) followed by bare URL on next line
      - No HTML, no images, no headers
      - Use garryslist.org/chat for the Cody link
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
      parts << "\n## Relevant Articles (link 1-2 that match their interests)"
      @articles.each do |post|
        parts << "- #{post.title}"
        parts << "  URL: #{post_url(post)}"
        parts << "  TLDR: #{post.tldr}" if post.respond_to?(:tldr) && post.tldr.present?
      end
    end

    parts.join("\n")
  end

  def add_essay(parts, label, value)
    return unless value.present?
    parts << "#{label}: #{value}"
  end

  def post_url(post)
    "https://garryslist.org/posts/#{post.respond_to?(:primary_slug) ? post.primary_slug : post.id}"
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
            description: "The full email body in plain text with **bold** and [Title](url) links."
          }
        },
        required: ["subject", "body"]
      }
    }
  end
end
