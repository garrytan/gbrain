module ChatTools
  class SearchKnowledgeTool < BaseTool
    def self.name
      "search_knowledge"
    end

    def self.description
      "Search Garry's List knowledge base (blog posts, articles, policy analysis, endorsement reasoning) for relevant information. Use this when you need background on issues, policies, or to find supporting context for answering questions."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "What to search for (e.g., 'housing policy', 'crime statistics', 'Matt Dorsey record')"
          },
          limit: {
            type: "integer",
            description: "Number of results to return (1-10, default 5)"
          }
        },
        required: ["query"]
      }
    end

    def call(input)
      query = input["query"] || input[:query]
      limit = (input["limit"] || input[:limit] || 5).to_i.clamp(1, 10)

      return "Please provide a search query." if query.blank?

      chunks = ContentChunk.search(query, limit: limit)

      if chunks.empty?
        return "No relevant content found in the knowledge base for: \"#{query}\""
      end

      results = chunks.map.with_index do |chunk, i|
        source = chunk.content_source
        <<~RESULT
          **[#{i + 1}] #{source.title || 'Untitled'}** (#{source.source_type})
          #{chunk.chunk_text}
          Source: #{source.source_url}
        RESULT
      end

      <<~OUTPUT
        Found #{chunks.length} relevant result(s) for "#{query}":

        #{results.join("\n---\n\n")}
      OUTPUT
    rescue => e
      Rails.logger.error("SearchKnowledgeTool error: #{e.message}")
      "Error searching knowledge base. Please try again."
    end
  end
end
