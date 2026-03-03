# Unified URL content fetching - routes to appropriate service based on URL type
#
# Handles:
#   - PDF URLs → PdfExtractionService + PdfHostingService
#   - YouTube URLs → YoutubeTranscriptService (returns ContentSource)
#   - Article URLs → CaptainService (WaPo/NYT/SF Standard) or FirecrawlService
#
# Article fetch priority:
#   1. CaptainService for supported domains (washingtonpost.com, nytimes.com, sfstandard.com)
#   2. FirecrawlService for everything else (or as fallback if Captain fails)
#   3. URL-only storage for paywalled sites that block both
#
# Also handles redirects: if Firecrawl follows a redirect to a PDF/YouTube URL,
# this service detects it and re-routes appropriately.
#
# Usage:
#   result = UrlContentFetcher.fetch(url, source: content_source, verbose: true)
#   # => ContentSource for all content types (articles, PDFs, YouTube)
#
class UrlContentFetcher
  include VerboseLogging
  include GracefulShutdown
  include ArticleContentCleaner

  def kill_file_name
    "url_fetcher"
  end

  attr_reader :url, :source, :verbose

  def initialize(url, source: nil, verbose: false)
    @url = url
    @source = source
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Class method for convenience
  def self.fetch(url, source: nil, verbose: false)
    new(url, source: source, verbose: verbose).fetch
  end

  # Main entry point - detects URL type and routes to appropriate fetcher
  def fetch
    log "[UrlContentFetcher].fetch - #{@url.truncate(60)}"

    # Check URL type and route appropriately
    if PdfUrlDetector.pdf_url?(@url)
      indent do
        log "[UrlContentFetcher].fetch - detected PDF"
      end
      fetch_pdf
    elsif YoutubeUrlDetector.youtube_url?(@url)
      indent do
        log "[UrlContentFetcher].fetch - detected YouTube"
      end
      fetch_youtube
    else
      fetch_article
    end
  end

  private

  def fetch_pdf
    ensure_source!(source_type: :pdf_document)

    log "[UrlContentFetcher].fetch_pdf - #{@url.truncate(60)}"

    # Extract text and charts
    PdfExtractionService.new(@source, verbose: @verbose).extract!

    # Host in S3 for permanence
    PdfHostingService.new(@source, verbose: @verbose).host!

    @source
  end

  def fetch_youtube
    video_id = YoutubeUrlDetector.extract_video_id(@url)
    return nil unless video_id

    log "[UrlContentFetcher].fetch_youtube - video_id=#{video_id}"

    # Normalize URL to canonical format for deduplication
    canonical_url = YoutubeUrlDetector.normalize_url(@url)

    # When @source is already a YouTube video (e.g., from crawl_safely for deferred
    # processing), skip dedup and process the source directly. If @source is a different
    # type (e.g., article that redirected to YouTube), use normal dedup + create flow.
    if @source&.source_type == "youtube_video"
      youtube_source = @source
    else
      # Check for existing ContentSource by video_id in metadata (primary dedup)
      # or by canonical URL (fallback dedup)
      existing = ContentSource.youtube_videos.find_by("metadata->>'video_id' = ?", video_id)
      existing ||= ContentSource.find_by(source_url: canonical_url)

      if existing
        indent do
          log "[UrlContentFetcher].fetch_youtube - found existing ContentSource:#{existing.id}"
        end
        return existing
      end

      # Create ContentSource for YouTube video
      youtube_source = ContentSource.create!(
        source_url: canonical_url,
        source_type: :youtube_video,
        crawl_status: :crawling,
        metadata: { "video_id" => video_id }
      )

      indent do
        log "[UrlContentFetcher].fetch_youtube - created ContentSource:#{youtube_source.id}"
      end
    end

    # Fetch transcript and metadata
    begin
      result = YoutubeTranscriptService.new(verbose: @verbose).fetch_transcript(video_id)

      if result[:success]
        youtube_source.update!(
          title: result[:title] || "YouTube Video",
          raw_content: result[:transcript],
          word_count: result[:transcript]&.split(/\s+/)&.count,
          crawl_status: :crawl_complete,
          last_fetched_at: Time.current,
          metadata: youtube_source.metadata.merge(
            "channel" => result[:channel],
            "duration_seconds" => result[:duration],
            "transcript_source" => result[:source],
            "thumbnail_url" => YoutubeUrlDetector.thumbnail_url(video_id)
          )
        )

        indent do
          log "[UrlContentFetcher].fetch_youtube - transcript fetched, #{result[:transcript]&.length || 0} chars"
        end

        # Summarize if needed (long transcripts)
        youtube_source.summarize_if_needed!(verbose: @verbose)
      else
        youtube_source.update!(
          crawl_status: :crawl_error,
          last_error: result[:error],
          error_count: 1
        )

        indent do
          log "[UrlContentFetcher].fetch_youtube - ERROR: #{result[:error]}"
        end
      end
    rescue => e
      youtube_source.mark_crawl_error!(e.message)
      indent do
        log "[UrlContentFetcher].fetch_youtube - ERROR: #{e.message}"
      end
    end

    # Only process thumbnail if transcript succeeded - the guard condition
    # intentionally skips thumbnail processing when crawl_status is :crawl_error
    if youtube_source.crawl_status == "crawl_complete"
      begin
        indent do
          log "[UrlContentFetcher].fetch_youtube - processing thumbnail..."
          ContentMediaProcessor.process(youtube_source, verbose: @verbose)
        end
      rescue => e
        # Thumbnail is non-critical - log warning but don't fail the fetch
        indent do
          log "[UrlContentFetcher].fetch_youtube - thumbnail processing failed: #{e.message}"
        end
        Sentry.capture_exception(e, level: :warning, extra: {
          source_id: youtube_source.id,
          video_id: video_id,
          stage: "thumbnail_processing"
        })
      end
    end

    youtube_source
  end

  # Known paywalled domains that frequently block scrapers
  PAYWALLED_DOMAINS = %w[
    nytimes.com
    wsj.com
    washingtonpost.com
    ft.com
    economist.com
    bloomberg.com
    theathletic.com
    newyorker.com
    wired.com
    thetimes.co.uk
  ].freeze

  def fetch_article
    log "[UrlContentFetcher].fetch_article - #{@url.truncate(60)}"

    ensure_source!(source_type: :article)
    @source.mark_crawling!

    # Captain-first for supported domains (WaPo, NYT, SF Standard)
    if CaptainService.available? && CaptainService.supported_url?(@url)
      begin
        return fetch_via_captain
      rescue CaptainService::Error => e
        indent do
          log "[UrlContentFetcher].fetch_article - Captain failed (#{e.class.name.demodulize}): #{e.message}, falling back to Firecrawl"
        end
        # Fall through to Firecrawl
      end
    end

    begin
      result = FirecrawlService.scrape(@url)

      # Check for redirects to PDF or YouTube
      final_url = result[:final_url] || result[:source_url] || @url
      if final_url != @url
        indent do
          log "[UrlContentFetcher].fetch_article - redirected to #{final_url.truncate(60)}"
        end

        # Re-check URL type after redirect
        if YoutubeUrlDetector.youtube_url?(final_url)
          @url = final_url
          return fetch_youtube
        elsif PdfUrlDetector.pdf_url?(final_url)
          @url = final_url
          @source.update!(source_url: final_url, source_type: :pdf_document)
          return fetch_pdf
        end
      end

      update_source_with_article_data(result)

      # Summarize long articles (same as YouTube transcripts)
      if @source.needs_summary?
        indent do
          log "[UrlContentFetcher].fetch_article - summarizing (#{@source.raw_content&.length} chars)..."
        end
        @source.summarize_if_needed!(verbose: @verbose)
      end

      @source
    rescue FirecrawlService::Error => e
      # Handle 403/paywall errors gracefully for known paywalled sites
      if e.message.include?("403") && paywalled_domain?(@url)
        handle_paywalled_article(e.message)
        @source
      else
        @source.mark_crawl_error!(e.message)
        raise
      end
    end
  end

  def fetch_via_captain
    indent do
      log "[UrlContentFetcher].fetch_via_captain - #{@url.truncate(60)}"
    end

    result = CaptainService.fetch_article(@url, caller_name: "url_fetcher", caller_context: "source_#{@source&.id}")

    # Guard: Captain returned no content — treat as failure, fall through to Firecrawl
    if result[:content].blank?
      raise CaptainService::Error, "Captain returned empty content for #{@url}"
    end

    normalized = normalize_captain_result(result)
    update_source_with_article_data(normalized)

    @source.summarize_if_needed!(verbose: @verbose)

    indent do
      log "[UrlContentFetcher].fetch_via_captain - complete, #{@source.raw_content&.length || 0} chars"
    end

    @source
  end

  # Map CaptainService response to the format update_source_with_article_data expects
  def normalize_captain_result(result)
    {
      title: result[:title],
      content: result[:content],
      author: result[:author],
      published_date: result[:date],
      source_url: result[:url],
      _captain_metadata: {
        "fetched_via" => "captain",
        "captain_dataset" => result[:dataset],
        "captain_chars" => result[:chars]
      }
    }
  end

  def paywalled_domain?(url)
    host = URI.parse(url).host&.downcase rescue nil
    return false unless host
    PAYWALLED_DOMAINS.any? { |domain| host.include?(domain) }
  end

  def handle_paywalled_article(error_message)
    indent do
      log "[UrlContentFetcher].fetch_article - paywalled site, storing URL only"
    end

    # Try to fetch basic metadata via simple HTTP request
    title = fetch_og_title(@url)

    @source.update!(
      title: title || extract_title_from_url(@url),
      crawl_status: :crawl_complete,
      last_fetched_at: Time.current,
      metadata: (@source.metadata || {}).merge(
        "paywall_blocked" => true,
        "paywall_error" => error_message,
        "fetched_at" => Time.current.iso8601
      )
    )
  end

  def fetch_og_title(url)
    require "net/http"
    require "nokogiri"

    uri = URI.parse(url)
    response = Net::HTTP.get_response(uri)

    return nil unless response.is_a?(Net::HTTPSuccess)

    doc = Nokogiri::HTML(response.body)
    og_title = doc.at('meta[property="og:title"]')&.[]("content")
    og_title || doc.at("title")&.text
  rescue => e
    indent do
      log "[UrlContentFetcher].fetch_og_title - failed: #{e.message}"
    end
    nil
  end

  def extract_title_from_url(url)
    # Extract something readable from the URL path
    path = URI.parse(url).path rescue ""
    # Get last segment, replace hyphens with spaces, titleize
    segment = path.split("/").last&.gsub(/\.html?$/, "")
    segment&.gsub("-", " ")&.titleize
  end

  def ensure_source!(source_type:)
    return if @source

    @source = ContentSource.find_by_url(@url)
    return if @source

    @source = ContentSource.create!(
      source_url: @url,
      source_type: source_type,
      crawl_status: :crawl_pending
    )

    indent do
      log "[UrlContentFetcher].ensure_source! - created ContentSource:#{@source.id}"
    end
  end

  def update_source_with_article_data(result)
    merged_metadata = (@source.metadata || {}).merge(
      description: result[:description],
      og_image: result[:og_image],
      author: result[:author],
      published_date: result[:published_date],
      source_url: result[:source_url]
    )

    # Merge Captain-specific metadata if present (fetched_via, captain_dataset, etc.)
    merged_metadata.merge!(result[:_captain_metadata]) if result[:_captain_metadata]

    @source.update!(
      title: result[:title],
      raw_content: result[:markdown] || result[:content],
      clean_content: clean_markdown_content(result[:markdown] || result[:content]),
      metadata: merged_metadata,
      crawl_status: :crawl_complete,
      last_fetched_at: Time.current
    )

    # Calculate word count for articles too
    if @source.raw_content.present?
      @source.update!(word_count: @source.raw_content.split(/\s+/).count)
    end

    indent do
      log "[UrlContentFetcher].fetch_article - complete, #{@source.raw_content&.length || 0} chars"
    end
  end
end
