module ChatTools
  class NewsArticleTool < BaseTool
    def self.name
      "search_news_articles"
    end

    def self.description
      "Search and retrieve full articles from the Washington Post, NY Times, and SF Standard. " \
      "Use when the user asks about a specific article from these publishers, or wants to find " \
      "coverage on a topic from major newspapers. Can fetch a specific article by URL or search " \
      "by topic across all three publishers."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search terms to find articles (e.g., 'housing policy California', 'Ukraine war')"
          },
          source: {
            type: "string",
            enum: %w[washpost nytimes sfstandard],
            description: "Limit search to one publisher: washpost (Washington Post), nytimes (NY Times), sfstandard (SF Standard). Omit to search all three."
          },
          article_url: {
            type: "string",
            description: "Fetch a specific article by URL (must be from washingtonpost.com, nytimes.com, or sfstandard.com)"
          },
          limit: {
            type: "integer",
            description: "Number of search results per publisher (1-10, default 5)"
          }
        },
        required: []
      }
    end

    def call(input)
      article_url = input["article_url"] || input[:article_url]
      query = input["query"] || input[:query]
      source = input["source"] || input[:source]
      limit = (input["limit"] || input[:limit] || 5).to_i.clamp(1, 10)

      return "Please provide either a search query or an article URL." if article_url.blank? && query.blank?

      # Rate limit
      rate_limit_key = "captain_rate/user/#{@user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      max_per_hour = AppConstants.captain[:chat_rate_limit_per_hour] || 10
      current_count = Rails.cache.increment(rate_limit_key, 1, expires_in: 1.hour)
      unless current_count
        Rails.cache.write(rate_limit_key, 1, expires_in: 1.hour)
        current_count = 1
      end

      if current_count > max_per_hour
        return "News article search rate limit reached (#{max_per_hour} per hour). Try again later."
      end

      if article_url.present?
        fetch_specific_article(article_url)
      else
        search_articles(query, source, limit)
      end
    rescue CaptainService::Error => e
      Rails.logger.warn("NewsArticleTool error: #{e.message}")
      "News article search temporarily unavailable: #{e.message}"
    end

    private

    def fetch_specific_article(url)
      unless CaptainService.supported_url?(url)
        return "URL not supported. This tool works with washingtonpost.com, nytimes.com, and sfstandard.com articles only."
      end

      result = CaptainService.fetch_article(url)

      # Background persist to RAG — chat discoveries grow the knowledge base
      if result[:content].present?
        CaptainArticleIngestionJob.perform_later(
          url: url,
          title: result[:title],
          author: result[:author],
          content: result[:content],
          metadata: {
            "fetched_via" => "captain",
            "captain_dataset" => result[:dataset],
            "captain_chars" => result[:chars],
            "ingested_from" => "chat"
          }
        )
      end

      parts = []
      parts << "**#{result[:title]}**" if result[:title].present?
      parts << "By #{result[:author]}" if result[:author].present?
      parts << "Published: #{result[:date]}" if result[:date].present?

      if user.admin?
        parts << "#{result[:chars]} characters" if result[:chars]
        parts << ""
        parts << result[:content] if result[:content].present?
      else
        parts << ""
        parts << result[:content].truncate(500) if result[:content].present?
        parts << ""
        parts << "Read the full article at the link below."
      end

      parts << ""
      parts << "{{card:#{url}|#{result[:title] || 'Read full article'}}}"

      parts.join("\n")
    end

    def search_articles(query, source, limit)
      if source.present?
        result = CaptainService.search(source, query, limit: limit)
        format_search_results(result[:results], query, source)
      else
        result = CaptainService.search_all(query, limit_per_dataset: limit)
        output = format_search_results(result[:results], query, "all publishers")
        if result[:errors].any?
          output += "\n\n(Some sources had errors: #{result[:errors].join('; ')})"
        end
        output
      end
    end

    def format_search_results(results, query, source_label)
      if results.empty?
        return "No articles found for \"#{query}\" in #{source_label}."
      end

      header = "Found #{results.size} article(s) for \"#{query}\" in #{source_label}:"

      formatted = results.map.with_index(1) do |r, i|
        parts = []
        title = r[:title] || "Untitled"
        parts << "**#{i}. #{title}**"
        parts << "Published: #{r[:date]}" if r[:date].present?
        parts << r[:snippet] if r[:snippet].present?
        parts << "{{card:#{r[:url]}|#{title}}}" if r[:url].present?
        parts.join("\n")
      end

      "#{header}\n\n#{formatted.join("\n\n")}"
    end
  end
end
