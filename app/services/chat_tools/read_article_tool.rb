module ChatTools
  class ReadArticleTool < BaseTool
    def self.name
      "read_article"
    end

    def self.description
      "Read full article text and bias analysis data in one call. Returns content, " \
      "bias/quality scores, violation breakdown, sourcing analysis, figure sentiments, " \
      "and implied beliefs. Use for investigation diarization."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "Article URL to read"
          },
          content_source_id: {
            type: "integer",
            description: "Content source ID (alternative to URL)"
          },
          include_full_text: {
            type: "boolean",
            description: "Include full article text (default: true)"
          }
        }
      }
    end

    def self.examples
      [
        { input: { url: "https://sfchronicle.com/education/article/sfusd-algebra.html" }, description: "Read article by URL" },
        { input: { content_source_id: 123 }, description: "Read article by ID" }
      ]
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      url = (input["url"] || input[:url]).to_s.strip.presence
      cs_id = (input["content_source_id"] || input[:content_source_id]).to_i
      include_text = input.key?("include_full_text") ? input["include_full_text"] : (input.key?(:include_full_text) ? input[:include_full_text] : true)

      return "Please provide a URL or content_source_id." if url.blank? && cs_id == 0

      source = if cs_id > 0
        ContentSource.find_by(id: cs_id)
      else
        # Read-only lookup: scope to the tool's newsroom (web admin chat),
        # else Current.newsroom (set by the controller), else fall back to
        # GL. The PR #942 per-newsroom contract requires a newsroom on every
        # find_by_url; without this fallback the tool 500s under MCP/CLI
        # where neither @newsroom nor Current.newsroom is set.
        lookup_newsroom = newsroom || Current.newsroom || Newsroom.default
        ContentSource.find_by_url(url, newsroom: lookup_newsroom)
      end

      return "Article not found. Use `ingest_url` to fetch it first." unless source

      analysis = source.article_analysis

      format_article(source, analysis, include_text)
    rescue => e
      Rails.logger.error("[READ_ARTICLE] error=#{e.class}: #{e.message}")
      "Error reading article: #{e.message}"
    end

    private

    def format_article(source, analysis, include_text)
      output = "## #{source.title || 'Untitled Article'}\n\n"
      output << "| Field | Value |\n| --- | --- |\n"
      output << "| URL | #{source.source_url} |\n"
      output << "| Author | #{source.author || 'Unknown'} |\n"
      output << "| Published | #{source.published_at&.strftime('%Y-%m-%d') || 'Unknown'} |\n"
      output << "| Publication | #{source.publication&.name || 'Unknown'} |\n"
      output << "| Word Count | #{source.word_count || 'N/A'} |\n"
      output << "| Content Source ID | #{source.id} |\n\n"

      if analysis&.status == "completed"
        output << format_analysis(analysis)
      elsif analysis
        output << "**Analysis Status:** #{analysis.status}\n\n"
      else
        output << "**Analysis:** Not yet analyzed. Use `ingest_url` with `trigger_analysis: true` to queue analysis.\n\n"
      end

      if include_text
        content = source.ai_readable_content
        if content.present?
          output << "### Full Text\n\n"
          output << content.truncate(15_000)
          output << "\n"
        else
          output << "### Full Text\n\n(No content available)\n"
        end
      end

      output
    end

    def format_analysis(analysis)
      output = "### Bias Analysis\n\n"
      output << "| Metric | Value |\n| --- | --- |\n"
      output << "| Bias Score | #{analysis.bias_score} (#{ArticleAnalysis.bias_direction_for(analysis.bias_score)}) |\n"
      output << "| Quality Score | #{analysis.quality_score} |\n"
      output << "| Article Type | #{analysis.article_type} |\n"
      output << "| Analysis Mode | #{analysis.analysis_mode} |\n\n"

      # Violations
      if analysis.violation_scores.present?
        violations = analysis.violation_scores.select { |_k, v| (v["severity"] || v[:severity]).to_i > 0 }
        if violations.any?
          output << "### Violations\n\n"
          output << "| Category | Severity | Evidence |\n| --- | --- | --- |\n"
          violations.each do |cat, data|
            sev = data["severity"] || data[:severity]
            evidence = (data["evidence"] || data[:evidence] || []).first(2).join("; ")
            output << "| #{cat.humanize} | #{sev}/3 | #{evidence} |\n"
          end
          output << "\n"
        end
      end

      # Sourcing analysis
      if analysis.sourcing_analysis.present?
        sa = analysis.sourcing_analysis
        quoted = sa["quoted_sources"] || sa[:quoted_sources] || []
        missing = sa["missing_perspectives"] || sa[:missing_perspectives] || []

        if quoted.any? || missing.any?
          output << "### Sourcing Analysis\n\n"
          if quoted.any?
            output << "**Quoted Sources:** "
            output << quoted.map { |s| "#{s['name'] || s[:name]} (#{s['affiliation'] || s[:affiliation] || 'unknown'})" }.join(", ")
            output << "\n\n"
          end
          if missing.any?
            output << "**Missing Perspectives:** #{missing.join(', ')}\n\n"
          end
          output << "**One-Sided:** #{sa['one_sided'] || sa[:one_sided] || 'unknown'}\n\n"
        end
      end

      # Figure sentiments
      if analysis.figure_sentiments.present? && analysis.figure_sentiments.any?
        output << "### Figure Sentiments\n\n"
        output << "| Figure | Sentiment | Intensity | Evidence |\n| --- | --- | --- | --- |\n"
        analysis.figure_sentiments.each do |f|
          output << "| #{f['name'] || f[:name]} | #{f['sentiment'] || f[:sentiment]} | #{f['intensity'] || f[:intensity]} | #{f['evidence'] || f[:evidence]} |\n"
        end
        output << "\n"
      end

      # Implied beliefs
      if analysis.implied_beliefs.present? && analysis.implied_beliefs.any?
        output << "### Implied Beliefs\n\n"
        analysis.implied_beliefs.each { |b| output << "- #{b}\n" }
        output << "\n"
      end

      # Key concerns
      if analysis.key_concerns.present? && analysis.key_concerns.any?
        output << "### Key Concerns\n\n"
        analysis.key_concerns.each { |c| output << "- #{c}\n" }
        output << "\n"
      end

      output
    end
  end
end
