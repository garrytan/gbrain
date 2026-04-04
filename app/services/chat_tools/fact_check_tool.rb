# Admin-only chat tool: fact-check an article by URL.
#
# Fetches article content via UrlContentFetcher (Firecrawl/Captain),
# runs FactCheckService in :editor mode, and formats results as markdown.
#
# Rate limited per user per hour. Only available to admin users.
#
module ChatTools
  class FactCheckTool < BaseTool
    def self.name
      "fact_check_article"
    end

    def self.description
      "Fact-check an article by URL. Extracts claims, searches for evidence, and produces " \
      "a detailed report with severity ratings (red/yellow/green) and proposed corrections. " \
      "ADMIN ONLY. Use when asked to verify claims in an article or check facts."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "URL of the article to fact-check"
          }
        },
        required: ["url"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      url = input["url"] || input[:url]
      return "Please provide an article URL to fact-check." if url.blank?

      # Rate limit
      rate_limit_key = "fact_check_rate/user/#{user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      max_per_hour = AppConstants.fact_check&.dig(:chat_rate_limit_per_hour) || 5
      current_count = Rails.cache.increment(rate_limit_key, 1, expires_in: 1.hour)
      unless current_count
        Rails.cache.write(rate_limit_key, 1, expires_in: 1.hour)
        current_count = 1
      end

      if current_count > max_per_hour
        return "Fact-check rate limit reached (#{max_per_hour} per hour). Try again later."
      end

      # Fetch article content
      body = fetch_article_body(url)
      return "Could not fetch article content from #{url}. The site may be paywalled or unavailable." if body.blank?

      # Run fact-check pipeline
      result = FactCheckService.new(
        body: body, mode: :editor, existing_urls: UrlExtractor.extract(body, [])
      ).check

      format_result(result, url)
    rescue => e
      Rails.logger.warn("FactCheckTool error: #{e.class}: #{e.message}")
      "Fact-check temporarily unavailable: #{e.message}"
    end

    private

    def fetch_article_body(url)
      # Try Firecrawl for general URLs
      result = FirecrawlService.scrape(url)
      result[:markdown].presence || result[:content].presence
    rescue FirecrawlService::Error => e
      Rails.logger.warn("FactCheckTool: Firecrawl failed for #{url}: #{e.message}")
      # Fallback to Captain if supported
      if CaptainService.available? && CaptainService.supported_url?(url)
        captain_result = CaptainService.fetch_article(url, caller_name: "fact_check_chat", caller_context: "user_#{@user.id}")
        captain_result[:content].presence
      end
    end

    def format_result(result, url)
      items = result["items"] || []
      summary = result["summary"] || {}

      if items.empty?
        skipped = result["skipped"]
        return case skipped
        when "body_too_short"
          "Article is too short to fact-check meaningfully."
        when "no_claims"
          "No verifiable claims found in this article."
        else
          "Fact-check complete — no issues found."
               end
      end

      parts = []
      parts << "**Fact-Check Report**"
      parts << "Source: {{card:#{url}}}"
      parts << ""

      # Summary line
      summary_parts = []
      summary_parts << "#{summary['red']} red" if summary["red"].to_i > 0
      summary_parts << "#{summary['yellow']} yellow" if summary["yellow"].to_i > 0
      summary_parts << "#{summary['green']} verified" if summary["green"].to_i > 0
      parts << "**#{summary['total']} claims checked** — #{summary_parts.join(', ')}"
      parts << ""

      # Actionable items (red first, then yellow)
      actionable = items.select { |i| i["type"] == "actionable" }
        .sort_by { |i| i["severity"] == "red" ? 0 : 1 }
      if actionable.any?
        parts << "### Corrections Needed"
        actionable.each_with_index do |item, i|
          severity_icon = item["severity"] == "red" ? "RED" : "YELLOW"
          parts << "#{i + 1}. **#{severity_icon} — #{item['category']&.humanize}**"
          parts << "   #{item['commentary']}"
          if item["current_text"].present? && item["proposed_text"].present?
            parts << "   - Current: \"#{item['current_text']}\""
            parts << "   - Proposed: \"#{item['proposed_text']}\""
          end
          if item["source_url"].present?
            parts << "   - Source: {{card:#{item['source_url']}|#{item['source_title'] || 'Source'}}}"
          end
          parts << ""
        end
      end

      # Advisory items
      advisory = items.select { |i| i["type"] == "advisory" }
      if advisory.any?
        parts << "### Advisory"
        advisory.each_with_index do |item, i|
          parts << "#{i + 1}. **#{item['category']&.humanize}**: #{item['commentary']}"
          if item["context_sentence"].present?
            parts << "   > \"#{item['context_sentence']}\""
          end
          parts << ""
        end
      end

      # Verified summary
      verified = items.select { |i| i["type"] == "verified" }
      if verified.any?
        parts << "### Verified (#{verified.size})"
        verified.each do |item|
          source = item["source_url"].present? ? " — [source](#{item['source_url']})" : ""
          parts << "- #{item['context_sentence'] || item['commentary']}#{source}"
        end
      end

      if result["duration_seconds"]
        parts << ""
        parts << "_Completed in #{result['duration_seconds']}s_"
      end

      parts.join("\n")
    end
  end
end
