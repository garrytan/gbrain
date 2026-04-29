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

  attr_reader :url, :source, :verbose, :newsroom

  # Resolution order: explicit newsroom kwarg → existing source's newsroom
  # (when re-fetching) → Current.newsroom (HTTP context). Raises when none
  # resolves — every caller must know which newsroom this fetch belongs to,
  # because the resulting ContentSource is per-newsroom.
  def initialize(url, source: nil, verbose: false, newsroom: nil)
    @url = url
    @source = source
    @verbose = verbose
    @newsroom = newsroom || source&.newsroom || Current.newsroom
    if @newsroom.nil?
      raise ArgumentError,
        "UrlContentFetcher requires a newsroom (kwarg, existing source, or Current.newsroom). " \
        "Caller: #{caller_locations(2, 1)&.first}"
    end
    self.verbose_logging = verbose
  end

  # Class method for convenience
  def self.fetch(url, source: nil, verbose: false, newsroom: nil)
    new(url, source: source, verbose: verbose, newsroom: newsroom).fetch
  end

  # Main entry point - detects URL type and routes to appropriate fetcher
  def fetch
    log "[UrlContentFetcher].fetch - #{@url.truncate(60)}"

    type, opts = detect_and_route(@url)
    case type
    when :pdf
      indent { log "[UrlContentFetcher].fetch - detected PDF" }
      fetch_pdf
    when :youtube
      indent { log "[UrlContentFetcher].fetch - detected YouTube" }
      fetch_youtube
    when :social_media
      indent { log "[UrlContentFetcher].fetch - detected #{opts[:platform]}" }
      fetch_social_media(opts[:platform], opts[:source_type])
    else
      fetch_article
    end
  end

  private

  # Unified URL type detection — used by both top-level routing AND redirect re-check.
  # Returns [type_symbol, opts_hash] or [nil, nil] for articles.
  #
  #   detect_and_route("https://youtu.be/abc")
  #   # => [:youtube, nil]
  #
  #   detect_and_route("https://www.instagram.com/reel/DAk3pQ1O7Lm/")
  #   # => [:social_media, { platform: :instagram, source_type: :instagram_post }]
  #
  def detect_and_route(url)
    if PdfUrlDetector.pdf_url?(url)
      [:pdf, nil]
    elsif YoutubeUrlDetector.youtube_url?(url)
      [:youtube, nil]
    elsif InstagramUrlDetector.instagram_url?(url)
      [:social_media, { platform: :instagram, source_type: :instagram_post }]
    elsif TiktokUrlDetector.tiktok_url?(url)
      [:social_media, { platform: :tiktok, source_type: :tiktok_video }]
    elsif ThreadsUrlDetector.threads_url?(url)
      [:social_media, { platform: :threads, source_type: :threads_post }]
    else
      [nil, nil]
    end
  end

  def fetch_social_media(platform, source_type)
    log "[UrlContentFetcher].fetch_social_media - #{platform} #{@url.truncate(60)}"

    # Resolve TikTok short URLs (vm.tiktok.com/CODE) before normalization
    if platform == :tiktok && TiktokUrlDetector.short_url?(@url)
      resolved = TiktokUrlDetector.resolve_short_url(@url)
      if resolved
        indent { log "[UrlContentFetcher].fetch_social_media - resolved short URL to #{resolved}" }
        @url = resolved
      end
    end

    # Normalize URL via platform detector
    detector = { instagram: InstagramUrlDetector, tiktok: TiktokUrlDetector, threads: ThreadsUrlDetector }[platform]
    canonical_url = detector.normalize_url(@url) || @url

    ensure_source!(source_type: source_type)
    @source.mark_crawling!

    # Update to canonical URL for dedup consistency
    @source.update!(source_url: canonical_url) if canonical_url != @source.source_url

    # Fetch oEmbed metadata
    begin
      oembed_result = OembedService.new(verbose: @verbose).fetch(@url, platform: platform)

      if oembed_result[:success]
        caption = OembedService.extract_caption_from_html(oembed_result[:html])

        @source.update!(
          title: oembed_result[:title].presence || caption&.truncate(100) || "#{platform.to_s.titleize} post",
          raw_content: caption,
          word_count: caption&.split(/\s+/)&.count,
          crawl_status: :crawl_complete,
          last_fetched_at: Time.current,
          metadata: (@source.metadata || {}).merge(
            "platform" => platform.to_s,
            "author_name" => oembed_result[:author_name],
            "author_url" => oembed_result[:author_url],
            "thumbnail_url" => oembed_result[:thumbnail_url],
            "fetched_via" => "oembed"
          )
        )

        indent { log "[UrlContentFetcher].fetch_social_media - oEmbed success, author=#{oembed_result[:author_name]}" }
      else
        indent { log "[UrlContentFetcher].fetch_social_media - oEmbed failed: #{oembed_result[:error]}" }
        # Store URL-only (graceful degradation)
        @source.update!(
          title: "#{platform.to_s.titleize} post",
          crawl_status: :crawl_complete,
          last_fetched_at: Time.current,
          metadata: (@source.metadata || {}).merge("platform" => platform.to_s, "oembed_error" => oembed_result[:error])
        )
      end
    rescue OembedService::AuthError => e
      indent { log "[UrlContentFetcher].fetch_social_media - auth error: #{e.message}" }
      @source.update!(
        title: "#{platform.to_s.titleize} post",
        crawl_status: :crawl_complete,
        last_fetched_at: Time.current,
        metadata: (@source.metadata || {}).merge("platform" => platform.to_s, "auth_error" => e.message)
      )
    end

    # Download actual video via yt-dlp (TikTok, Instagram Reels, Threads)
    download_social_media_video(platform)

    # Fetch video transcript for TikTok and Instagram Reels
    fetch_social_media_transcript(platform) if should_fetch_transcript?(platform)

    # Download thumbnail and process media (runs OCR on photos automatically)
    process_social_media_thumbnail(platform)

    @source
  end

  def should_fetch_transcript?(platform)
    return true if platform == :tiktok
    return true if platform == :instagram && InstagramUrlDetector.post_type(@url) == :reel
    false
  end

  def fetch_social_media_transcript(platform)
    begin
      indent { log "[UrlContentFetcher].fetch_social_media - fetching transcript via Supadata..." }
      result = SupadataTranscriptService.new(verbose: @verbose).fetch_url_transcript(@url)

      if result[:success] && result[:transcript].present?
        # Append transcript to existing caption
        existing = @source.raw_content.to_s
        combined = [existing, "\n\n[Transcript]\n#{result[:transcript]}"].reject(&:blank?).join
        @source.update!(
          raw_content: combined,
          word_count: combined.split(/\s+/).count,
          metadata: (@source.metadata || {}).merge("transcript_source" => result[:source])
        )

        indent { log "[UrlContentFetcher].fetch_social_media - transcript: #{result[:transcript]&.length || 0} chars" }

        @source.summarize_if_needed!(verbose: @verbose)
      else
        indent { log "[UrlContentFetcher].fetch_social_media - no transcript: #{result[:error]}" }
      end
    rescue => e
      indent { log "[UrlContentFetcher].fetch_social_media - transcript error: #{e.message}" }
      Sentry.capture_exception(e, level: :warning, extra: {
        source_id: @source.id,
        platform: platform,
        stage: "transcript_fetch"
      })
    end
  end

  def download_social_media_video(platform)
    return unless SocialMediaVideoDownloader.supported_url?(@url)

    indent { log "[UrlContentFetcher].download_social_media_video - downloading via yt-dlp..." }

    result = SocialMediaVideoDownloader.new(@url, verbose: @verbose).download!

    # Create ContentMedia and attach the downloaded video
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      source_url: @url,
      position: @source.content_media.count,
      processing_status: :pending
    )

    begin
      media.file.attach(
        io: File.open(result[:path], "rb"),
        filename: "#{platform}_video_#{media.id}.mp4",
        content_type: result[:content_type]
      )
    rescue => attach_err
      media.destroy
      raise attach_err
    end

    indent { log "[UrlContentFetcher].download_social_media_video - attached as ContentMedia ##{media.id}" }
  rescue SocialMediaVideoDownloader::BinaryMissingError => e
    indent { log "[UrlContentFetcher].download_social_media_video - yt-dlp not installed, skipping video download" }
  rescue SocialMediaVideoDownloader::DownloadError => e
    indent { log "[UrlContentFetcher].download_social_media_video - download failed: #{e.message}" }
    Sentry.capture_exception(e, level: :warning, extra: {
      source_id: @source&.id,
      platform: platform,
      stage: "video_download"
    })
  rescue => e
    indent { log "[UrlContentFetcher].download_social_media_video - unexpected error: #{e.message}" }
    Sentry.capture_exception(e, level: :warning, extra: {
      source_id: @source&.id,
      platform: platform,
      stage: "video_download"
    })
  ensure
    # Clean up temp dir
    FileUtils.rm_rf(result[:tmpdir]) if result.is_a?(Hash) && result[:tmpdir]
  end

  def process_social_media_thumbnail(platform)
    thumbnail_url = @source.metadata&.dig("thumbnail_url")
    return unless thumbnail_url.present?

    begin
      indent { log "[UrlContentFetcher].fetch_social_media - processing thumbnail..." }
      ContentMediaProcessor.process(@source, verbose: @verbose)
    rescue => e
      indent { log "[UrlContentFetcher].fetch_social_media - thumbnail error: #{e.message}" }
      Sentry.capture_exception(e, level: :warning, extra: {
        source_id: @source.id,
        platform: platform,
        stage: "thumbnail_processing"
      })
    end
  end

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
      # or by canonical URL (fallback dedup) — both scoped per newsroom.
      existing = ContentSource
        .youtube_videos
        .where(newsroom_id: @newsroom.id)
        .find_by("metadata->>'video_id' = ?", video_id)
      existing ||= ContentSource.find_by(source_url: canonical_url, newsroom_id: @newsroom.id)

      if existing
        indent do
          log "[UrlContentFetcher].fetch_youtube - found existing ContentSource:#{existing.id}"
        end
        return existing
      end

      # Create ContentSource for YouTube video
      youtube_source = ContentSource.create!(
        newsroom: @newsroom,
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

      # Re-check URL type after redirect (handles t.co, bit.ly → social media/PDF/YouTube)
      final_url = result[:final_url] || result[:source_url] || @url
      if final_url != @url
        indent { log "[UrlContentFetcher].fetch_article - redirected to #{final_url.truncate(60)}" }

        redirect_type, redirect_opts = detect_and_route(final_url)
        if redirect_type
          @url = final_url
          case redirect_type
          when :youtube
            return fetch_youtube
          when :pdf
            @source.update!(source_url: final_url, source_type: :pdf_document)
            return fetch_pdf
          when :social_media
            @source.update!(source_url: final_url, source_type: redirect_opts[:source_type])
            return fetch_social_media(redirect_opts[:platform], redirect_opts[:source_type])
          end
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

    @source = ContentSource.find_by_url(@url, newsroom: @newsroom)
    return if @source

    @source = ContentSource.create!(
      newsroom: @newsroom,
      source_url: @url,
      source_type: source_type,
      crawl_status: :crawl_pending
    )

    indent do
      log "[UrlContentFetcher].ensure_source! - created ContentSource:#{@source.id}"
    end
  end

  def update_source_with_article_data(result)
    merged_metadata = (@source.metadata || {}).symbolize_keys.merge(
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
