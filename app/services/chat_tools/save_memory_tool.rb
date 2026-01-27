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

      Rails.logger.info("[SaveMemoryTool] Attempting to save memory for user #{user.id}")
      Rails.logger.info("[SaveMemoryTool] Input: type=#{input['memory_type']}, category=#{input['category']}, content='#{input['content']&.truncate(100)}'")

      # Check if this supersedes an existing memory
      if input["supersedes_memory_about"].present?
        existing = find_memory_to_supersede(input["supersedes_memory_about"])
        if existing
          Rails.logger.info("[SaveMemoryTool] Superseding existing memory #{existing.id}")
          new_memory = existing.supersede_with!(
            input["content"],
            source_context: input["source_context"]
          )
          return "Updated memory: replaced '#{existing.content.truncate(50)}' with new information"
        end
      end

      # Check for similar existing memory to reinforce
      similar = find_similar_memory(input["content"], input["category"])
      if similar
        Rails.logger.info("[SaveMemoryTool] Found similar memory #{similar.id}: '#{similar.content.truncate(50)}'")
        if memory_is_similar_enough?(similar.content, input["content"])
          Rails.logger.info("[SaveMemoryTool] Memory is similar enough - reinforcing instead of creating new")
          similar.reinforce!(new_confidence: input["confidence"])
          return "Reinforced existing memory (confidence now #{similar.confidence}%): #{similar.content.truncate(80)}"
        else
          Rails.logger.info("[SaveMemoryTool] Memory found but not similar enough - creating new")
        end
      else
        Rails.logger.info("[SaveMemoryTool] No similar memory found - creating new")
      end

      # Create new memory
      memory = user.memories.create!(
        memory_type: input["memory_type"],
        category: input["category"],
        content: input["content"],
        source_context: input["source_context"],
        confidence: input["confidence"] || 50
      )

      Rails.logger.info("[SaveMemoryTool] Created new memory #{memory.id}")

      # Sync to channel preference for issue/politician memories (non-blocking)
      if %w[issue politician].include?(input["category"])
        begin
          sync_memory_to_channel_preference(memory)
        rescue StandardError => e
          Rails.logger.warn("[SaveMemoryTool] Channel sync failed (non-blocking): #{e.message}")
        end
      end

      "Saved new #{input['memory_type']}: #{memory.content.truncate(80)}"
    rescue StandardError => e
      Rails.logger.error("[SaveMemoryTool] Error: #{e.class}: #{e.message}")
      Rails.logger.error(e.backtrace.first(5).join("\n"))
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

      # In tests or when embeddings unavailable, use word-based similarity
      if Rails.env.test?
        # Find first memory with significant word overlap
        return scope.find { |m| memory_is_similar_enough?(m.content, content) }
      end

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

    def sync_memory_to_channel_preference(memory)
      return unless memory.category.in?(%w[issue politician])

      # Try to find a matching channel
      channel = Channel.find_for_issue(memory.content)
      return unless channel

      # Only sync if channel type matches memory category
      return if memory.category == "issue" && !channel.issue?
      return if memory.category == "politician" && !channel.politician?

      # Infer stance from memory content
      stance = infer_stance_from_memory(memory)

      UserChannelPreference.upsert_preference(
        user: user,
        channel: channel,
        stance: stance,
        confidence: memory.confidence,
        source: "memory",
        reasoning: memory.source_context
      )
      Rails.logger.info("[SaveMemoryTool] Synced memory #{memory.id} to channel #{channel.id} with stance '#{stance}'")
    rescue StandardError => e
      Rails.logger.warn("[SaveMemoryTool] Failed to sync memory to channel: #{e.message}")
    end

    def infer_stance_from_memory(memory)
      content = memory.content.downcase

      if content.match?(/\b(support|favor|pro|yes|agree|love|want more|admire|like)\b/)
        "support"
      elsif content.match?(/\b(oppose|against|anti|no|disagree|hate|don't want|dislike|concerns about)\b/)
        "oppose"
      elsif content.match?(/\b(interested|curious|learning|watching)\b/)
        "interested"
      else
        "interested"  # Default to interested if unclear
      end
    end
  end
end
