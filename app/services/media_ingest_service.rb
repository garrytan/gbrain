# Creates a ContentSource + placeholder ContentMedia from a URL, then queues processing.
#
# Usage:
#   result = MediaIngestService.ingest_from_url("https://youtube.com/watch?v=abc123",
#     research_instructions: "Look for budget claims")
#
#   result[:success]        # => true
#   result[:content_media]  # => ContentMedia (placeholder, processing_status: :pending)
#   result[:content_source] # => ContentSource
#
class MediaIngestService
  def self.ingest_from_url(url, research_instructions: nil)
    new(url, research_instructions: research_instructions).ingest
  end

  def initialize(url, research_instructions: nil)
    @url = url.strip
    @research_instructions = research_instructions
  end

  def ingest
    # Validate URL
    uri = URI.parse(@url)
    unless uri.is_a?(URI::HTTP) || uri.is_a?(URI::HTTPS)
      return { success: false, error: "Invalid URL — must start with http:// or https://" }
    end

    # Canonicalize URL to match ContentSource's before_validation
    canonical_url = ContentSource.canonicalize_url(@url)

    # Admin-triggered ingestion runs in HTTP context — Current.newsroom is
    # set by ApplicationController via outlet routing. Hard-fail if it's
    # missing rather than silently routing to GL.
    newsroom = Current.newsroom
    raise ArgumentError, "MediaIngestService requires Current.newsroom (set by outlet routing)" if newsroom.nil?

    # Dedup: check if already ingested in this newsroom
    existing_source = ContentSource.find_by(source_url: canonical_url, newsroom_id: newsroom.id)
    if existing_source
      existing_media = existing_source.content_media.first
      if existing_media
        return { success: true, content_media: existing_media, content_source: existing_source }
      end
    end

    # Detect media type from URL
    media_type = detect_media_type(@url)

    # Create content source
    source = existing_source || ContentSource.create!(
      newsroom: newsroom,
      source_type: detect_source_type(@url),
      source_url: @url,
      title: "Processing...",
      crawl_status: :crawl_pending
    )

    # Create placeholder content media
    media = source.content_media.create!(
      media_type: media_type,
      processing_status: :pending,
      research_instructions: @research_instructions,
      metadata: { "source" => "admin_ingest" }
    )

    # Queue the ingest job
    MediaIngestJob.perform_later(source.id, media.id)

    { success: true, content_media: media, content_source: source }
  rescue URI::InvalidURIError
    { success: false, error: "Invalid URL format" }
  rescue ActiveRecord::RecordNotUnique
    # Race condition: another request created the same source.
    # Current.newsroom is guaranteed set by the precondition above.
    source = ContentSource.find_by!(
      source_url: ContentSource.canonicalize_url(@url),
      newsroom_id: Current.newsroom.id
    )
    media = source.content_media.first
    { success: true, content_media: media, content_source: source }
  rescue => e
    Rails.logger.error "[MediaIngestService] ingest failed: #{e.class} - #{e.message}"
    { success: false, error: e.message }
  end

  private

  def detect_media_type(url)
    if YoutubeUrlDetector.youtube_url?(url)
      :youtube
    elsif PdfUrlDetector.pdf_url?(url)
      :pdf_page
    else
      :photo # Refined during processing
    end
  end

  def detect_source_type(url)
    if YoutubeUrlDetector.youtube_url?(url)
      :youtube_video
    elsif PdfUrlDetector.pdf_url?(url)
      :pdf_document
    else
      :article
    end
  end
end
