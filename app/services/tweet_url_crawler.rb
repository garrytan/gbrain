class TweetUrlCrawler
  def initialize(x_account:, verbose: false)
    @x_account = x_account
    @verbose = verbose
  end

  # Crawl all accumulated URLs and create TweetLinks
  def crawl_all(urls_to_crawl, primary_source)
    urls_to_crawl.uniq { |item| item[:url] }.each do |item|
      crawl_linked_url(item[:url], item[:tweet_source])
    end
  end

  # Crawl a single URL and create ContentSource + TweetLink
  def crawl_linked_url(url, tweet_source)
    # Check if we already have this URL
    existing_source = ContentSource.find_by_url(url)

    if existing_source
      log "      [URL] CACHED: #{url.truncate(60)}"
      TweetLinkCreator.new(x_account: @x_account).create(tweet_source, existing_source)

      # Process body images if never done (backfill for old articles)
      if existing_source.body_images_processed_at.nil? && existing_source.raw_content.present?
        log "      Processing article body images: #{existing_source.source_url.truncate(50)}"
        ContentMediaProcessor.process(existing_source, verbose: @verbose)
        existing_source.update!(body_images_processed_at: Time.current)
      end

      return existing_source
    end

    log "      [URL] CRAWLING: #{url.truncate(60)}"
    Rails.logger.info "[TweetUrlCrawler] Crawling linked URL: #{url}"

    begin
      article_data = FirecrawlService.scrape(url)

      unless article_data[:content].present?
        log "      [URL] NO CONTENT: #{url.truncate(60)}"
        return nil
      end

      org = OrganizationMatcher.find_for_url(url)

      linked_source = ContentSource.create!(
        source_url: url,
        source_type: determine_source_type(url),
        title: article_data[:title],
        author: article_data[:author],
        raw_content: article_data[:content],
        published_at: article_data[:published_at],
        organization: org,
        metadata: article_data[:metadata].merge(
          linked_from_tweet: tweet_source.id,
          crawled_via: "x_thread_link"
        )
      )

      log "      [URL] CREATED: #{linked_source.title&.truncate(40) || 'untitled'} (#{article_data[:content].length} chars)"

      ContentIngestionService.new(linked_source).ingest

      # Download og:image and body images, run OCR
      ContentMediaProcessor.process(linked_source, verbose: @verbose)
      linked_source.update!(body_images_processed_at: Time.current)

      TweetLinkCreator.new(x_account: @x_account).create(tweet_source, linked_source)
      AffinityScoreAgent.new(linked_source).score!

      linked_source
    rescue FirecrawlService::Error => e
      log "      [URL] FIRECRAWL ERROR: #{e.message.truncate(60)}"
      Rails.logger.error "[TweetUrlCrawler] Failed to crawl #{url}: #{e.message}"
      nil
    rescue => e
      log "      [URL] ERROR: #{e.message.truncate(60)}"
      Rails.logger.error "[TweetUrlCrawler] Unexpected error crawling #{url}: #{e.message}"
      nil
    end
  end

  # Determine content source type from URL
  def determine_source_type(url)
    uri = URI.parse(url)
    host = uri.host.to_s.downcase

    if host.include?("substack.com")
      :substack
    elsif host.include?("sfstandard.com") || host.include?("sfexaminer.com") ||
          host.include?("sfchronicle.com") || host.include?("missionlocal.org")
      :news
    else
      :blog_post
    end
  rescue URI::InvalidURIError
    :blog_post
  end

  private

  def log(message)
    if @verbose
      puts message
      $stdout.flush
    end
    Rails.logger.info "[TweetUrlCrawler] #{message}"
  end
end
