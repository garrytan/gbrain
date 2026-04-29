module ChatTools
  class UpdateProfileTool < BaseTool
    def self.name
      "update_user_profile"
    end

    def self.description
      <<~DESC
        Update the user's political profile when they share information about their political identity, values, or goals.
        Use this when the user tells you:
        - Why they got into politics (origin story)
        - What brought them to Garry's List
        - Their political goals
        - Their stance on specific issues (with reasoning)
        - Politicians they admire or dislike (with reasons)
      DESC
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          field: {
            type: "string",
            enum: %w[political_origin_story garrys_list_motivation political_goals],
            description: "Which narrative field to update"
          },
          value: {
            type: "string",
            description: "The value to set for the field"
          },
          issue_position: {
            type: "object",
            description: "Add or update an issue position",
            properties: {
              issue: { type: "string", description: "The issue (e.g., 'housing', 'public_safety')" },
              stance: { type: "string", description: "Their stance on the issue" },
              reasoning: { type: "string", description: "Why they hold this position" },
              confidence: { type: "integer", description: "How confident (0-100), default 70" }
            },
            required: %w[issue stance]
          },
          admired_politician: {
            type: "object",
            description: "Add a politician they admire",
            properties: {
              name: { type: "string" },
              reasons: { type: "string" },
              confidence: { type: "integer" }
            },
            required: %w[name reasons]
          },
          disliked_politician: {
            type: "object",
            description: "Add a politician they dislike",
            properties: {
              name: { type: "string" },
              reasons: { type: "string" },
              confidence: { type: "integer" }
            },
            required: %w[name reasons]
          }
        },
        required: []
      }
    end

    def call(input)
      # Normalize input to handle both string and symbol keys
      input = input.deep_transform_keys(&:to_s)

      profile = user.ensure_political_profile
      updates = []

      # Handle narrative field updates
      if input["field"].present? && input["value"].present?
        field = input["field"]
        if %w[political_origin_story garrys_list_motivation political_goals].include?(field)
          profile.update!(field => input["value"])
          updates << "Updated #{field.humanize.downcase}"
        end
      end

      # Handle issue position
      if input["issue_position"].present?
        pos = input["issue_position"]
        profile.add_issue_position(
          issue: pos["issue"],
          stance: pos["stance"],
          reasoning: pos["reasoning"],
          confidence: pos["confidence"] || 70
        )
        updates << "Recorded position on #{pos['issue']}"

        # Sync to channel preference if matching channel exists
        sync_issue_to_channel_preference(
          issue: pos["issue"],
          stance: pos["stance"],
          reasoning: pos["reasoning"],
          confidence: pos["confidence"] || 70
        )
      end

      # Handle admired politician
      if input["admired_politician"].present?
        pol = input["admired_politician"]
        profile.add_admired_politician(
          name: pol["name"],
          reasons: pol["reasons"],
          confidence: pol["confidence"] || 70
        )
        updates << "Noted admiration for #{pol['name']}"

        # Sync to channel preference if matching channel exists
        sync_politician_to_channel_preference(
          name: pol["name"],
          stance: "support",
          reasoning: pol["reasons"],
          confidence: pol["confidence"] || 70
        )
      end

      # Handle disliked politician
      if input["disliked_politician"].present?
        pol = input["disliked_politician"]
        profile.add_disliked_politician(
          name: pol["name"],
          reasons: pol["reasons"],
          confidence: pol["confidence"] || 70
        )
        updates << "Noted concerns about #{pol['name']}"

        # Sync to channel preference if matching channel exists
        sync_politician_to_channel_preference(
          name: pol["name"],
          stance: "oppose",
          reasoning: pol["reasons"],
          confidence: pol["confidence"] || 70
        )
      end

      profile.update_completeness_score!

      if updates.any?
        "Profile updated: #{updates.join(', ')}. Completeness: #{profile.completeness_score}%"
      else
        "No profile updates made - provide field/value or structured data"
      end
    rescue StandardError => e
      Rails.logger.error("UpdateProfileTool error: #{e.message}")
      "Error updating profile: #{e.message}"
    end

    private

    def sync_issue_to_channel_preference(issue:, stance:, reasoning:, confidence:)
      # Newsroom-scoped: an RA user's profile issue maps to RA channels, never
      # to GL's identically-named channel.
      channel = Channel.find_for_issue(issue, newsroom: newsroom)
      return unless channel&.issue?

      # Map stance text to preference stance
      preference_stance = infer_stance_from_text(stance)

      UserChannelPreference.upsert_preference(
        user: user,
        channel: channel,
        stance: preference_stance,
        confidence: confidence,
        source: "profile_issue",
        reasoning: reasoning
      )
      Rails.logger.info("[UpdateProfileTool] Synced issue '#{issue}' to channel #{channel.id} with stance '#{preference_stance}'")
    rescue StandardError => e
      Rails.logger.warn("[UpdateProfileTool] Failed to sync issue to channel: #{e.message}")
    end

    def sync_politician_to_channel_preference(name:, stance:, reasoning:, confidence:)
      channel = Channel.find_for_issue(name, newsroom: newsroom)
      return unless channel&.politician?

      UserChannelPreference.upsert_preference(
        user: user,
        channel: channel,
        stance: stance,
        confidence: confidence,
        source: "profile_politician",
        reasoning: reasoning
      )
      Rails.logger.info("[UpdateProfileTool] Synced politician '#{name}' to channel #{channel.id} with stance '#{stance}'")
    rescue StandardError => e
      Rails.logger.warn("[UpdateProfileTool] Failed to sync politician to channel: #{e.message}")
    end

    def infer_stance_from_text(stance_text)
      normalized = stance_text.to_s.downcase

      if normalized.match?(/\b(support|favor|pro|yes|agree|love|want more|need more)\b/)
        "support"
      elsif normalized.match?(/\b(oppose|against|anti|no|disagree|hate|don't want|too much)\b/)
        "oppose"
      elsif normalized.match?(/\b(interested|curious|learning|watching)\b/)
        "interested"
      else
        "interested"  # Default to interested if unclear
      end
    end
  end
end
