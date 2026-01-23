module ChatTools
  class RecallMemoriesTool < BaseTool
    def self.name
      "recall_memories"
    end

    def self.description
      <<~DESC
        Search the user's memories to find relevant context for the current conversation.
        Use this when the topic might relate to something you've previously learned about the user.
        Returns semantically similar memories ranked by relevance.
      DESC
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "What to search for in the user's memories"
          },
          category: {
            type: "string",
            enum: %w[issue politician group personal behavior],
            description: "Optional: filter by category"
          },
          limit: {
            type: "integer",
            description: "Maximum memories to return (default 5)"
          }
        },
        required: %w[query]
      }
    end

    def call(input)
      # Normalize input to handle both string and symbol keys
      input = input.with_indifferent_access

      limit = [input["limit"] || 5, 10].min

      memories = UserMemory.search_for_user(user, input["query"], limit: limit)

      if input["category"].present?
        memories = memories.select { |m| m.category == input["category"] }
      end

      if memories.empty?
        return "No relevant memories found for: #{input['query']}"
      end

      results = memories.map do |memory|
        {
          type: memory.memory_type,
          category: memory.category,
          content: memory.content,
          confidence: memory.confidence,
          last_reinforced: memory.last_reinforced_at&.to_date&.to_s
        }
      end

      format_results(results)
    rescue StandardError => e
      Rails.logger.error("RecallMemoriesTool error: #{e.message}")
      "Error searching memories: #{e.message}"
    end

    private

    def format_results(results)
      output = ["Found #{results.size} relevant memories:\n"]

      results.each_with_index do |r, i|
        confidence_label = case r[:confidence]
        when 0..40 then "uncertain"
        when 41..70 then "likely"
        else "confident"
        end

        output << "#{i + 1}. [#{r[:type]}/#{r[:category] || 'general'}] #{r[:content]}"
        output << "   Confidence: #{confidence_label} (#{r[:confidence]}%)"
      end

      output.join("\n")
    end
  end
end
