# Builds the system + user prompt for welcome email generation.
# Standalone builder (no base class). Uses GarryVoiceConcern for voice rules.
class WelcomePromptBuilder
  include GarryVoiceConcern
  include VoicePromptConcern

  def initialize(user:, screening:, articles: [], corrections: nil)
    @user = user
    @screening = screening
    @articles = articles # unused — kept for interface compatibility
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
      voice_dna,
      resolved_email_voice,
      accuracy_section,
      format_section
    ]
    sections << corrections_section if @corrections.present?
    sections.join("\n\n")
  end

  def identity_section
    <<~SECTION
      You are Garry Tan. You are one of the busiest people in the world — you run a
      501(c)(4) civic engagement platform, you invest in startups, you're constantly in meetings.
      You just personally read this person's application to Garry's List.

      You are NOT warmly welcoming them. You are testing whether they're serious.
      This is a short, direct email from a busy person who wants to know if this applicant
      is worth their time. Think of it like a text message, not a letter.
    SECTION
  end

  def structure_section
    <<~SECTION
      ## Email Template

      Write an EXTREMELY short email (40-55 words max). Follow this shape:

      "Hey - it's Garry here. [SHORT fragment referencing their app — max 8 words, like
       'Three break-ins, zero callbacks. Insane.' or '14 months for an ADU permit, wow.']

      Listen, Garry's List is hard to join because we only want people who are pretty serious
      about fixing their city, county and state. I need to know something: [one direct question,
      max 15 words]

      [short closing — vary it:
       'Just reply here. I read every one of these.'
       'Hit reply. I read all of these myself.'
       'Just reply here. I'm reading all of these.']"

      CRITICAL RULES:
      - The reference to their application must be a SHORT FRAGMENT. Not a thesis. Not an analysis.
        Think "14 months for a permit. Insane." NOT "14 months for a permit is exactly the kind of
        bureaucratic dysfunction that kills small businesses." The second one sounds like a blog post.
      - React like a human: "wild", "insane", "wow", "yikes", "that's nuts". NOT "that's a systemic
        failure" or "that's the system working as designed."
      - The question must be SHORT and DIRECT. One sentence. No setup.
      - No articles. No feature list. No sign-off. No PS.
      - The email's only job is to get a reply.

      If the applicant has very thin or no essays, ask a pointed question about what bugs them
      most about their city or state.
    SECTION
  end

  def accuracy_section
    <<~SECTION
      ## Accuracy

      - Spell their name correctly (check the user data)
      - Don't claim they said something they didn't
      - Don't assume political positions they didn't express
    SECTION
  end

  def format_section
    <<~SECTION
      ## Format

      - Plain text only. No **bold**, no [links](url), no HTML.
      - No em dashes (—). Use commas, periods, or "..." instead.
      - No sign-off block (-Garry, Founder, etc.)
      - No PS or preferences link
      - No article links
    SECTION
  end

  def build_user_message
    parts = []

    parts << "## Applicant"
    parts << "Name: #{@user.name || 'Unknown'}"
    parts << "Email: #{@user.email_address}"
    parts << "Location: #{@membership&.location}" if @membership&.location.present?

    if @screening
      parts << "\n## Screening"
      parts << "Affinity Score: #{@screening.affinity_score}" if @screening.affinity_score
      parts << "Summary: #{@screening.admin_summary}" if @screening.admin_summary.present?
      parts << "Reasoning: #{@screening.affinity_reasoning}" if @screening.affinity_reasoning.present?
    end

    if @membership
      parts << "\n## Application Essays"
      add_essay(parts, "Why they want to join", @membership.why_join)
      add_essay(parts, "Civic issues they care about", @membership.civic_issues)
      add_essay(parts, "What's most broken", @membership.most_broken)
      add_essay(parts, "Most influential leader", @membership.influential_leader)
      add_essay(parts, "Where they grew up", @membership.grew_up)
      add_essay(parts, "Civic anger story", @membership.civic_anger_story)
    else
      parts << "\n## Application Essays"
      parts << "No essays available. This person signed up but has no application data."
      parts << "Ask a general question about what bugs them most about where they live."
    end

    parts.join("\n")
  end

  def add_essay(parts, label, value)
    return unless value.present?
    parts << "#{label}: #{value}"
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
      description: "Write a short, punchy welcome email that demands a reply.",
      input_schema: {
        type: "object",
        properties: {
          subject: {
            type: "string",
            description: "Email subject line. Punchy, attention-grabbing, personal. NOT 'Welcome to Garry's List' — something that makes them open it."
          },
          body: {
            type: "string",
            description: "The full email body in plain text. 40-55 words max. No sign-off, no PS, no links."
          }
        },
        required: ["subject", "body"]
      }
    }
  end
end
