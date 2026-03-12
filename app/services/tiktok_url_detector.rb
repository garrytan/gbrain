# Detects TikTok URLs and extracts video IDs
#
# Supports TikTok URL formats:
#   - tiktok.com/@user/video/VIDEO_ID   (standard video URLs)
#   - www.tiktok.com/@user/video/VIDEO_ID
#   - m.tiktok.com/@user/video/VIDEO_ID
#   - vm.tiktok.com/SHORTCODE           (short URLs)
#
# Does NOT match:
#   - tiktok.com/@user                   (profile URLs)
#   - tiktok.com/trending                (trending page)
#
class TiktokUrlDetector
  # TikTok video IDs are numeric (typically 19 digits)
  VIDEO_ID_PATTERN = /(\d{15,25})/

  # Short URL codes are alphanumeric (typically 8-12 chars)
  SHORT_CODE_PATTERN = /([a-zA-Z0-9]{6,15})/

  TIKTOK_URL_PATTERNS = [
    # Standard video URLs: tiktok.com/@user/video/VIDEO_ID
    %r{(?:https?://)?(?:www\.|m\.)?tiktok\.com/@[^/]+/video/#{VIDEO_ID_PATTERN}},
    # Short URLs: vm.tiktok.com/SHORTCODE
    %r{(?:https?://)?vm\.tiktok\.com/#{SHORT_CODE_PATTERN}}
  ].freeze

  # Check if URL is a TikTok video URL
  def self.tiktok_url?(url)
    return false if url.blank?

    TIKTOK_URL_PATTERNS.any? { |pattern| url.match?(pattern) }
  end

  # Extract video ID from TikTok URL
  # For standard URLs, returns the numeric video ID
  # For short URLs, returns the short code (resolution requires HTTP redirect)
  # Returns nil if not a valid TikTok URL
  def self.extract_video_id(url)
    return nil if url.blank?

    TIKTOK_URL_PATTERNS.each do |pattern|
      match = url.match(pattern)
      return match[1] if match
    end

    nil
  end

  # Check if this is a short URL that needs resolution
  def self.short_url?(url)
    return false if url.blank?

    url.match?(%r{(?:https?://)?vm\.tiktok\.com/})
  end

  # Normalize a standard TikTok video URL (strips tracking params)
  # Uses https://tiktok.com (no www) to match ContentSource.canonicalize_url
  # Short URLs cannot be normalized without HTTP resolution — use resolve_short_url first
  # Returns nil for short URLs or invalid URLs
  def self.normalize_url(url)
    return nil if url.blank?

    match = url.match(%r{(?:https?://)?(?:www\.|m\.)?tiktok\.com/(@[^/]+/video/\d{15,25})})
    return nil unless match

    "https://tiktok.com/#{match[1]}"
  end

  # Resolve a vm.tiktok.com short URL to its canonical long form via HTTP redirect.
  # Returns normalized URL string, or nil if resolution fails.
  # Timeout: 5 seconds. Graceful degradation — callers fall back to the raw short URL.
  def self.resolve_short_url(url)
    return nil unless short_url?(url)

    require "net/http"
    uri = URI.parse(url)
    response = Net::HTTP.start(uri.host, uri.port, use_ssl: true, open_timeout: 5, read_timeout: 5) do |http|
      request = Net::HTTP::Head.new(uri.request_uri)
      request["User-Agent"] = "Mozilla/5.0"  # TikTok rejects bot user agents
      http.request(request)
    end

    if response.is_a?(Net::HTTPRedirection) && response["location"]
      normalize_url(response["location"])
    end
  rescue => e
    Rails.logger.warn "[TiktokUrlDetector] Short URL resolution failed for #{url}: #{e.message}"
    nil
  end
end
