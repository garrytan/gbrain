# frozen_string_literal: true

# Shared URL type detection for routing URLs to appropriate handlers.
# Extracted from PostContentAdderService to avoid duplicating detection logic.
#
# Include in services that need to route URLs by type
# (PostContentAdderService, VideoGenUrlProcessor).
#
# URL TYPE DETECTION FLOW
# =======================
#
# detect_url_type(url)
#   ├── :youtube    → YoutubeUrlDetector
#   ├── :tweet      → twitter.com|x.com /status/ pattern
#   ├── :social_media → Instagram, TikTok, or Threads detector
#   ├── :pdf        → PdfUrlDetector
#   ├── :media      → direct file extension (.mp4, .jpg, etc.)
#   └── :article    → anything else
#
# Each including service implements its own handlers per type.
module UrlRoutingConcern
  extend ActiveSupport::Concern

  # Returns a symbol identifying the URL type.
  # Including services use this to route to appropriate handlers.
  def detect_url_type(url)
    if YoutubeUrlDetector.youtube_url?(url)
      :youtube
    elsif tweet_url?(url)
      :tweet
    elsif social_media_url?(url)
      :social_media
    elsif PdfUrlDetector.pdf_url?(url)
      :pdf
    elsif media_url?(url)
      :media
    else
      :article
    end
  end

  # Detect if a URL points to a social media video platform
  def social_media_url?(url)
    InstagramUrlDetector.instagram_url?(url) ||
      TiktokUrlDetector.tiktok_url?(url) ||
      ThreadsUrlDetector.threads_url?(url)
  end

  # Resolve social media URLs to canonical form for dedup lookups
  def resolve_social_media_canonical(url)
    if TiktokUrlDetector.short_url?(url)
      TiktokUrlDetector.resolve_short_url(url)
    elsif TiktokUrlDetector.tiktok_url?(url)
      TiktokUrlDetector.normalize_url(url)
    elsif InstagramUrlDetector.instagram_url?(url)
      InstagramUrlDetector.normalize_url(url)
    elsif ThreadsUrlDetector.threads_url?(url)
      ThreadsUrlDetector.normalize_url(url)
    end
  rescue => e
    Rails.logger.warn "[UrlRoutingConcern] resolve_social_media_canonical failed: #{e.message}"
    nil
  end

  private

  def tweet_url?(url)
    url.match?(%r{(?:twitter\.com|x\.com)/\w+/status/\d+})
  end

  def media_url?(url)
    url.match?(/\.(jpg|jpeg|png|gif|webp|mp4|mov|webm)(\?|$)/i)
  end

  def detect_media_type(url)
    url.match?(/\.(mp4|mov|webm)/i) ? :video : :photo
  end
end
