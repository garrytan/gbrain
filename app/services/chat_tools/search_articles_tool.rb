module ChatTools
  class SearchArticlesTool < BaseTool
    def self.name
      "search_articles"
    end

    def self.description
      "Search analyzed articles by publication, writer, topic, and quality. Returns titles, URLs, bias/quality scores, and violation summaries."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          publication: { type: "string", description: "Publication slug or domain (e.g., 'sf-chronicle', 'missionlocal.org')" },
          writer: { type: "string", description: "Writer name to search for" },
          topic: { type: "string", description: "Topic keyword to search in article content" },
          days: { type: "integer", description: "Limit to articles from the last N days (1-365, default: 90)" },
          min_quality: { type: "integer", description: "Minimum quality score 0-100 (default: 0)" },
          limit: { type: "integer", description: "Max results to return (1-100, default: 20)" }
        }
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      publication_slug = (input["publication"] || input[:publication]).to_s.strip.presence
      writer_name = (input["writer"] || input[:writer]).to_s.strip.presence
      topic = (input["topic"] || input[:topic]).to_s.strip.presence
      days = (input["days"] || input[:days] || 90).to_i.clamp(1, 365)
      min_quality = (input["min_quality"] || input[:min_quality] || 0).to_i.clamp(0, 100)
      limit = (input["limit"] || input[:limit] || 20).to_i.clamp(1, 100)

      analyses = ArticleAnalysis.completed
      analyses = analyses.where("article_analyses.created_at >= ?", days.days.ago)
      analyses = analyses.where("article_analyses.quality_score >= ?", min_quality) if min_quality > 0

      if publication_slug
        pub = Publication.find_by("LOWER(slug) = ? OR LOWER(name) ILIKE ?", publication_slug.downcase, "%#{publication_slug}%")
        return "No publication found matching '#{publication_slug}'." unless pub
        analyses = analyses.where(publication_id: pub.id)
      end

      if writer_name || topic
        analyses = analyses.joins("INNER JOIN content_sources ON content_sources.id = article_analyses.content_source_id")
      end

      if writer_name
        canonical = Writer.canonicalize(writer_name)
        analyses = analyses.where("LOWER(content_sources.author) LIKE ?", "%#{canonical}%")
      end

      if topic
        analyses = analyses.where("content_sources.title ILIKE ? OR content_sources.description ILIKE ?", "%#{topic}%", "%#{topic}%")
      end

      results = analyses.includes(:content_source).order("article_analyses.created_at DESC").limit(limit)

      if results.empty?
        return "No articles found matching the criteria."
      end

      output = "## Articles Found (#{results.length})\n\n"
      results.each do |analysis|
        cs = analysis.content_source
        next unless cs

        violations = analysis.violations.present? ? analysis.violations.map { |v| v["category"] || v[:category] }.compact.uniq.first(3).join(", ") : "none"
        output << "**#{cs.title}**\n"
        output << "- Writer: #{cs.author || 'Unknown'}\n"
        output << "- Published: #{cs.published_at&.strftime('%Y-%m-%d') || 'Unknown'}\n"
        output << "- Bias: #{analysis.bias_score} | Quality: #{analysis.quality_score}\n"
        output << "- Violations: #{violations}\n"
        output << "- URL: #{cs.source_url}\n\n"
      end
      output
    rescue => e
      Rails.logger.error("[SEARCH_ARTICLES] error=#{e.class}: #{e.message}")
      "Error searching articles: #{e.message}"
    end
  end
end
