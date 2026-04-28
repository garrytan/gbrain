# frozen_string_literal: true

# Processes URLs from a VideoGen's source_urls and finds video ContentMedia.
#
# URL TYPE HANDLING
# =================
#
# detect_url_type(url)  (from UrlRoutingConcern)
#   ├── :youtube      → UrlContentFetcher → find video ContentMedia
#   ├── :tweet        → ThreadIngestionService → find video ContentMedia on source
#   ├── :social_media → UrlContentFetcher → SocialMediaVideoDownloader → ContentMedia
#   ├── :media        → ContentMediaProcessor.download_and_attach → ContentMedia
#   └── :article/:pdf → skip (non-video URL)
#
# For each video ContentMedia found, creates VideoGenSource(role: "input").
#
class VideoGenUrlProcessor
  include UrlRoutingConcern
  include VerboseLogging

  attr_reader :video_gen, :verbose

  def initialize(video_gen, verbose: false)
    @video_gen = video_gen
    @verbose = verbose
    # VideoGen URL ingestion writes per-newsroom ContentSources/ContentMedia.
    # Orphan video_gens (no associated post) can't resolve a newsroom — raise
    # rather than silently routing into GL.
    @newsroom = video_gen.post&.newsroom
    raise "VideoGenUrlProcessor: video_gen ##{video_gen.id} has no post; cannot resolve newsroom" if @newsroom.nil?
    self.verbose_logging = verbose
  end

  def process_urls!
    urls = video_gen.source_urls
    return if urls.empty?

    log "[VideoGenUrlProcessor].process_urls! - processing #{urls.count} URLs"

    urls.each do |url|
      begin
        process_url(url)
      rescue => e
        log "[VideoGenUrlProcessor].process_urls! - error on #{url.truncate(60)}: #{e.message}"
        Rails.logger.error "[VideoGenUrlProcessor] #{e.message}\n#{e.backtrace&.first(3)&.join("\n")}"
      end
    end

    log "[VideoGenUrlProcessor].process_urls! - done. #{video_gen.input_media.count} input media found."
  end

  private

  def process_url(url)
    type = detect_url_type(url)

    case type
    when :youtube
      process_youtube(url)
    when :tweet
      process_tweet(url)
    when :social_media
      process_social_media(url)
    when :media
      process_direct_media(url)
    else
      indent { log "[VideoGenUrlProcessor] - skipping non-video URL (#{type}): #{url.truncate(60)}" }
    end
  end

  def process_youtube(url)
    indent { log "[VideoGenUrlProcessor].process_youtube - #{url.truncate(60)}" }

    video_id = extract_youtube_video_id(url)
    source = UrlContentFetcher.fetch(url, verbose: @verbose, newsroom: @newsroom)

    # Prefer existing youtube-typed ContentMedia on the source
    if source
      youtube_media = source.content_media.where(media_type: [:youtube, :video])
      if youtube_media.any?
        youtube_media.each { |media| link_input_media(media, source) }
        return
      end
    end

    # Fallback: create a lightweight YouTube ContentMedia (no file download needed —
    # Mosaic handles YouTube natively via its own yt-dlp)
    if video_id
      source ||= ContentSource.find_or_create_by!(
        source_url: ContentSource.canonicalize_url("https://www.youtube.com/watch?v=#{video_id}"),
        newsroom_id: @newsroom.id
      ) do |s|
        s.source_type = :youtube
        s.title = "YouTube video #{video_id}"
      end

      media = source.content_media.find_or_create_by!(media_type: :youtube) do |m|
        m.source_id = video_id
        m.original_url = url
        m.processing_status = :complete
      end
      link_input_media(media, source)
    end
  end

  def extract_youtube_video_id(url)
    if url.match?(/youtu\.be/)
      url.match(%r{youtu\.be/([^?&]+)})&.captures&.first
    else
      url.match(/[?&]v=([^&]+)/)&.captures&.first
    end
  end

  def process_tweet(url)
    tweet_id = url.match(/status\/(\d+)/)[1] rescue nil
    return unless tweet_id

    indent { log "[VideoGenUrlProcessor].process_tweet - tweet #{tweet_id}" }

    x_account = XAccount.find_by(username: AppConstants.mosaic[:default_x_username]) || XAccount.first
    unless x_account
      indent { log "[VideoGenUrlProcessor].process_tweet - no X account available" }
      return
    end

    # Fetch and ingest tweet
    tweet_data = XApiService.new.fetch_tweet(tweet_id)
    unless tweet_data
      indent { log "[VideoGenUrlProcessor].process_tweet - failed to fetch tweet" }
      return
    end

    source = ThreadIngestionService.new(x_account, verbose: @verbose, newsroom: @newsroom).ingest_tweet_with_context(tweet_data)
    return unless source

    # Find video media on this tweet's source
    source.content_media.where(media_type: [:video, :youtube]).each do |media|
      link_input_media(media, source)
    end
  end

  def process_social_media(url)
    indent { log "[VideoGenUrlProcessor].process_social_media - #{url.truncate(60)}" }

    source = UrlContentFetcher.fetch(url, verbose: @verbose, newsroom: @newsroom)
    return unless source

    # Find video media (UrlContentFetcher + SocialMediaVideoDownloader creates these)
    source.content_media.where(media_type: :video).each do |media|
      link_input_media(media, source)
    end
  end

  def process_direct_media(url)
    return unless url.match?(/\.(mp4|mov|webm)(\?|$)/i) # Only video, not images

    indent { log "[VideoGenUrlProcessor].process_direct_media - #{url.truncate(60)}" }

    # Create a temporary source to hold the media
    source = ContentSource.find_or_create_by!(
      source_url: ContentSource.canonicalize_url(url),
      newsroom_id: @newsroom.id
    ) do |s|
      s.source_type = :article
      s.title = "Direct video: #{File.basename(URI.parse(url).path).truncate(50)}"
    end

    media = ContentMediaProcessor.download_and_attach(
      source, url, media_type: :video
    )
    link_input_media(media, source) if media
  rescue => e
    indent { log "[VideoGenUrlProcessor].process_direct_media - failed: #{e.message}" }
  end

  def link_input_media(media, source = nil)
    return unless media

    # Skip if already linked
    return if video_gen.video_gen_sources.exists?(content_media: media, role: "input")

    VideoGenSource.create!(
      video_gen: video_gen,
      content_media: media,
      content_source: source,
      role: "input"
    )
    indent { log "[VideoGenUrlProcessor] - linked input media ##{media.id}" }
  rescue ActiveRecord::RecordNotUnique
    # Race condition — already linked
  end
end
