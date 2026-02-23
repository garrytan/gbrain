module XThreadTools
  class ExaWebSearchTool < BaseTool
    MAX_SEARCHES = 5

    def self.name
      "exa_web_search"
    end

    def self.description
      "Search the web for articles, data, and context beyond X/Twitter. " \
      "Use this to find: news articles, research papers, Wikipedia context, blog posts, " \
      "or data sources that support your thread's argument. Limited to 5 searches per thread design."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query (topic, keywords, question)" }
        },
        required: ["query"]
      }
    end

    # Injected by XThreadDesignerService to share a capped instance
    attr_writer :exa_service

    def call(input)
      query = input["query"] || input[:query]
      return "Please provide a search query." if query.blank?

      return "Exa search service not available." unless @exa_service

      @search_count ||= 0
      @search_count += 1
      if @search_count > MAX_SEARCHES
        return "Web search limit reached (#{MAX_SEARCHES}). Use the results you already have."
      end

      results = @exa_service.search(
        query: query,
        num_results: 3,
        contents: { summary: true }
      )

      return "No web results found for: #{query}" if results.empty?

      formatted = results.map do |r|
        parts = ["---"]
        parts << "**#{r[:title]}**" if r[:title].present?
        parts << r[:url] if r[:url].present?
        parts << r[:summary].to_s.truncate(500) if r[:summary].present?
        parts.join("\n")
      end

      "Found #{results.length} web result(s):\n\n#{formatted.join("\n\n")}"
    rescue ExaService::Error => e
      "Web search failed: #{e.message}"
    end
  end
end
