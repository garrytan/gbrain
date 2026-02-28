# Member-facing chat tool: analyze and critique an article by URL.
#
# Fetches article content via Firecrawl/Captain, runs FactCheckService
# in :critic mode, and formats analysis with counter-arguments and insights.
#
# Available to ALL users. Rate limited per user per hour.
#
module ChatTools
  class AnalyzeArticleTool < BaseTool
    def self.name
      "analyze_article"
    end

    def self.description
      "Analyze and fact-check a web article. Fetches the article, extracts key claims, " \
      "searches for evidence, and provides analysis with counter-arguments and source quality assessment. " \
      "Use when a user shares an article URL and wants to understand its accuracy or get a critical perspective."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "URL of the article to analyze"
          },
          focus: {
            type: "string",
            description: "Optional: what aspect to focus on (e.g., 'housing claims', 'budget numbers', 'political framing')"
          }
        },
        required: ["url"]
      }
    end

    def call(input)
      url = input["url"] || input[:url]
      focus = input["focus"] || input[:focus]
      return "Please provide an article URL to analyze." if url.blank?

      # Rate limit
      rate_limit_key = "analyze_article_rate/user/#{user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      max_per_hour = AppConstants.fact_check&.dig(:chat_rate_limit_per_hour) || 5
      current_count = Rails.cache.increment(rate_limit_key, 1, expires_in: 1.hour)
      unless current_count
        Rails.cache.write(rate_limit_key, 1, expires_in: 1.hour)
        current_count = 1
      end

      if current_count > max_per_hour
        return "Article analysis rate limit reached (#{max_per_hour} per hour). Try again later."
      end

      # Fetch article content
      body = fetch_article_body(url)
      return "Could not fetch article content from #{url}. The site may be paywalled or unavailable." if body.blank?

      # Prepend focus context if provided
      body_with_context = if focus.present?
        "USER FOCUS: #{focus}\n\n#{body}"
      else
        body
      end

      # Run fact-check pipeline in critic mode
      result = FactCheckService.new(
        body: body_with_context, mode: :critic, existing_urls: UrlExtractor.extract(body, [])
      ).check

      format_analysis(result, url, focus)
    rescue => e
      Rails.logger.warn("AnalyzeArticleTool error: #{e.class}: #{e.message}")
      "Article analysis temporarily unavailable. Try again in a moment."
    end

    private

    def fetch_article_body(url)
      result = FirecrawlService.scrape(url)
      result[:markdown].presence || result[:content].presence
    rescue FirecrawlService::Error => e
      Rails.logger.warn("AnalyzeArticleTool: Firecrawl failed for #{url}: #{e.message}")
      if CaptainService.available? && CaptainService.supported_url?(url)
        captain_result = CaptainService.fetch_article(url)
        captain_result[:content].presence
      end
    end

    def format_analysis(result, url, focus)
      items = result["items"] || []
      summary = result["summary"] || {}

      if items.empty?
        skipped = result["skipped"]
        return case skipped
        when "body_too_short"
          "This article is too short for meaningful analysis."
        when "no_claims"
          "No specific verifiable claims found in this article."
        else
          "Analysis complete — the article's claims appear well-supported."
               end
      end

      parts = []
      parts << "**Article Analysis**"
      parts << "Source: {{card:#{url}}}"
      parts << "Focus: #{focus}" if focus.present?
      parts << ""

      # Summary
      total = summary["total"].to_i
      red = summary["red"].to_i
      yellow = summary["yellow"].to_i
      green = summary["green"].to_i

      if red > 0
        parts << "**#{total} claims analyzed** — #{red} problematic, #{yellow} questionable, #{green} verified"
      elsif yellow > 0
        parts << "**#{total} claims analyzed** — #{yellow} worth questioning, #{green} verified"
      else
        parts << "**#{total} claims analyzed** — all appear well-supported"
      end
      parts << ""

      # Issues (red + yellow items, actionable and advisory combined)
      issues = items.select { |i| %w[red yellow].include?(i["severity"]) }
        .sort_by { |i| i["severity"] == "red" ? 0 : 1 }

      if issues.any?
        parts << "### Key Findings"
        issues.each_with_index do |item, i|
          severity_label = item["severity"] == "red" ? "Problematic" : "Questionable"
          parts << "#{i + 1}. **#{severity_label}**: #{item['commentary']}"
          if item["context_sentence"].present?
            parts << "   > \"#{item['context_sentence']}\""
          end
          if item["source_url"].present?
            parts << "   Source: {{card:#{item['source_url']}|#{item['source_title'] || 'Evidence'}}}"
          end
          parts << ""
        end
      end

      # Verified claims (brief)
      verified = items.select { |i| i["severity"] == "green" }
      if verified.any?
        parts << "### Verified Claims (#{verified.size})"
        verified.first(5).each do |item|
          parts << "- #{item['context_sentence'] || item['commentary']}"
        end
        if verified.size > 5
          parts << "- _...and #{verified.size - 5} more verified claims_"
        end
      end

      parts.join("\n")
    end
  end
end
