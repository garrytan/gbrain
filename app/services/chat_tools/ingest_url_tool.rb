module ChatTools
  class IngestUrlTool < BaseTool
    def self.name
      "ingest_url"
    end

    def self.description
      "Fetch a URL and create a ContentSource record. Idempotent — if the URL already exists, " \
      "returns the existing record. Triggers ArticleBiasAnalysisJob for new articles. " \
      "Use to build a writer's corpus for investigation."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "URL to ingest (article, PDF, YouTube)"
          },
          trigger_analysis: {
            type: "boolean",
            description: "Auto-trigger bias analysis after ingestion (default: true)"
          }
        },
        required: ["url"]
      }
    end

    def self.examples
      [
        { input: { url: "https://sfchronicle.com/education/article/sfusd-algebra-2024.html" }, description: "Ingest an SF Chronicle article" }
      ]
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      url = (input["url"] || input[:url]).to_s.strip
      return "Please provide a URL." if url.blank?

      trigger_analysis = input.key?("trigger_analysis") ? input["trigger_analysis"] : (input.key?(:trigger_analysis) ? input[:trigger_analysis] : true)

      # Check for existing record (idempotent) — scoped to active newsroom.
      # Chat runs in HTTP context, so Current.newsroom must be set by the
      # outlet routing in ApplicationController. No GL fallback — silently
      # routing an RA user's ingest into GL is the bug this whole refactor
      # was unwinding.
      newsroom = Current.newsroom
      return "Error: no newsroom in context. Reload the page and try again." if newsroom.nil?
      existing = ContentSource.find_by_url(url, newsroom: newsroom)
      if existing
        return format_existing(existing)
      end

      # Fetch content
      source = UrlContentFetcher.fetch(url, newsroom: newsroom)
      unless source
        return "Error: Could not fetch content from #{url}. The URL may be invalid or behind a paywall."
      end

      # Trigger bias analysis for articles
      if trigger_analysis && source.article? && source.crawl_status == "complete"
        ArticleBiasAnalysisJob.perform_later(source.id)
        analysis_status = "queued"
      else
        analysis_status = "not triggered"
      end

      format_new(source, analysis_status)
    rescue => e
      Rails.logger.error("[INGEST_URL] error=#{e.class}: #{e.message}")
      "Error ingesting URL: #{e.message}"
    end

    private

    def format_existing(source)
      analysis = source.article_analysis
      output = "## Already Ingested\n\n"
      output << "| Field | Value |\n| --- | --- |\n"
      output << "| Title | #{source.title || 'N/A'} |\n"
      output << "| Author | #{source.author || 'N/A'} |\n"
      output << "| Type | #{source.source_type} |\n"
      output << "| Crawl Status | #{source.crawl_status} |\n"
      output << "| URL | #{source.source_url} |\n"
      if analysis
        output << "| Analysis | #{analysis.status} (bias: #{analysis.bias_score}, quality: #{analysis.quality_score}) |\n"
      else
        output << "| Analysis | none |\n"
      end
      output << "\nNo action taken — record already exists (ID: #{source.id}).\n"
      output
    end

    def format_new(source, analysis_status)
      output = "## Ingested Successfully\n\n"
      output << "| Field | Value |\n| --- | --- |\n"
      output << "| Title | #{source.title || 'N/A'} |\n"
      output << "| Author | #{source.author || 'N/A'} |\n"
      output << "| Type | #{source.source_type} |\n"
      output << "| Crawl Status | #{source.crawl_status} |\n"
      output << "| Word Count | #{source.word_count || 'N/A'} |\n"
      output << "| URL | #{source.source_url} |\n"
      output << "| Analysis | #{analysis_status} |\n"
      output << "| Content Source ID | #{source.id} |\n"
      output
    end
  end
end
