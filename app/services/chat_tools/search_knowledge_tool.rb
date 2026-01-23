module ChatTools
  class SearchKnowledgeTool < BaseTool
    # Thread-local storage for tracking cited sources during a request
    def self.cited_source_ids
      Thread.current[:chat_cited_source_ids] ||= []
    end

    def self.clear_cited_sources!
      Thread.current[:chat_cited_source_ids] = []
    end

    def self.add_cited_sources(ids)
      Thread.current[:chat_cited_source_ids] ||= []
      Thread.current[:chat_cited_source_ids].concat(ids.map(&:to_i)).uniq!
    end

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

      # Group chunks by source, preserving order of first appearance
      sources_with_chunks = {}
      chunks.each do |chunk|
        source = chunk.content_source
        sources_with_chunks[source.id] ||= { source: source, chunks: [] }
        sources_with_chunks[source.id][:chunks] << chunk
      end

      # Track the source IDs in order
      source_ids = sources_with_chunks.keys
      self.class.add_cited_sources(source_ids)

      # Format results grouped by source with citation numbers
      results = sources_with_chunks.values.map.with_index do |data, i|
        source = data[:source]
        chunk_texts = data[:chunks].map(&:chunk_text).join("\n\n")
        <<~RESULT
          **[#{i + 1}] #{source.title || 'Untitled'}** (#{source.source_type})
          #{chunk_texts}
        RESULT
      end

      citation_guide = sources_with_chunks.values.map.with_index do |data, i|
        "[#{i + 1}] = #{data[:source].title || 'Untitled'}"
      end.join(", ")

      <<~OUTPUT
        Found #{sources_with_chunks.length} source(s) for "#{query}":

        #{results.join("\n---\n\n")}

        **To cite**: #{citation_guide}
      OUTPUT
    rescue => e
      Rails.logger.error("SearchKnowledgeTool error: #{e.message}")
      "Error searching knowledge base. Please try again."
    end
  end
end
