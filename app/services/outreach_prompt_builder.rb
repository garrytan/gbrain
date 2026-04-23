# Builds the system + user prompt for outreach email generation.
# Step-aware prompting for conversational onboarding flow.
#
# Dynamic steps: step_1, step_2, ... step_N, accept, reject, reply
#
# Strategy:
#   - Exchange 1 (step_1): 1 question from priority fields, optional personal example fragment
#   - Exchange 2+ (step_N): 1 question from unfilled fields, acknowledge their reply
#   - Each email is TERSE — 40-60 words, like typing on your phone
#   - "Radicalized me" example used at most once (tracked via shared_personal_example flag)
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
      voice_dna,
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
    ConversationIntelligenceExtractor::CIVIC_FIELDS - filled
  end

  def question_fields_for_exchange
    remaining = unfilled_fields
    if step_number == 1
      # Prioritize the most evocative questions for first exchange
      priority = %w[grew_up most_broken civic_anger_story influential_leader why_join]
      remaining = priority.select { |f| remaining.include?(f) }
      remaining.first(1)
    else
      # Step 2+: ask 2-3 questions to increase hit rate
      remaining.first(3)
    end
  end

  FIELD_DESCRIPTIONS = {
    "civic_issues" => "what civic/political issues matter to them",
    "occupation" => "what they do professionally",
    "location" => "where they live",
    "grew_up" => "where they grew up and their origin story",
    "civic_anger_story" => "a specific time civic issues made them angry",
    "most_broken" => "what's most broken in their city or state",
    "influential_leader" => "a political leader they admire",
    "why_join" => "why they want to join Garry's List"
  }.freeze

  def question_fields_description
    fields = question_fields_for_exchange
    return "" if fields.empty?

    lines = fields.map { |f| "- #{FIELD_DESCRIPTIONS[f] || f.humanize}" }
    lines.join("\n")
  end

  # ─── Step instructions ──────────────────────────────────────────

  def first_exchange_instructions
    <<~SECTION
      ## Your Task: First Outreach (Exchange 1)

      This person just signed up. You're reaching out for the first time.

      **Length**: 40-60 words max. You're typing this on your phone between meetings.
      **Subject**: Reference their LinkedIn headline or X bio specifically.
        e.g. "Hey Jane - saw you're building affordable housing in Oakland"

      **Template shape**:
      "[Name], saw you just signed up. [SHORT fragment referencing their profile, max 8 words.
       Like 'Building ADUs in Oakland, wild.' or 'Community dev in Oakland, love it.']
      [One direct question, max 15 words] #{example_usage_instruction}
      {{signoff}}"

      CRITICAL RULES:
      - NO BLANK LINES before the sign-off. Write it as one continuous block, then
        {{signoff}} on its own line. Like a phone email, not a formatted letter.
      - The profile reference must be a SHORT FRAGMENT. Not a thesis. Not an analysis.
        Think "ADUs in Oakland, wild." NOT "I noticed you're working on affordable
        housing solutions in the Oakland community." The second one sounds like AI.
      - React like a human: "wild", "love it", "wow", "that's nuts". NOT "that's a systemic
        failure" or "that's impressive work."
      - ONE question only. Short and direct. No setup paragraph before the question.
      - Ask about ONE of these:
      #{question_fields_description}
      - Sign off: end with the literal text {{signoff}} on its own line. It will be
        replaced with the sending admin's name. Do NOT write "-g", "-Garry", or any
        other sign-off yourself.
      - The email's only job is to get a reply.
    SECTION
  end

  def followup_exchange_instructions
    fields_desc = question_fields_description
    num_questions = question_fields_for_exchange.size

    <<~SECTION
      ## Your Task: Follow-up (Exchange #{step_number})

      They replied. Continue the conversation — but steer it toward civic engagement.

      **PURPOSE**: This conversation REPLACES essay questions on the application form.
      Your job is to learn about their civic engagement, not have a general chat.
      If they talked about startups, tech, or non-civic topics, acknowledge briefly
      (max 5 words) then redirect to what matters for Garry's List.

      **Length**: 40-60 words max. You're typing on your phone.
      **Subject**: Reply-style subject (Re: previous subject) — do NOT set a new subject.

      **Template shape**:
      "[Brief acknowledgment, max 5 words. Like 'Love it.' or 'That's awesome.']
      [Redirect if off-topic: 'For Garry's List though, I want to know —']
      [#{num_questions > 1 ? "2-3 direct questions" : "One direct question"}, max 15 words each]
      {{signoff}}"

      CRITICAL RULES:
      - If they went off-topic (startup talk, tech, personal stuff), acknowledge in max 5 words
        then pivot: "Tech is awesome, we do that here. For Garry's List though —"
      - Do NOT follow their tangent. Do NOT ask follow-up questions about non-civic topics.
      - The acknowledgment must be a SHORT FRAGMENT. React like a human: "love it", "wild", "wow".
      - Ask about #{num_questions > 1 ? "2-3" : "ONE"} of these (pick the most relevant):
      #{fields_desc}
      - The email's only job is to learn about their civic engagement and get another reply.

      #{example_usage_instruction}
    SECTION
  end

  def example_usage_instruction
    if @membership&.shared_personal_example?
      "You already shared a personal example in a previous email. Don't repeat it."
    else
      "Optional: drop in ONE personal example as a quick fragment, max 15 words.\n" \
      "Like: \"Asian elders attacked on our streets while the DA did nothing, that radicalized me.\"\n" \
      "It's a quick aside, not a block of text. Only if it connects to what they shared."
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
      4. Sign off: end the email with the literal text {{signoff}} on its own line.
         It will be replaced with the sending admin's name at send time.
         Do NOT write "-g" or a name yourself.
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
      3. End with {{signoff}} on its own line (replaced with sender's name at send time).

      Do NOT explain why. Do NOT apologize at length. Do NOT offer alternatives.
    SECTION
  end

  def reply_instructions
    <<~SECTION
      ## Your Task: Reply to Applicant-Initiated Email

      The applicant emailed in (via apply@reply.garryslist.org or replied). Respond naturally.

      **Tone**: Conversational, helpful
      **Length**: 50-150 words.

      **Content**:
      1. **Answer their specific question first** — don't skip what they asked about
      2. Acknowledge any info they shared
      3. Keep the conversation going naturally
      4. End with {{signoff}} on its own line (replaced with sender's name at send time).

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

      - Plain text only. No bold, no links, no HTML, no images, no headers.
      - No em dashes. Use commas, periods, or "..." instead.
      - No "Dear", "Best regards", "I hope this email finds you well"
      - Casual Gmail style. Like typing on your phone.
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

  # Paraphrased fragments of Garry's personal examples for the prompt.
  # The full versions live in Membership::EXAMPLE_ANSWERS (displayed on the application form).
  # These are shortened to match the terse email style — like Garry has the idea in his head
  # and is typing it quickly on his phone.
  def example_answers_section
    <<~SECTION
      ## Garry's Personal Examples (pick ONE if it connects, drop it in as a quick aside)

      You've lived these stories. Reference them like you're typing on your phone:
      - grew_up: kid of immigrants in Fremont, learned to code, helped parents buy their home
      - civic_anger_story: Asian elders attacked on SF streets, DA did nothing, SF killed algebra, recalled them both
      - most_broken: SF permitting is years and hundreds of thousands of dollars, families leaving
      - influential_leader: Matt Mahan cut homelessness 23%, built shelter beds, stands up to special interests

      Pick the one that connects to what they shared. Drop it in as a quick aside, not a block of text.
      Max 15 words for the example in the email.
    SECTION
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

    # Extracted profile data from conversation intelligence (dereferenced via safe_)
    epd = @membership&.safe_extracted_profile_data
    if epd.present?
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
        description: "Write a terse first outreach email to a new applicant.",
        input_schema: {
          type: "object",
          properties: {
            subject: {
              type: "string",
              description: "Email subject. Personal, references their profile. e.g. 'Hey Jane - saw you're building affordable housing'"
            },
            body: {
              type: "string",
              description: "The email body. 40-60 words max. Plain text. Must end with the literal text {{signoff}} on its own line (replaced with sender's name at send time)."
            }
          },
          required: ["subject", "body"]
        }
      }
    elsif @step == "accept"
      # Accept emails are fresh welcome emails — subject is required
      {
        name: "write_outreach_email",
        description: "Write a warm welcome/accept email for a new member.",
        input_schema: {
          type: "object",
          properties: {
            subject: {
              type: "string",
              description: "Fresh subject line for the welcome email. Warm and celebratory."
            },
            body: {
              type: "string",
              description: "The welcome email body. 150-300 words. Plain text."
            }
          },
          required: ["subject", "body"]
        }
      }
    else
      # All other steps reply in-thread (no new subject needed, but allow override)
      {
        name: "write_outreach_email",
        description: "Write a terse outreach email for the conversational onboarding flow.",
        input_schema: {
          type: "object",
          properties: {
            subject: {
              type: "string",
              description: "Email subject line. Optional for reply-style emails. Leave empty to use Re: threading."
            },
            body: {
              type: "string",
              description: "The email body. 40-60 words max for step emails. Plain text. Must end with the literal text {{signoff}} on its own line (replaced with sender's name at send time)."
            }
          },
          required: ["body"]
        }
      }
    end
  end
end
