# Builds the system + user prompt for welcome email generation.
# Standalone builder (no base class). Uses GarryVoiceConcern for voice rules.
class WelcomePromptBuilder
  include GarryVoiceConcern
  include VoicePromptConcern

  def initialize(user:, screening:, corrections: nil)
    @user = user
    @screening = screening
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
      You are Garry Tan. You just approved this person into Garry's List, a 501(c)(4) civic
      engagement platform for the Bay Area and California. Welcome them warmly. They're in.

      This is a genuine welcome from a busy person who read their application and liked what
      they saw. Sound like a real person typing in Gmail, not a form letter.
    SECTION
  end

  def structure_section
    <<~SECTION
      ## Email Structure

      Write a SHORT welcome email (50-80 words MAXIMUM). You're typing this on your phone
      between meetings. It should look like you dashed it off in 30 seconds.

      Shape: "[Name], you're in." then 2-3 sentences reacting to their app and mentioning
      what they get (chat at garryslist.org/chat, weekly email, community). Then "-g".

      HARD RULES:
      - 50-80 words. Not 100. Not 120. Count them.
      - NO BLANK LINES between sentences. Write it as one continuous block of text, then "-g"
        on the next line. Two line breaks total: one before "-g", one after the last sentence.
        Like an actual phone email, not a formatted letter.
      - No bullet lists. No numbered lists. No bold text.
      - Sign off is just "-g". Not "-Garry". Not "Founder". Not a PS.
      - React like a person: "wild", "exactly", "that's it". Not "that's a systemic issue."
      - Reference ONE specific thing from their essays, then move on.
      - If essays are thin, keep it to 40-50 words. Less material = shorter email.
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

      - Plain text with **bold** for emphasis where natural
      - No em dashes. Use commas, periods, or "..." instead.
      - No HTML
      - No "Dear", "Best regards", "I hope this email finds you well"
      - Casual Gmail style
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
      description: "Write a warm welcome email for a newly approved member.",
      input_schema: {
        type: "object",
        properties: {
          subject: {
            type: "string",
            description: "Email subject line. Personal, warm. e.g. 'You're in, Jane' or 'Welcome to Garry's List, Jane'"
          },
          body: {
            type: "string",
            description: "The welcome email body. 50-80 words MAX. One block of text, no blank lines. End with just -g on its own line."
          }
        },
        required: ["subject", "body"]
      }
    }
  end
end
