# Detects Instagram URLs and extracts post IDs
#
# Supports Instagram URL formats:
#   - instagram.com/p/POST_ID          (photo/carousel posts)
#   - instagram.com/reel/REEL_ID       (reels)
#   - instagram.com/tv/TV_ID           (IGTV, legacy)
#   - www.instagram.com/p/POST_ID
#   - m.instagram.com/p/POST_ID
#
# Does NOT match:
#   - instagram.com/username            (profile URLs)
#   - instagram.com/explore/            (explore page)
#   - instagram.com/stories/            (stories)
#
class InstagramUrlDetector
  # Instagram post IDs are base64url-encoded: a-z, A-Z, 0-9, -, _
  # Typically 11 characters but can vary (10-12+)
  POST_ID_PATTERN = /([a-zA-Z0-9_-]{10,})/

  # Only match content URLs (p/, reel/, tv/) — never bare profile URLs
  INSTAGRAM_URL_PATTERNS = [
    # Standard post URLs
    %r{(?:https?://)?(?:www\.|m\.)?instagram\.com/p/#{POST_ID_PATTERN}},
    # Reel URLs
    %r{(?:https?://)?(?:www\.|m\.)?instagram\.com/reel/#{POST_ID_PATTERN}},
    # IGTV URLs (legacy but still valid)
    %r{(?:https?://)?(?:www\.|m\.)?instagram\.com/tv/#{POST_ID_PATTERN}}
  ].freeze

  # Maps URL path segment to post type
  POST_TYPE_MAP = {
    "p" => :post,
    "reel" => :reel,
    "tv" => :tv
  }.freeze

  # Check if URL is an Instagram content URL (post, reel, or IGTV)
  def self.instagram_url?(url)
    return false if url.blank?

    INSTAGRAM_URL_PATTERNS.any? { |pattern| url.match?(pattern) }
  end

  # Extract post ID from Instagram URL
  # Returns nil if not a valid Instagram content URL
  def self.extract_post_id(url)
    return nil if url.blank?

    INSTAGRAM_URL_PATTERNS.each do |pattern|
      match = url.match(pattern)
      return match[1] if match
    end

    nil
  end

  # Detect the post type from the URL path
  # Returns :post, :reel, or :tv
  def self.post_type(url)
    return nil if url.blank?

    match = url.match(%r{instagram\.com/(p|reel|tv)/})
    return nil unless match

    POST_TYPE_MAP[match[1]]
  end

  # Normalize any Instagram content URL to canonical format
  # Uses https://instagram.com (no www, no trailing slash) to match ContentSource.canonicalize_url
  def self.normalize_url(url)
    post_id = extract_post_id(url)
    type = post_type(url)
    return nil unless post_id && type

    path_segment = POST_TYPE_MAP.key(type)
    "https://instagram.com/#{path_segment}/#{post_id}"
  end
end
