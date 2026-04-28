module PostWriterTools
  class SearchKnowledgeTool < BaseTool
    def self.name = "search_knowledge"

    def self.description
      "Search this newsroom's knowledge base for facts, prior coverage, or source material. " \
      "Use when the admin's feedback implies a factual gap or you need to find supporting evidence."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query — specific names, claims, or topics" },
          limit: { type: "integer", description: "Max results (default 5, max 10)" }
        },
        required: ["query"]
      }
    end

    def call(input)
      query = input["query"]
      return "Please provide a search query." if query.blank?

      limit = (input["limit"] || 5).to_i.clamp(1, 10)
      chunks = ContentChunk.hybrid_search(query, limit: limit, newsroom: @post.newsroom)

      if chunks.empty?
        "No results found for: #{query}"
      else
        chunks.map do |chunk|
          source = chunk.content_source
          "**#{source&.title}** (#{source&.source_type}, #{source&.source_url})\n#{chunk.chunk_text&.truncate(300)}"
        end.join("\n\n---\n\n")
      end
    rescue => e
      "Search error: #{e.message}"
    end
  end
end
