module XThreadTools
  class GrokXSearchTool < BaseTool
    def self.name
      "grok_x_search"
    end

    def self.description
      "Real-time X/Twitter search powered by Grok. Search for tweets by any user, topic, or date range. " \
      "Use this to find: quote-tweet targets, viral counter-arguments to address, supporting evidence from allies, " \
      "or recent news tweets related to the article topic. Limited to 10 searches per thread design."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query (topic, keywords)" },
          handles: {
            type: "array",
            items: { type: "string" },
            description: "Filter to specific X handles (max 10, e.g. ['elonmusk', 'sfstandard'])"
          },
          from_date: { type: "string", description: "Start date (YYYY-MM-DD)" },
          to_date: { type: "string", description: "End date (YYYY-MM-DD)" }
        },
        required: ["query"]
      }
    end

    # Injected by XThreadDesignerService to share a capped instance
    attr_writer :grok_service

    def call(input)
      query = input["query"] || input[:query]
      return "Please provide a search query." if query.blank?

      return "Grok search service not available." unless @grok_service

      handles = input["handles"] || input[:handles]
      from_date = input["from_date"] || input[:from_date]
      to_date = input["to_date"] || input[:to_date]

      results = @grok_service.x_search(
        query: query,
        handles: handles,
        from_date: from_date,
        to_date: to_date
      )

      return "No tweets found for: #{query}" if results.empty?

      formatted = results.map do |r|
        "---\n@#{r[:author]}: #{r[:text].to_s.truncate(300)}\n#{r[:url]}"
      end

      "Found #{results.length} tweet(s):\n\n#{formatted.join("\n\n")}"
    end
  end
end
