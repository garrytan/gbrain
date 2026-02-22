module XThreadTools
  class SearchGarryTakesTool < BaseTool
    def self.name
      "search_garry_takes"
    end

    def self.description
      "Search for Garry Tan's prior tweets and positions on a topic. " \
      "Returns full tweet text with engagement metrics. Use this to find prior takes " \
      "that could be quoted or referenced in the thread."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Topic to search for in Garry's tweets" },
          limit: { type: "integer", description: "Max results (1-10, default 5)" }
        },
        required: ["query"]
      }
    end

    def call(input)
      query = input["query"] || input[:query]
      return "Please provide a search query." if query.blank?

      limit = (input["limit"] || input[:limit] || 5).to_i.clamp(1, 10)

      # Search Garry's tweets via ContentChunk (RAG)
      garry_source_ids = ContentSource.where(source_type: "tweet")
        .joins("INNER JOIN content_bundles ON content_sources.id = content_bundles.root_content_source_id")
        .joins("INNER JOIN x_posts ON x_posts.content_bundle_id = content_bundles.id")
        .where(x_posts: { author_username: "garrytan" })
        .select(:id)

      chunks = ContentChunk.where(content_source_id: garry_source_ids)
        .search(query, limit: limit)

      return "No Garry takes found for: #{query}" if chunks.empty?

      results = chunks.map do |chunk|
        source = chunk.content_source
        url = source&.source_url
        "---\n@garrytan: #{chunk.chunk_text.truncate(500)}\n#{url}"
      end

      "Found #{chunks.length} Garry take(s):\n\n#{results.join("\n\n")}"
    end
  end
end
