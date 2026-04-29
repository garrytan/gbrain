class ApplicantChannelAssigner
  include VerboseLogging

  class Error < StandardError; end

  TOOL_DEFINITION = {
    name: "assign_channels",
    description: "Assign topic channels with stances based on the applicant's interests, essays, and social media activity.",
    input_schema: {
      type: "object",
      properties: {
        channels: {
          type: "array",
          description: "Array of channel assignments for this applicant",
          items: {
            type: "object",
            properties: {
              channel_name: { type: "string", description: "Name of the topic channel (e.g. 'housing', 'public_safety', 'criminal_justice')" },
              stance: { type: "string", enum: %w[support oppose interested neutral], description: "User's stance toward this topic" },
              confidence: { type: "integer", description: "Confidence in this assignment (0-100)" },
              reasoning: { type: "string", description: "Brief explanation of why this channel/stance was assigned" }
            },
            required: %w[channel_name stance confidence reasoning]
          }
        }
      },
      required: ["channels"]
    }
  }.freeze

  SYSTEM_PROMPT = <<~PROMPT
    You are analyzing a membership application for Garry's List, a civic engagement community
    for the Bay Area and California. Based on the applicant's essays and social media activity,
    identify which topic channels they care about and their stance on each.

    Available channels (use these exact names):
    - housing: Housing policy, zoning reform, YIMBY/NIMBY
    - public_safety: Crime, law enforcement, policing
    - criminal_justice: District Attorney, prosecution policy
    - merit_excellence: Meritocracy, educational excellence, standardized testing
    - techno_optimism: Tech progress, innovation, AI, energy abundance

    Stances:
    - support: Actively supports this issue area (pro-housing, pro-safety, etc.)
    - oppose: Actively opposes the mainstream position in this channel
    - interested: Mentions or follows this topic but no clear stance
    - neutral: Tangentially related, weak signal

    Rules:
    - Only assign channels where there is real signal in the text
    - Don't assign channels just because a topic is vaguely mentioned
    - Confidence reflects how strong the signal is: 30-50 = weak, 51-70 = moderate, 71-100 = strong
    - Most applicants will have 1-4 relevant channels
    - It's OK to return an empty array if no clear channel signals exist
  PROMPT

  def initialize(user)
    @user = user
    @membership = user.membership
  end

  def assign!
    log "[ApplicantChannelAssigner:#{@user.id}].assign! - starting"

    context = build_context
    if context.blank?
      log "[ApplicantChannelAssigner:#{@user.id}].assign! - no context available, skipping"
      return []
    end

    assignments = call_llm(context)
    create_preferences(assignments)

    log "[ApplicantChannelAssigner:#{@user.id}].assign! - created #{assignments.size} channel preferences"
    assignments
  rescue StandardError => e
    log "[ApplicantChannelAssigner:#{@user.id}].assign! - error: #{e.class} #{e.message}"
    Rails.logger.error("[ApplicantChannelAssigner] Failed for user ##{@user.id}: #{e.class} - #{e.message}")
    []
  end

  private

  def build_context
    parts = []

    if @membership
      parts << "## Application Essays" if essay_fields.any? { |f| @membership.send(f).present? }

      essay_fields.each do |field|
        value = @membership.send(field)
        next if value.blank?
        parts << "### #{field.to_s.humanize}"
        parts << value
        parts << ""
      end

      if @membership.civic_issues_selected.present?
        parts << "### Selected Civic Issues"
        parts << @membership.civic_issues_selected.join(", ")
        parts << ""
      end
    end

    # X/Twitter data from screening snapshot
    screening = @user.applicant_screening
    if screening&.profile_snapshot&.dig("x", "tweets").present?
      tweets = screening.profile_snapshot.dig("x", "tweets")
      if tweets.any?
        parts << "## Recent Tweets"
        tweets.first(20).each do |tweet|
          parts << "- #{tweet['text']&.truncate(280)}"
        end
        parts << ""
      end
    end

    parts.join("\n")
  end

  def essay_fields
    %i[why_join civic_issues grew_up civic_anger_story most_broken influential_leader]
  end

  def call_llm(context)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    response = adapter.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: context }],
      tools: [TOOL_DEFINITION],
      tool_choice: { type: "tool", name: "assign_channels" }
    )

    parse_response(response)
  end

  def parse_response(response)
    tool_uses = response[:tool_use] || response["tool_use"]
    return [] unless tool_uses&.any?

    tool_use = tool_uses.first
    input = tool_use[:input] || tool_use["input"]
    return [] unless input

    channels = input[:channels] || input["channels"]
    return [] unless channels.is_a?(Array)

    channels
  end

  def create_preferences(assignments)
    assignments.each do |assignment|
      channel_name = assignment[:channel_name] || assignment["channel_name"]
      stance = assignment[:stance] || assignment["stance"]
      confidence = assignment[:confidence] || assignment["confidence"]
      reasoning = assignment[:reasoning] || assignment["reasoning"]

      # Membership applications are GL-only by product domain. Pin channel
      # resolution to Newsroom.default so RA-named channels aren't accidentally
      # picked up if the applicant flow ever expands.
      channel = Channel.find_for_issue(channel_name, newsroom: Newsroom.default)
      next unless channel
      next if channel.ignored?

      UserChannelPreference.upsert_preference(
        user: @user,
        channel: channel,
        stance: stance,
        confidence: [confidence.to_i, 100].min,
        source: "profile_issue",
        reasoning: reasoning
      )
    end
  end
end
