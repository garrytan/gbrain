module ChatTools
  class NewsExplorerTool < BaseTool
    def self.name
      "browse_news"
    end

    def self.description
      "Browse recent news articles from Bay Area publications (SF Chronicle, " \
      "Examiner, Mission Local, 48 Hills, etc). Use when the user wants to " \
      "know what's in the news, see recent coverage on a topic, or get a " \
      "news digest. Returns articles with affinity scores so you know the " \
      "source's political alignment."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          topic: {
            type: "string",
            description: "Topic or keyword to filter (e.g., 'housing', 'crime', 'mayor'). Optional - omit for general digest."
          },
          days: {
            type: "integer",
            description: "How many days back to look (default: 7, max: 30)"
          },
          publication: {
            type: "string",
            description: "Filter to specific publication slug (e.g., 'sfchronicle', 'missionlocal'). Optional."
          },
          min_affinity: {
            type: "integer",
            description: "Minimum affinity score (-100 to 100). Use to filter to aligned sources only. Optional."
          },
          limit: {
            type: "integer",
            description: "Number of articles to return (default: 10, max: 20)"
          }
        },
        required: []
      }
    end

    def call(input)
      days = (input["days"] || input[:days] || 7).to_i.clamp(1, 30)
      limit = (input["limit"] || input[:limit] || 10).to_i.clamp(1, 20)
      topic = input["topic"] || input[:topic]
      pub_slug = input["publication"] || input[:publication]
      min_affinity = (input["min_affinity"] || input[:min_affinity])&.to_i

      # Eager load publication chain to avoid N+1 on affinity traversal
      scope = ContentSource.articles
                           .where("content_sources.published_at >= ?", days.days.ago)
                           .where.not(title: nil)
                           .includes(publication: :organization)

      scope = scope.joins(:publication).where(publications: { slug: pub_slug }) if pub_slug.present?

      if min_affinity
        scope = scope.where("COALESCE(content_sources.affinity_score, 0) >= ?", min_affinity)
      end

      if topic.present?
        # Search title + generated_summary only (NOT raw_content — too slow for ILIKE)
        scope = scope.where(
          "content_sources.title ILIKE :q OR content_sources.generated_summary ILIKE :q",
          q: "%#{topic}%"
        )
      end

      articles = scope.order(published_at: :desc).limit(limit)

      if articles.empty?
        return "No news articles found for the past #{days} days#{" about '#{topic}'" if topic.present?}."
      end

      format_results(articles, days, topic)
    rescue => e
      Rails.logger.error("NewsExplorerTool error: #{e.message}")
      "Error browsing news. Please try again."
    end

    private

    def format_results(articles, days, topic)
      header = "Found #{articles.count} article(s) from the past #{days} days"
      header += " about '#{topic}'" if topic.present?

      results = articles.map.with_index(1) do |article, i|
        score = article.affinity_score || article.inherited_affinity_score
        pub_name = article.publication&.name || article.organization&.name || "Unknown"
        date = article.published_at&.strftime("%b %d") || "?"

        summary = if article.generated_summary.present?
          article.generated_summary.truncate(200)
        elsif article.raw_content.present?
          article.raw_content.truncate(200)
        else
          "(no content available)"
        end

        <<~ARTICLE
          **#{i}. #{article.title}**
          #{pub_name} | #{date} | #{ContentSource.affinity_display(score)}
          #{summary}
          {{card:#{article.source_url}}}
        ARTICLE
      end

      "#{header}:\n\n#{results.join("\n---\n\n")}"
    end
  end
end
