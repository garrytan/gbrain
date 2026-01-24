# Crawls external URLs linked in archive tweets using Firecrawl
class ArchiveUrlCrawler
  include GracefulShutdown

  def kill_file_name; "crawler"; end

  RATE_LIMIT_DELAY = 1.0  # seconds between crawl requests

  attr_reader :verbose

  def initialize(verbose: false)
    @verbose = verbose
    @stats = { crawled: 0, skipped: 0, failed: 0 }
  end

  # Crawl all external URLs from archive tweets
  def crawl_all
    cleanup_kill_file
    urls_to_crawl = collect_urls_to_crawl

    log "[Crawler] Found #{urls_to_crawl.count} unique URLs to crawl"
    log "[Crawler] #{kill_file_instructions}"

    urls_to_crawl.each_with_index do |url, index|
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        report_shutdown(processed: @stats[:crawled], remaining: urls_to_crawl.count - index, log_method: ->(msg) { log(msg) })
        return @stats
      end

      log "[Crawler] #{index + 1}/#{urls_to_crawl.count}: #{url}"

      if ContentSource.url_exists?(url)
        @stats[:skipped] += 1
        log "[Crawler] Skipped (exists): #{url}"
        next
      end

      crawl_url(url)
      sleep(RATE_LIMIT_DELAY)
    end

    log "[Crawler] Complete: #{@stats[:crawled]} crawled, #{@stats[:skipped]} skipped, #{@stats[:failed]} failed"
    @stats
  end

  # Collect all unique external URLs from archive tweets
  def collect_urls_to_crawl
    archive_sources = ContentSource.where(source_type: :tweet)
      .where("metadata->>'source' IN (?)", %w[twitter_archive twitter_archive_note])

    urls = Set.new

    archive_sources.find_each do |source|
      extracted = extract_urls(source.raw_content)
      extracted.each { |url| urls.add(url) }
    end

    urls.to_a
  end

  # Crawl a single URL and create ContentSource
  def crawl_url(url)
    # Skip Twitter URLs
    return @stats[:skipped] += 1 if twitter_url?(url)

    result = FirecrawlService.scrape(url)

    unless result && result[:content].present?
      log "[Crawler] No content for: #{url}"
      @stats[:failed] += 1
      return nil
    end

    # Determine organization
    org = OrganizationMatcher.find_for_url(url)

    source = ContentSource.create!(
      source_url: url,
      source_type: determine_source_type(url),
      title: result[:title],
      author: result[:author],
      raw_content: result[:content],
      published_at: result[:published_at] || Time.current,
      organization: org,
      metadata: (result[:metadata] || {}).merge(
        "crawled_via" => "twitter_archive_import"
      )
    )

    ContentIngestionService.new(source).ingest

    # Score the content
    AffinityScoreAgent.new(source).score!

    @stats[:crawled] += 1
    log "[Crawler] Created: #{source.title || url}"
    source
  rescue FirecrawlService::Error => e
    log "[Crawler] Firecrawl error for #{url}: #{e.message}"
    @stats[:failed] += 1
    nil
  rescue ActiveRecord::RecordInvalid => e
    log "[Crawler] Record invalid for #{url}: #{e.message}"
    @stats[:failed] += 1
    nil
  rescue => e
    log "[Crawler] Error crawling #{url}: #{e.message}"
    @stats[:failed] += 1
    nil
  end

  private

  def extract_urls(text)
    return [] if text.blank?

    # Use URI to extract URLs
    urls = URI.extract(text, %w[http https])

    # Filter out Twitter URLs
    urls.reject { |u| twitter_url?(u) }
  end

  def twitter_url?(url)
    return false if url.blank?
    url.match?(/x\.com|twitter\.com|t\.co/)
  rescue
    false
  end

  def determine_source_type(url)
    uri = URI.parse(url)
    host = uri.host.to_s.downcase

    if host.include?("substack.com")
      :substack
    elsif host.include?("sfstandard.com") || host.include?("sfexaminer.com") ||
          host.include?("sfchronicle.com") || host.include?("missionlocal.org")
      :news
    else
      :news  # Default to news for external links
    end
  rescue URI::InvalidURIError
    :news
  end

  def log(message)
    if verbose
      puts message
      $stdout.flush
    end
    Rails.logger.info message
  end
end
