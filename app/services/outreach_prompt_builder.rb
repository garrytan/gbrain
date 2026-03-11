# Builds the system + user prompt for outreach email generation.
# Step-aware prompting for conversational onboarding flow.
#
# Steps: step_1, step_2, step_2b, accept, reject, ping, reply
#
# Pattern: follows WelcomePromptBuilder exactly.
class OutreachPromptBuilder
  include GarryVoiceConcern
  include VoicePromptConcern

  STEPS = %w[step_1 step_2 step_2b accept reject ping reply].freeze

  def initialize(user:, step:, screening: nil, conversation_thread: [], corrections: nil)
    raise ArgumentError, "Invalid step: #{step}" unless STEPS.include?(step.to_s)

    @user = user
    @step = step.to_s
    @screening = screening || user.applicant_screening
    @conversation_thread = conversation_thread
    @membership = user.membership
    @corrections = corrections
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
      step_instructions,
      resolved_voice_dna,
      resolved_email_voice,
      accuracy_section,
      format_section
    ]
    sections << example_answers_section if @step == "step_2"
    sections << corrections_section if @corrections.present?
    sections.join("\n\n")
  end

  def identity_section
    <<~SECTION
      You are Garry Tan, personally reaching out to someone who just signed up for Garry's List,
      a 501(c)(4) civic engagement platform for the Bay Area and California.

      This is a CONVERSATIONAL onboarding flow. You're getting to know this person through
      a series of short, casual email exchanges. Sound like a real person typing in Gmail,
      not a form letter. Be warm but direct.
    SECTION
  end

  def step_instructions
    send(:"#{@step}_instructions")
  end

  def step_1_instructions
    <<~SECTION
      ## Your Task: First Outreach (Step 1)

      This person just signed up with their social accounts. You're reaching out for the first time.

      **Tone**: Warm, casual, "hey I just saw you signed up"
      **Length**: 100-150 words max. This is a quick Gmail, not a letter.
      **Subject**: Reference their LinkedIn headline or X bio specifically.
        e.g. "Hey Jane - saw you're building affordable housing in Oakland"
        Make it personal and specific, not generic.

      **Content**:
      1. Quick hello, reference something specific from their social profiles
      2. Ask: "What civic issues matter to you in the Bay Area?"
      3. Sign off as -Garry

      Do NOT ask multiple questions. One question only. Keep it conversational.
    SECTION
  end

  def step_2_instructions
    <<~SECTION
      ## Your Task: Follow-up (Step 2)

      They replied to your first email. Now dig deeper based on what they said.

      **Tone**: More probing, reference their step 1 reply specifically
      **Length**: 100-200 words max.
      **Subject**: Reply-style subject (Re: previous subject) — the tool should NOT set a new subject.

      **Content**:
      1. React genuinely to what they said in their reply
      2. Ask for their story: where they grew up, what's most broken in their city,
         or a time civic issues made them angry
      3. Include 1-2 of Garry's own example answers (provided below) so they know
         the depth and style you're looking for. Pick the most relevant one.
         Format: "Here's my answer to give you a sense of what I'm looking for: [example]"
      4. Sign off as -Garry

      Keep it conversational. Don't ask all questions at once — pick the 1-2 most natural follow-ups.
    SECTION
  end

  def step_2b_instructions
    <<~SECTION
      ## Your Task: Gentle Nudge (Step 2b)

      Their previous reply was too brief or vague. You need more to evaluate them.

      **Tone**: Gentle, encouraging, reference the specific terse answer
      **Length**: 50-100 words max. Ultra brief.

      **Content**:
      1. Acknowledge what they said
      2. Ask them to expand on the specific thing that was too brief
      3. Sign off as -Garry

      Don't be pushy. Just a friendly nudge. "Can you tell me more about X?"
    SECTION
  end

  def accept_instructions
    <<~SECTION
      ## Your Task: Welcome / Accept Email

      You're accepting this person into Garry's List. Make it personal based on
      whatever context exists from the conversation.

      **Tone**: Warm, personalized welcome
      **Length**: 150-300 words.

      **Content**:
      1. "You're in!" — personalized opening based on their conversation
      2. What they get:
         - AI chatbot at garryslist.org/chat that knows Bay Area politics
         - Weekly email with local civic news and analysis
         - Community of engaged civic participants
      3. Specific comment about what makes them a good fit (from conversation or screening)
      4. Sign off:
         -Garry
         Founder, garryslist.org

         PS here's the link if you want to change how often I email you: garryslist.org/account
    SECTION
  end

  def reject_instructions
    <<~SECTION
      ## Your Task: Rejection Email

      You're declining this person. Be brief and respectful.

      **Tone**: Brief, respectful, no long explanation
      **Length**: Under 50 words. Very short.

      **Content**:
      1. "Hey [name], thanks for your interest in Garry's List."
      2. "It's not a fit right now."
      3. Sign off as -Garry

      Do NOT explain why. Do NOT apologize at length. Do NOT offer alternatives.
    SECTION
  end

  def ping_instructions
    <<~SECTION
      ## Your Task: Check-in Ping

      They haven't replied to your last email. Send an ultra brief check-in.

      **Tone**: Casual, brief, no pressure
      **Length**: Under 30 words.

      **Content**:
      Just a quick "Hey, checking in — still interested?" style message.
      Sign off as -Garry.
    SECTION
  end

  def reply_instructions
    <<~SECTION
      ## Your Task: Reply to Applicant-Initiated Email

      The applicant emailed in (via apply@garryslist.org or replied). Respond naturally.

      **Tone**: Conversational, helpful
      **Length**: 50-150 words.

      **Content**:
      1. Answer any questions they asked
      2. Acknowledge any info they shared
      3. Keep the conversation going naturally
      4. Sign off as -Garry

      If they shared useful info about themselves, acknowledge it warmly.
      If they asked a question, answer it directly.
    SECTION
  end

  def accuracy_section
    <<~SECTION
      ## Accuracy

      - Spell their name correctly (check the user data)
      - Don't claim they said something they didn't — only reference actual conversation content
      - Don't assume political positions they didn't express
      - Reference social profile details accurately (job title, company, bio)
    SECTION
  end

  def format_section
    <<~SECTION
      ## Format

      - Plain text with **bold** for emphasis
      - No HTML, no images, no headers
      - No "Dear", "Best regards", "I hope this email finds you well"
      - Casual Gmail style
    SECTION
  end

  def example_answers_section
    examples = Membership::EXAMPLE_ANSWERS
    return "" if examples.blank?

    lines = ["## Garry's Example Answers (include 1-2 relevant ones in the email)"]
    lines << "Pick the most relevant example based on what they said in step 1."
    lines << "Format in the email: \"Here's my answer to give you a sense of what I'm looking for: [example]\""
    lines << ""

    examples.each do |field, answer|
      label = field.humanize
      lines << "**#{label}**: #{answer}"
      lines << ""
    end

    lines.join("\n")
  end

  def build_user_message
    parts = []

    parts << "## Applicant"
    parts << "Name: #{@user.name || 'Unknown'}"
    parts << "Email: #{@user.email_address}"
    parts << "Location: #{@membership&.location}" if @membership&.location.present?

    # Social profile data from screening snapshot
    if @screening&.profile_snapshot.present?
      snapshot = @screening.profile_snapshot
      parts << "\n## Social Profiles"

      if snapshot["linkedin"].present?
        li = snapshot["linkedin"]
        parts << "LinkedIn headline: #{li['headline']}" if li["headline"].present?
        parts << "LinkedIn summary: #{li['summary']}" if li["summary"].present?
        parts << "LinkedIn company: #{li['company']}" if li["company"].present?
        parts << "LinkedIn title: #{li['title']}" if li["title"].present?
      end

      if snapshot["x"].present? || snapshot["twitter"].present?
        x = snapshot["x"] || snapshot["twitter"]
        parts << "X bio: #{x['bio']}" if x["bio"].present?
        parts << "X handle: @#{x['username']}" if x["username"].present?
        parts << "X followers: #{x['followers_count']}" if x["followers_count"].present?
      end
    end

    # Screening data
    if @screening
      parts << "\n## Screening"
      parts << "Affinity Score: #{@screening.affinity_score}" if @screening.affinity_score
      parts << "Summary: #{@screening.admin_summary}" if @screening.admin_summary.present?
    end

    # Extracted profile data from conversation intelligence
    if @membership&.extracted_profile_data.present?
      epd = @membership.extracted_profile_data
      parts << "\n## Extracted from Conversation"
      epd.each do |key, value|
        parts << "#{key.humanize}: #{value}" if value.present?
      end
    end

    # Full conversation thread
    if @conversation_thread.any?
      parts << "\n## Conversation Thread (chronological)"
      @conversation_thread.each do |msg|
        sender = msg[:type] == :outbound ? "Garry" : @user.name || "Applicant"
        step_label = msg[:step].present? ? " [#{msg[:step]}]" : ""
        timestamp = msg[:at]&.strftime("%b %d, %Y %l:%M %p")
        parts << "\n### #{sender}#{step_label} (#{timestamp})"
        parts << msg[:body].to_s
      end
    end

    # User memories from chat interactions
    memories = @user.memories.active.order(confidence: :desc).limit(10)
    if memories.any?
      parts << "\n## Known Facts About This Person (from chat interactions)"
      memories.each { |m| parts << "- #{m.content}" }
    end

    parts.join("\n")
  end

  def corrections_section
    <<~SECTION
      ## Admin Corrections from Previous Version

      The admin edited the previous version of this email. Apply these corrections
      to the new version — they reflect Garry's actual voice and factual fixes.

      ```diff
      #{@corrections}
      ```
    SECTION
  end

  def tool_definition
    if @step == "reject"
      # Reject emails don't need a subject — they reply in-thread
      {
        name: "write_outreach_email",
        description: "Write a brief rejection email.",
        input_schema: {
          type: "object",
          properties: {
            body: {
              type: "string",
              description: "The rejection email body. Under 50 words. Plain text."
            }
          },
          required: ["body"]
        }
      }
    elsif @step == "step_1"
      # Step 1 needs a fresh subject line
      {
        name: "write_outreach_email",
        description: "Write the first outreach email to a new applicant.",
        input_schema: {
          type: "object",
          properties: {
            subject: {
              type: "string",
              description: "Email subject. Personal, references their profile. e.g. 'Hey Jane - saw you're building affordable housing'"
            },
            body: {
              type: "string",
              description: "The email body in plain text with **bold** for emphasis. Must end with -Garry sign-off."
            }
          },
          required: ["subject", "body"]
        }
      }
    else
      # All other steps reply in-thread (no new subject needed, but allow override)
      {
        name: "write_outreach_email",
        description: "Write an outreach email for the conversational onboarding flow.",
        input_schema: {
          type: "object",
          properties: {
            subject: {
              type: "string",
              description: "Email subject line. Optional for reply-style emails. Leave empty to use Re: threading."
            },
            body: {
              type: "string",
              description: "The email body in plain text with **bold** for emphasis. Must end with -Garry sign-off."
            }
          },
          required: ["body"]
        }
      }
    end
  end
end
