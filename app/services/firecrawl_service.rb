class FirecrawlService
  class Error < StandardError; end

  class << self
    # Discover all URLs on a site using Map endpoint (1 credit total)
    def discover_urls(root_url, limit: 1000, url_filter: nil)
      request = Firecrawl::MapRequest.new(api_key: api_key)
      response = request.submit(root_url, { limit: limit })

      unless response.success? && response.result.success?
        error_msg = response.result.respond_to?(:error_description) ? response.result.error_description : "Unknown error"
        raise Error, "Firecrawl map failed: #{error_msg}"
      end

      # Extract URLs from links (links can be strings or objects with .url)
      urls = response.result.links.map do |link|
        link.respond_to?(:url) ? link.url : link.to_s
      end

      # Apply URL filter if provided (e.g., only /news/ URLs)
      if url_filter.present?
        urls = urls.select { |url| url.to_s.include?(url_filter) }
      end

      urls
    end

    # Filter out URLs that already exist in ContentSource
    def filter_new_urls(urls)
      return [] if urls.empty?
      existing_urls = ContentSource.where(source_url: urls).pluck(:source_url).to_set
      urls.reject { |url| existing_urls.include?(url) }
    end

    # Scrape a single URL (1 credit)
    def scrape(url)
      request = Firecrawl::ScrapeRequest.new(api_key: api_key)

      options = Firecrawl::ScrapeOptions.build do
        formats [ :markdown ]
        only_main_content true
      end

      response = request.submit(url, options)

      unless response.success? && response.result.success?
        error_msg = response.result.respond_to?(:error_description) ? response.result.error_description : "Unknown error"
        raise Error, "Firecrawl scrape failed for #{url}: #{error_msg}"
      end

      normalize_result(response.result, url)
    end

    # Batch scrape multiple URLs
    # Note: For now, we'll scrape individually since batch requires polling
    def batch_scrape(urls, &block)
      return [] if urls.empty?

      all_results = []
      urls.each_with_index do |url, index|
        begin
          result = scrape(url)
          all_results << result
          yield(result) if block_given?
        rescue Error => e
          Rails.logger.error "[FirecrawlService] Failed to scrape #{url}: #{e.message}"
          # Continue with next URL
        end

        # Small delay between requests to be nice to the API
        sleep 0.3 if index < urls.count - 1
      end

      all_results
    end

    private

    def api_key
      Rails.application.credentials.dig(:firecrawl, :api_key) ||
        ENV["FIRECRAWL_API_KEY"] ||
        raise(Error, "FIRECRAWL_API_KEY not set in credentials or ENV")
    end

    def normalize_result(result, fallback_url = nil)
      metadata = result.metadata || {}

      {
        url: metadata["source_url"] || metadata["url"] || metadata["sourceURL"] || fallback_url,
        title: metadata["title"],
        author: metadata["author"],
        content: result.markdown,
        published_at: parse_date(metadata["published_time"] || metadata["publishedTime"]),
        metadata: metadata
      }
    end

    def parse_date(date_string)
      return nil unless date_string.present?
      Date.parse(date_string)
    rescue ArgumentError
      nil
    end
  end
end
