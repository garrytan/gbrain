class ProfileSummaryService
  def initialize(user)
    @user = user
    @profile = user.political_profile
  end

  def generate_summary!
    return nil unless @profile.present?
    return nil if @profile.completeness_score < 20

    summary = generate_summary_text
    @profile.update!(
      profile_summary: summary,
      summary_updated_at: Time.current
    )

    summary
  end

  def needs_update?
    return true if @profile&.profile_summary.blank?
    return true if @profile.summary_updated_at.blank?
    return true if @profile.summary_updated_at < @profile.updated_at

    false
  end

  private

  def generate_summary_text
    prompt = build_prompt
    response = call_llm(prompt)
    response&.strip
  end

  def build_prompt
    parts = ["Write a 2-3 sentence summary of this person's political identity and goals. Be concise and specific.\n"]

    if @profile.political_origin_story.present?
      parts << "How they got into politics: #{@profile.political_origin_story}"
    end

    if @profile.garrys_list_motivation.present?
      parts << "What brought them here: #{@profile.garrys_list_motivation}"
    end

    if @profile.political_goals.present?
      parts << "Their goals: #{@profile.political_goals}"
    end

    if @profile.issue_positions.present? && @profile.issue_positions.any?
      positions = @profile.issue_positions.map do |p|
        "#{p['issue']}: #{p['stance']}"
      end
      parts << "Key positions: #{positions.join('; ')}"
    end

    if @profile.admired_politicians.present? && @profile.admired_politicians.any?
      names = @profile.admired_politicians.map { |p| p["name"] }
      parts << "Politicians they admire: #{names.join(', ')}"
    end

    # Include relevant memories
    memories = @user.memories.active.high_confidence.limit(5)
    if memories.any?
      memory_text = memories.map(&:content).join("; ")
      parts << "Other context: #{memory_text}"
    end

    parts.join("\n\n")
  end

  def call_llm(prompt)
    client = Anthropic::Client.new

    response = client.messages.create(
      model: "claude-sonnet-4-20250514",
      max_tokens: 200,
      messages: [
        { role: "user", content: prompt }
      ],
      system: "You are summarizing a user's political profile for use as context in future conversations. Be concise, accurate, and capture their key motivations and positions."
    )

    response.content.first&.text
  rescue StandardError => e
    Rails.logger.error("ProfileSummaryService LLM error: #{e.message}")
    nil
  end
end
