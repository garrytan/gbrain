module ChatTools
  class NewsArticleTool < BaseTool
    include CitableResult

    def self.name
      "search_news_articles"
    end

    def self.description
      publishers = CaptainService::DATASET_FULL_NAMES.values.join(", ")
      "Search and retrieve full articles from major newspapers: #{publishers}. " \
      "Use when the user asks about a specific article from these publishers, or wants to find " \
      "coverage on a topic from major newspapers. Can fetch a specific article by URL or search " \
      "by topic across all publishers."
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
            enum: CaptainService::DATASETS.values,
            description: "Limit search to one publisher. Omit to search all publishers."
          },
          article_url: {
            type: "string",
            description: "Fetch a specific article by URL (must be from a supported newspaper domain)"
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
      current_count = Rails.cache.increment(rate_limit_key, 1, expires_in: 1.hour) || 1

      if current_count > max_per_hour
        return "News article search rate limit reached (#{max_per_hour} per hour). Try again later."
      end

      if article_url.present?
        result = fetch_specific_article(article_url)
        if AppConstants.citations_enabled? && result.is_a?(Hash) && result[:content].present?
          return [build_document_block(
            content: result[:content].truncate(5000),
            title: result[:title],
            context_metadata: { url: article_url, source_type: "news_article", dataset: result[:dataset] }
          )]
        end
        format_article_result(result, article_url)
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
        return "URL not supported. This tool works with articles from supported newspaper domains only."
      end

      result = CaptainService.fetch_article(url, caller_name: "chat", caller_context: "user_#{@user.id}")

      # Background persist to RAG — chat discoveries grow the knowledge base.
      # Pass newsroom_id explicitly: chat runs in HTTP context with Current.newsroom
      # set, but ActiveJob serialization drops Current. Without this, the job would
      # fall back to Newsroom.default and silently re-route a Root Access user's
      # discovery into GL.
      if result[:content].present?
        CaptainArticleIngestionJob.perform_later(
          url: url,
          newsroom_id: Current.newsroom&.id,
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

      result
    end

    def format_article_result(result, url)
      return result if result.is_a?(String) # Error string passthrough

      LinkCardRenderer.cache_title(url, result[:title]) if result[:title]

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
      caller_ctx = "user_#{@user.id}"
      optimized_query = CaptainQueryOptimizer.optimize_with_llm(query)
      captain_metadata = { pre_optimization_query: query }

      if source.present?
        result = CaptainService.search(source, optimized_query, limit: limit,
          caller_name: "chat", caller_context: caller_ctx, metadata: captain_metadata)
        if AppConstants.citations_enabled? && result[:results].any?
          return format_search_as_documents(result[:results])
        end
        format_search_results(result[:results], optimized_query, source)
      else
        result = CaptainService.search_all(optimized_query, limit_per_dataset: limit,
          caller_name: "chat", caller_context: caller_ctx, metadata: captain_metadata)
        if AppConstants.citations_enabled? && result[:results].any?
          return format_search_as_documents(result[:results])
        end
        output = format_search_results(result[:results], optimized_query, "all publishers")
        if result[:errors].any?
          output += "\n\n(Some sources had errors: #{result[:errors].join('; ')})"
        end
        output
      end
    end

    def format_search_as_documents(results)
      results.map do |r|
        content = r[:snippet].presence || "(no content)"
        build_document_block(
          content: content,
          title: r[:title] || "Untitled",
          context_metadata: { url: r[:url], source_type: "news_article", published: r[:date] }
        )
      end
    end

    def format_search_results(results, query, source_label)
      if results.empty?
        return "No articles found for \"#{query}\" in #{source_label}."
      end

      # Cache titles so LinkCardRenderer can show them even without ContentSource
      results.each { |r| LinkCardRenderer.cache_title(r[:url], r[:title]) if r[:url] && r[:title] }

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
