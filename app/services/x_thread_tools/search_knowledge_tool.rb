module XThreadTools
  class SearchKnowledgeTool < BaseTool
    def self.name
      "search_knowledge"
    end

    def self.description
      "Search the Garry's List knowledge base for articles, tweets, and blog posts related to a topic. " \
      "Use this to find background material, supporting evidence, or related content for the thread."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query (topic, keywords, or question)" },
          limit: { type: "integer", description: "Max results (1-10, default 5)" },
          source_type: {
            type: "string",
            enum: %w[tweet article blog_post],
            description: "Filter by content type"
          }
        },
        required: ["query"]
      }
    end

    def call(input)
      query = input["query"] || input[:query]
      return "Please provide a search query." if query.blank?

      limit = (input["limit"] || input[:limit] || 5).to_i.clamp(1, 10)
      source_type = input["source_type"] || input[:source_type]

      scope = ContentChunk.all
      if source_type.present?
        source_ids = ContentSource.where(source_type: source_type).select(:id)
        scope = scope.where(content_source_id: source_ids)
      end

      chunks = scope.search(query, limit: limit)
      return "No relevant content found for: #{query}" if chunks.empty?

      results = chunks.map do |chunk|
        source = chunk.content_source
        type = source&.source_type || "unknown"
        title = source&.title.presence || source&.source_url.to_s.truncate(80)
        "---\n[#{type}] #{title}\n#{chunk.chunk_text.truncate(500)}"
      end

      "Found #{chunks.length} result(s):\n\n#{results.join("\n\n")}"
    end
  end
end
