module ChatTools
  class OutletProfileTool < BaseTool
    def self.name
      "outlet_profile"
    end

    def self.description
      "Get an aggregated profile of a news outlet/publication: article stats, writer rankings, violation fingerprint, quality distribution, and most egregious articles."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          publication: { type: "string", description: "Publication slug or name (e.g., 'sf-chronicle', 'Mission Local')" }
        },
        required: ["publication"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      slug = (input["publication"] || input[:publication]).to_s.strip
      return "Please provide a publication name or slug." if slug.blank?

      pub = Publication.find_by("LOWER(slug) = ? OR LOWER(name) ILIKE ?", slug.downcase, "%#{slug}%")
      return "No publication found matching '#{slug}'." unless pub

      analytics = PublicationAnalyticsService.new(pub).compute_all
      format_analytics(pub, analytics)
    rescue => e
      Rails.logger.error("[OUTLET_PROFILE] error=#{e.class}: #{e.message}")
      "Error loading outlet profile: #{e.message}"
    end

    private

    def format_analytics(pub, a)
      stats = a[:stats] || {}

      output = "## Outlet Profile: #{pub.name}\n\n"
      output << "| Metric | Value |\n| --- | --- |\n"
      output << "| Total analyzed | #{stats[:total_analyzed]} |\n"
      output << "| Avg bias | #{stats[:avg_bias]} |\n"
      output << "| Avg quality | #{stats[:avg_quality]} |\n"
      output << "| One-sided % | #{stats[:one_sided_pct]}% |\n\n"

      if a[:quality_distribution]
        output << "### Quality Distribution\n"
        a[:quality_distribution].each do |tier, data|
          output << "- #{tier}: #{data[:count]} (#{data[:pct]}%)\n"
        end
        output << "\n"
      end

      if a[:violation_fingerprint]&.any?
        output << "### Top Violations\n"
        a[:violation_fingerprint].first(5).each do |v|
          output << "- #{v[:violation]}: #{v[:count]} occurrences (avg severity: #{v[:avg_severity]})\n"
        end
        output << "\n"
      end

      if a[:writer_rankings]
        output << "### Writer Rankings\n"
        %i[most_biased most_neutral highest_quality lowest_quality].each do |ranking|
          writers = a[:writer_rankings][ranking]
          next unless writers&.any?
          output << "\n**#{ranking.to_s.tr('_', ' ').capitalize}:**\n"
          writers.first(3).each do |w|
            output << "- #{w.author} (#{w.article_count} articles, bias: #{w.avg_bias}, quality: #{w.avg_quality})\n"
          end
        end
        output << "\n"
      end

      if a[:egregious_articles]&.any?
        output << "### Most Egregious Articles\n"
        a[:egregious_articles].first(5).each do |art|
          output << "- **#{art[:title]}** by #{art[:author]} — bias: #{art[:bias_score]}, quality: #{art[:quality_score]}\n"
          output << "  #{art[:source_url]}\n"
        end
        output << "\n"
      end

      output
    end
  end
end
