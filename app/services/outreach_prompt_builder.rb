# Builds the system + user prompt for outreach email generation.
# Step-aware prompting for conversational onboarding flow.
#
# Dynamic steps: step_1, step_2, ... step_N, accept, reject, reply
#
# Strategy:
#   - Exchange 1 (step_1): 2-3 questions from priority fields, include personal example
#   - Exchange 2+ (step_N): 2 questions from unfilled fields, acknowledge their reply
#   - Each email asks multiple questions to fill profile efficiently
#   - "Radicalized me" example used at most once (tracked via shared_personal_example flag)
#
# Pattern: follows WelcomePromptBuilder exactly.
class OutreachPromptBuilder
  include GarryVoiceConcern
  include VoicePromptConcern

  def initialize(user:, step:, screening: nil, conversation_thread: [], corrections: nil)
    raise ArgumentError, "Invalid step: #{step}" unless Membership.valid_outreach_step?(step.to_s)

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

  def step_number
    @step.delete_prefix("step_").to_i
  end

  def build_system_prompt
    sections = [
      identity_section,
      step_instructions,
      resolved_voice_dna,
      resolved_email_voice,
      accuracy_section,
      format_section
    ]
    sections << example_answers_section if should_include_examples?
    sections << corrections_section if @corrections.present?
    sections << self_check_section if step_number >= 1
    sections.join("\n\n")
  end

  # Include examples when:
  # - It's a step email (not accept/reject/reply)
  # - The "radicalized me" personal example hasn't been shared yet
  def should_include_examples?
    return false unless @step.start_with?("step_")
    !@membership&.shared_personal_example?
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
    case @step
    when "accept" then accept_instructions
    when "reject" then reject_instructions
    when "reply" then reply_instructions
    else
      step_number == 1 ? first_exchange_instructions : followup_exchange_instructions
    end
  end

  # ─── Unfilled field logic ───────────────────────────────────────

  def unfilled_fields
    filled = @membership&.safe_extracted_profile_data&.select { |_k, v| v.present? }&.keys || []
    ConversationIntelligenceExtractor::EXTRACTABLE_FIELDS - filled
  end

  def question_fields_for_exchange
    remaining = unfilled_fields
    if step_number == 1
      # Prioritize the most evocative questions for first exchange
      priority = %w[grew_up most_broken civic_anger_story influential_leader why_join]
      remaining = priority.select { |f| remaining.include?(f) }
    end
    max_questions = step_number == 1 ? 3 : 2
    remaining.first(max_questions)
  end

  def question_fields_description
    fields = question_fields_for_exchange
    return "" if fields.empty?

    field_descriptions = {
      "civic_issues" => "what civic/political issues matter to them",
      "occupation" => "what they do professionally",
      "location" => "where they live",
      "grew_up" => "where they grew up and their origin story",
      "civic_anger_story" => "a specific time civic issues made them angry",
      "most_broken" => "what's most broken in their city or state",
      "influential_leader" => "a political leader they admire",
      "why_join" => "why they want to join Garry's List"
    }

    lines = fields.map { |f| "- #{field_descriptions[f] || f.humanize}" }
    lines.join("\n")
  end

  # ─── Step instructions ──────────────────────────────────────────

  def first_exchange_instructions
    <<~SECTION
      ## Your Task: First Outreach (Exchange 1)

      This person just signed up with their social accounts. You're reaching out for the first time.

      **Tone**: Warm, casual, "hey I just saw you signed up"
      **Length**: 100-150 words max. This is a quick Gmail, not a letter.
      **Subject**: Reference their LinkedIn headline or X bio specifically.
        e.g. "Hey Jane - saw you're building affordable housing in Oakland"
        Make it personal and specific, not generic.

      **Content**:
      1. Quick hello, reference something specific from their social profiles or civic question response
      2. Ask 2-3 of these questions naturally (weave them into conversation, don't list them):
      #{question_fields_description}
      3. Sign off as -Garry

      #{example_usage_instruction}

      Ask questions conversationally — NOT as a numbered list. Weave them into the flow.
    SECTION
  end

  def followup_exchange_instructions
    <<~SECTION
      ## Your Task: Follow-up (Exchange #{step_number})

      They replied to your previous email. Continue the conversation.

      **Tone**: Warm, reference their reply specifically. Acknowledge what they shared.
      **Length**: 80-150 words max. Brief and real.
      **Subject**: Reply-style subject (Re: previous subject) — do NOT set a new subject.

      **Content**:
      1. React genuinely to what they said — acknowledge specific details from their reply
      2. Ask about these topics naturally (don't list them):
      #{question_fields_description}
      3. Sign off as -Garry

      #{example_usage_instruction}

      If they shared something personal, respond with empathy. Keep it conversational.
    SECTION
  end

  def example_usage_instruction
    if @membership&.shared_personal_example?
      "You already shared a personal example in a previous email — don't repeat it."
    else
      "Include ONE of Garry's example answers (provided below) to show what you mean.\n" \
      "Format: \"Here, let me paste you what radicalized me: [example]\" — use this framing MAX ONCE\n" \
      "across the entire conversation. Keep the example to 2-3 sentences MAX — excerpt or paraphrase,\n" \
      "don't paste the full answer. The example should support the conversation, not dominate it."
    end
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

  def reply_instructions
    <<~SECTION
      ## Your Task: Reply to Applicant-Initiated Email

      The applicant emailed in (via apply@garryslist.org or replied). Respond naturally.

      **Tone**: Conversational, helpful
      **Length**: 50-150 words.

      **Content**:
      1. **Answer their specific question first** — don't skip what they asked about
      2. Acknowledge any info they shared
      3. Keep the conversation going naturally
      4. Sign off as -Garry

      IMPORTANT: If they asked a question, answer it directly and concretely.
      Don't deflect or only ask questions back. Give them real information first.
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

  def self_check_section
    <<~SECTION
      ## Final Check

      Before finalizing: Is this email something Garry Tan, one of the busiest people
      in the world, would actually send? If it's too long, cut it. If it sounds like
      a form letter, rewrite it. Keep it short and real.
    SECTION
  end

  def example_answers_section
    examples = Membership::EXAMPLE_ANSWERS
    return "" if examples.blank?

    lines = ["## Garry's Example Answers (include 1 relevant one in the email)"]
    lines << "Pick the most relevant example based on what they've shared so far."
    lines << "Format in the email: \"Here, let me paste you what radicalized me: [example]\" — weave it in naturally, don't make it feel like an application."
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
