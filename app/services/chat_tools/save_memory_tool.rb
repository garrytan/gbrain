module ChatTools
  class SaveMemoryTool < BaseTool
    def self.name
      "save_memory"
    end

    def self.description
      <<~DESC
        Save memorable things about the user that make them a distinctive individual.

        SAVE MEMORIES WHEN THE USER:
        - Tells a personal story or explains something about themselves
        - Shares what they care about (values, causes, passions)
        - Reveals unique or unusual facts about themselves
        - Says something unusually smart, insightful, or clever
        - Says something genuinely funny or witty
        - Makes an interesting or surprising observation
        - Connects ideas in ways that show depth of thought
        - Asks about or shows interest in a specific topic (links to channels)

        ACTIVATION SIGNALS (HIGH VALUE - always save these):
        - First-time voter signals ("I've never voted before but...")
        - First-time donor signals ("I've never donated but...")
        - Event hosting potential ("I might throw an event...")
        - Social influence ("I convinced my friend to...", "I've been telling everyone...")
        - Event attendance ("I went to a town hall...")
        - Empowerment signals ("I feel like I can actually...")
        - Local engagement ("My supervisor did X...")

        PRODUCT FEEDBACK (always save):
        - What they think of Garry Tan
        - Their experience with Garry's List
        - How they found us
        - Feature requests or confusion points
        - Testimonials or positive statements

        DON'T SAVE:
        - Generic small talk
        - Things that could apply to anyone
        - Repeated information already in their profile
        - Children's names or identifying details about minors (save general facts like "has two kids" or "has a school-age daughter" instead — schools are OK to save if the user volunteered it)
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
            enum: %w[issue politician group personal behavior voting civic influence product expertise commitment relationship],
            description: "Category: issue/politician/group (political topics), personal/behavior (about them), voting (registration/turnout), civic (donations/events/volunteering), influence (social reach/leadership), product (Garry's List feedback), expertise (deep specific knowledge), commitment (specific action they said they'll do), relationship (knows a specific person or organization)"
          },
          content: {
            type: "string",
            description: "The memory content - what you learned about the user"
          },
          channel_name: {
            type: "string",
            description: "If related to a political issue or politician, the channel name (e.g., 'housing', 'homelessness', 'Scott Wiener')"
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

      # Find channel to link memory to
      channel = find_channel_for_memory(input)

      # Create new memory
      memory = user.memories.create!(
        memory_type: input["memory_type"],
        category: input["category"],
        content: input["content"],
        source_context: input["source_context"],
        confidence: input["confidence"] || 50,
        channel: channel
      )

      Rails.logger.info("[SaveMemoryTool] Created new memory #{memory.id}#{channel ? " linked to channel #{channel.id} (#{channel.name})" : ''}")

      # Only sync to channel preference if explicit stance detected (support/oppose)
      # Don't create preferences for mere interest/curiosity
      if channel && explicit_stance_in_content?(input["content"])
        begin
          sync_memory_to_channel_preference(memory)
        rescue StandardError => e
          Sentry.capture_exception(e, level: :warning, extra: { memory_id: memory.id, channel_id: channel&.id })
          Rails.logger.warn("[SaveMemoryTool] Channel sync failed (non-blocking): #{e.message}")
        end
      end

      "Saved new #{input['memory_type']}: #{memory.content.truncate(80)}"
    rescue StandardError => e
      Rails.logger.error("[SaveMemoryTool] Error: #{e.class}: #{e.message}")
      Rails.logger.error(e.backtrace.join("\n"))
      Sentry.capture_exception(e)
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

    def find_channel_for_memory(input)
      # Try explicit channel_name first. Channel resolution is newsroom-scoped
      # so a memory saved by an RA user about "housing" never matches a GL
      # housing channel (channels are per-newsroom post-PR-942).
      if input["channel_name"].present?
        channel = Channel.find_for_issue(input["channel_name"], newsroom: newsroom)
        return channel if channel
      end

      # For issue/politician categories, try to find channel from content
      category = input["category"].to_s
      if %w[issue politician].include?(category)
        return Channel.find_for_issue(input["content"], newsroom: newsroom)
      end

      nil
    end

    def explicit_stance_in_content?(content)
      return false if content.blank?

      # More strict matching - only clear support/oppose statements
      # NOT just mentions or questions about a topic
      content.downcase.match?(
        /\b(i support|i oppose|i'm for|i'm against|i agree with|i disagree with|i love|i hate|i'm pro-|i'm anti-)\b/
      )
    end

    def sync_memory_to_channel_preference(memory)
      # Use the channel already linked to the memory
      channel = memory.channel
      return unless channel

      # Only sync if channel type matches memory category
      return if memory.category == "issue" && !channel.issue?
      return if memory.category == "politician" && !channel.politician?

      # Infer stance from memory content - only support/oppose, no "interested" default
      stance = infer_explicit_stance(memory.content)
      return unless stance  # Don't sync if no explicit stance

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

    def infer_explicit_stance(content)
      return nil if content.blank?
      content = content.downcase

      if content.match?(/\b(i support|i'm for|i agree|i love|i'm pro-|want more)\b/)
        "support"
      elsif content.match?(/\b(i oppose|i'm against|i disagree|i hate|i'm anti-|don't want)\b/)
        "oppose"
      else
        nil  # No explicit stance - don't create a preference
      end
    end
  end
end
