module ChatTools
  class GetProfileContextTool < BaseTool
    def self.name
      "get_profile_context"
    end

    def self.description
      <<~DESC
        Load the user's political profile summary and recent memories for context.
        Use this at the start of conversations or when you need a refresher on who this user is.
        Returns their profile data and relevant memories.
      DESC
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          include_memories: {
            type: "boolean",
            description: "Include recent memories (default true)"
          },
          memory_limit: {
            type: "integer",
            description: "How many recent memories to include (default 10)"
          }
        },
        required: []
      }
    end

    def call(input)
      # Normalize input to handle both string and symbol keys
      input = input.with_indifferent_access

      include_memories = input["include_memories"] != false
      memory_limit = [input["memory_limit"] || 10, 20].min

      output = []

      # Profile section
      profile = user.political_profile
      if profile.present?
        output << "## User Political Profile"
        output << "Completeness: #{profile.completeness_score}%\n"

        if profile.profile_summary.present?
          output << "### Summary"
          output << profile.profile_summary
          output << ""
        end

        if profile.political_origin_story.present?
          output << "### Origin Story"
          output << profile.political_origin_story
          output << ""
        end

        if profile.political_goals.present?
          output << "### Political Goals"
          output << profile.political_goals
          output << ""
        end

        if profile.issue_positions.present? && profile.issue_positions.any?
          output << "### Issue Positions"
          profile.issue_positions.each do |pos|
            confidence = pos["confidence"].to_i >= 70 ? "" : " (uncertain)"
            output << "- **#{pos['issue']}**: #{pos['stance']}#{confidence}"
            output << "  Reasoning: #{pos['reasoning']}" if pos["reasoning"].present?
          end
          output << ""
        end

        if profile.admired_politicians.present? && profile.admired_politicians.any?
          output << "### Admired Politicians"
          profile.admired_politicians.each do |pol|
            output << "- **#{pol['name']}**: #{pol['reasons']}"
          end
          output << ""
        end

        if profile.disliked_politicians.present? && profile.disliked_politicians.any?
          output << "### Concerns About Politicians"
          profile.disliked_politicians.each do |pol|
            output << "- **#{pol['name']}**: #{pol['reasons']}"
          end
          output << ""
        end

        # Suggest next question
        next_q = profile.next_question
        if next_q
          output << "### Suggested Next Question"
          output << "Consider asking: \"#{next_q}\""
          output << ""
        end
      else
        output << "## No Profile Yet"
        output << "This user hasn't shared political profile information yet."
        output << "Start by asking about their political journey."
        output << ""
      end

      # Memories section
      if include_memories
        memories = user.memories.active.high_confidence.recent.limit(memory_limit)

        if memories.any?
          output << "## Recent Memories"
          memories.each do |memory|
            output << "- [#{memory.memory_type}/#{memory.category || 'general'}] #{memory.content}"
          end
        end
      end

      output.join("\n")
    rescue StandardError => e
      Rails.logger.error("GetProfileContextTool error: #{e.message}")
      "Error loading profile: #{e.message}"
    end
  end
end
