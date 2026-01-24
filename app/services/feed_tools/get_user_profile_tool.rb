module FeedTools
  class GetUserProfileTool < BaseTool
    def self.name
      "get_user_profile"
    end

    def self.description
      "Get the current user's political profile and memories for personalization. Only available for logged-in users."
    end

    def self.input_schema
      {
        type: "object",
        properties: {}
      }
    end

    def call(_input)
      return nil unless user

      profile = user.political_profile
      {
        name: user.name,
        political_profile: profile ? {
          origin_story: profile.political_origin_story,
          goals: profile.political_goals,
          issue_positions: profile.issue_positions,
          admired_politicians: profile.admired_politicians&.map { |p| p["name"] },
          disliked_politicians: profile.disliked_politicians&.map { |p| p["name"] }
        } : nil,
        memories: user.memories.active.order(confidence: :desc).limit(15).pluck(:content),
        districts: {
          supervisor: user.supervisor_district,
          city: user.city
        }
      }
    end
  end
end
