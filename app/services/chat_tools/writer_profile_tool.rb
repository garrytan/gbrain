module ChatTools
  class WriterProfileTool < BaseTool
    def self.name
      "writer_profile"
    end

    def self.description
      "Get an aggregated profile of a journalist/writer: article count, bias/quality spider charts, hobby horses, violation fingerprint, core beliefs, go-to and missing sources."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          name: { type: "string", description: "Writer name to look up" },
          publication: { type: "string", description: "Optional: limit to a specific publication slug" }
        },
        required: ["name"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      name = (input["name"] || input[:name]).to_s.strip
      return "Please provide a writer name." if name.blank?

      pub_slug = (input["publication"] || input[:publication]).to_s.strip.presence
      publication = pub_slug ? Publication.find_by("LOWER(slug) = ?", pub_slug.downcase) : nil

      writer = Writer.find_or_create_by_name(name, publication: publication)
      return "Writer '#{name}' not found." unless writer

      profile = WriterProfileService.new(writer, publication: publication).compute

      if profile[:article_count] == 0
        return "Writer '#{writer.name}' has no analyzed articles#{publication ? " for #{publication.name}" : ""}."
      end

      format_profile(writer, profile, publication)
    rescue => e
      Rails.logger.error("[WRITER_PROFILE] error=#{e.class}: #{e.message}")
      "Error loading writer profile: #{e.message}"
    end

    private

    def format_profile(writer, p, publication)
      output = "## Writer Profile: #{writer.name}\n"
      output << "Publication: #{publication.name}\n" if publication
      output << "\n"

      output << "| Metric | Value |\n| --- | --- |\n"
      output << "| Articles analyzed | #{p[:article_count]} |\n"
      output << "| Avg bias score | #{p[:avg_bias]} |\n"
      output << "| Avg quality score | #{p[:avg_quality]} |\n"
      output << "| Bias range | #{p[:bias_range]&.join(' to ')} |\n\n"

      if p[:hobby_horses]&.any?
        output << "### Hobby Horses (favorite topics)\n"
        p[:hobby_horses].first(5).each { |h| output << "- #{h[:topic]} (#{h[:count]} articles, #{h[:pct]}%)\n" }
        output << "\n"
      end

      if p[:violation_fingerprint]&.any?
        output << "### Violation Fingerprint\n"
        p[:violation_fingerprint].first(5).each { |v| output << "- #{v[:violation]}: #{v[:count]} occurrences (avg severity: #{v[:avg_severity]})\n" }
        output << "\n"
      end

      if p[:core_beliefs]&.any?
        output << "### Core Beliefs\n"
        p[:core_beliefs].first(5).each { |b| output << "- #{b[:label]} (#{b[:count]} articles)\n" }
        output << "\n"
      end

      if p[:go_to_sources]&.any?
        output << "### Go-To Sources\n"
        p[:go_to_sources].first(5).each { |s| output << "- #{s[:name]} (#{s[:count]} citations)\n" }
        output << "\n"
      end

      if p[:missing_source_bench]&.any?
        output << "### Missing Perspectives\n"
        p[:missing_source_bench].first(5).each { |s| output << "- #{s[:perspective]} (#{s[:count]} articles)\n" }
        output << "\n"
      end

      output
    end
  end
end
