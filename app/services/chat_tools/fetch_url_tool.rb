module ChatTools
  # Read-only page fetch for the change-set propose agent: given a URL, scrape
  # it via Firecrawl and hand back the title, description, image candidates,
  # and a content excerpt. The agent uses this to build a `create` op for a
  # brand-new org/person from a link ("add Blueprint S.F. https://…") and to
  # pick a logo_url / photo_url.
  #
  # Agent-internal — listed in Gl::ToolRunner::EXCLUDED_TOOLS so it never
  # reaches MCP or the CLI. The brain drives it only indirectly, by asking
  # propose_change_set_from_instruction to act on a URL.
  class FetchUrlTool < BaseTool
    MAX_CONTENT = 2_500

    # Firecrawl metadata keys that can carry a logo / representative image,
    # best-guess first. og:image is usually the share image; favicon is the
    # closest thing to a logo on most org sites. The operator confirms or
    # replaces whatever the agent picks, so a rough guess is fine.
    IMAGE_META_KEYS = %w[
      og:image ogImage twitter:image twitterImage image:src image favicon
    ].freeze

    def self.name = "fetch_url"
    def self.terminal? = false

    def self.description
      "Fetch a web page and return its title, description, candidate logo/" \
      "image URLs, and a content excerpt. Use this before proposing a " \
      "`create` op for a new org or person named only by a URL."
    end

    def self.input_schema
      {
        type: "object",
        properties: { url: { type: "string", description: "http(s) URL to fetch" } },
        required: %w[url]
      }
    end

    def call(input)
      url = input["url"].to_s.strip
      return "Error: url is required." if url.blank?
      return "Error: url must be http(s)." unless url.match?(%r{\Ahttps?://}i)

      result = FirecrawlService.scrape(url)
      meta = result[:metadata] || {}
      images = image_candidates(meta)

      <<~OUT.strip
        Fetched #{result[:url] || url}
        Title: #{result[:title]}
        Description: #{meta['description'] || meta['og:description'] || meta['ogDescription']}
        Image candidates (use one for logo_url/photo_url, or omit it and let the operator upload):
        #{images.empty? ? '  (none found)' : images.map { |i| "  #{i}" }.join("\n")}
        Content excerpt:
        #{result[:content].to_s[0, MAX_CONTENT]}
      OUT
    rescue FirecrawlService::Error => e
      "Error fetching #{url}: #{e.message}"
    end

    private

    def image_candidates(meta)
      IMAGE_META_KEYS
        .flat_map { |k| Array(meta[k]) }
        .map(&:to_s)
        .map(&:strip)
        .reject(&:blank?)
        .uniq
    end
  end
end
