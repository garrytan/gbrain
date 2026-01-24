module ChatTools
  class SaveMemoryTool < BaseTool
    def self.name
      "save_memory"
    end

    def self.description
      <<~DESC
        Save an insight, preference, fact, or correction about the user that isn't part of their core political profile but is useful to remember.
        Use this for:
        - Personal facts (where they live, their profession, family situation)
        - Behavioral preferences (how they like information presented)
        - Insights about their thinking patterns
        - Corrections to previous assumptions
      DESC
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          memory_type: {
            type: "string",
            enum: %w[insight preference fact correction],
            description: "Type of memory: insight (understanding about them), preference (how they like things), fact (concrete information), correction (updates a previous understanding)"
          },
          category: {
            type: "string",
            enum: %w[issue politician group personal behavior],
            description: "Category of the memory"
          },
          content: {
            type: "string",
            description: "The memory content - what you learned about the user"
          },
          source_context: {
            type: "string",
            description: "Brief context about how you learned this (optional)"
          },
          confidence: {
            type: "integer",
            description: "How confident (0-100), default 50"
          },
          supersedes_memory_about: {
            type: "string",
            description: "If this corrects a previous memory, describe what it corrects"
          }
        },
        required: %w[memory_type content]
      }
    end

    def call(input)
      # Normalize input to handle both string and symbol keys
      input = input.with_indifferent_access

      # Check if this supersedes an existing memory
      if input["supersedes_memory_about"].present?
        existing = find_memory_to_supersede(input["supersedes_memory_about"])
        if existing
          new_memory = existing.supersede_with!(
            input["content"],
            source_context: input["source_context"]
          )
          return "Updated memory: replaced '#{existing.content.truncate(50)}' with new information"
        end
      end

      # Check for similar existing memory to reinforce
      similar = find_similar_memory(input["content"], input["category"])
      if similar && memory_is_similar_enough?(similar.content, input["content"])
        similar.reinforce!(new_confidence: input["confidence"])
        return "Reinforced existing memory (confidence now #{similar.confidence}%): #{similar.content.truncate(80)}"
      end

      # Create new memory
      memory = user.memories.create!(
        memory_type: input["memory_type"],
        category: input["category"],
        content: input["content"],
        source_context: input["source_context"],
        confidence: input["confidence"] || 50
      )

      # Invalidate feed cache so next feed load reflects new memories
      UserFeedService.invalidate_cache(user)

      "Saved new #{input['memory_type']}: #{memory.content.truncate(80)}"
    rescue StandardError => e
      Rails.logger.error("SaveMemoryTool error: #{e.message}")
      "Error saving memory: #{e.message}"
    end

    private

    def find_memory_to_supersede(description)
      user.memories.active.find_each do |memory|
        return memory if memory.content.downcase.include?(description.downcase)
      end
      nil
    end

    def find_similar_memory(content, category)
      scope = user.memories.active
      scope = scope.by_category(category) if category.present?

      # Try semantic search first
      results = UserMemory.search_for_user(user, content, limit: 1)
      results.first
    end

    def memory_is_similar_enough?(existing_content, new_content)
      # Simple heuristic - if they share significant words, consider similar
      existing_words = existing_content.downcase.split(/\W+/).select { |w| w.length > 3 }.to_set
      new_words = new_content.downcase.split(/\W+/).select { |w| w.length > 3 }.to_set

      overlap = (existing_words & new_words).size
      min_size = [existing_words.size, new_words.size].min

      return false if min_size == 0
      overlap.to_f / min_size > 0.5
    end
  end
end
