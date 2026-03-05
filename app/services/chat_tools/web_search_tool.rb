module ChatTools
  class WebSearchTool < BaseTool
    include RateLimiter
    include CitableResult

    def self.name
      "search_web"
    end

    def self.description
      "Search the public web for current information about any topic. " \
      "Use when the user asks about very recent events, breaking news, or topics " \
      "not covered by the knowledge base. ALWAYS try search_knowledge FIRST — " \
      "only use search_web if the knowledge base has no relevant results."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query — use specific names, policies, or events " \
                         "(e.g., 'SF mayor recall election 2026', not 'politics')"
          },
          num_results: {
            type: "integer",
            description: "Number of results (1-5, default 3)"
          },
          recency: {
            type: "string",
            enum: %w[day week month year],
            description: "How recent the results should be. Use 'day' for breaking news, " \
                         "'week' for recent events, 'month' for developments."
          }
        },
        required: ["query"]
      }
    end

    def call(input)
      query = input["query"] || input[:query]
      num_results = (input["num_results"] || input[:num_results] || 3).to_i.clamp(1, 5)
      recency = input["recency"] || input[:recency]

      return "Please provide a search query." if query.blank?

      max_per_hour = AppConstants.web_search[:chat_rate_limit_per_hour] || 10
      check_rate_limit!("web_search", max_per_hour: max_per_hour)

      # Map recency to start_date
      start_date = case recency
      when "day" then 1.day.ago.to_date.iso8601
      when "week" then 1.week.ago.to_date.iso8601
      when "month" then 1.month.ago.to_date.iso8601
      when "year" then 1.year.ago.to_date.iso8601
      end

      result = WebSearchService.search(query, num_results: num_results, start_date: start_date)

      if result[:results].empty?
        return "No web results found for: \"#{query}\". Try different search terms or use browse_news for Bay Area coverage."
      end

      if AppConstants.citations_enabled?
        return format_as_documents(result[:results])
      end

      format_results(result[:results], query)
    rescue RateLimiter::LimitExceeded => e
      "Web search rate limit reached (#{e.max_per_hour} per hour). " \
      "Try search_knowledge or browse_news instead."
    rescue WebSearchService::Error => e
      Rails.logger.warn("WebSearchTool error: #{e.message}")
      "Web search temporarily unavailable. Try search_knowledge or browse_news instead."
    end

    private

    def format_as_documents(results)
      results.map do |r|
        build_document_block(
          content: r[:content],
          title: r[:title],
          context_metadata: { url: r[:url], published: r[:published_date], source_type: "web_search" }
        )
      end
    end

    def format_results(results, query)
      header = "Found #{results.size} web result(s) for \"#{query}\":"

      formatted = results.map.with_index(1) do |r, i|
        parts = []
        parts << "**#{i}. #{r[:title] || 'Untitled'}**"
        parts << "Published: #{r[:published_date]}" if r[:published_date]
        if r[:content].present?
          parts << r[:content].truncate(500)
        else
          parts << "(no content available)"
        end
        parts << "{{card:#{r[:url]}}}" if r[:url]
        parts.join("\n")
      end

      "#{header}\n\n#{formatted.join("\n---\n\n")}"
    end
  end
end
