module PostWriterTools
  class SearchWebTool < BaseTool
    def self.name = "search_web"

    def self.description
      "Search the public web for information not in the knowledge base. " \
      "Use when the admin provides a specific claim or source to verify, or asks for external evidence."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          num_results: { type: "integer", description: "Number of results (1-5, default 3)" }
        },
        required: ["query"]
      }
    end

    def call(input)
      query = input["query"]
      return "Please provide a search query." if query.blank?

      num = (input["num_results"] || 3).to_i.clamp(1, 5)
      response = WebSearchService.search(query, num_results: num)
      results = response[:results] || []

      if results.empty?
        "No web results found for: #{query}"
      else
        results.map do |r|
          "**#{r[:title]}** (#{r[:url]})\n#{r[:content]&.truncate(400)}"
        end.join("\n\n---\n\n")
      end
    rescue => e
      "Web search error: #{e.message}"
    end
  end
end
