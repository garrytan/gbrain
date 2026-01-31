# Detects YouTube URLs and extracts video IDs
#
# Supports all YouTube URL formats:
#   - youtube.com/watch?v=VIDEO_ID
#   - www.youtube.com/watch?v=VIDEO_ID
#   - m.youtube.com/watch?v=VIDEO_ID
#   - youtube.com/v/VIDEO_ID
#   - youtube.com/embed/VIDEO_ID
#   - youtube.com/shorts/VIDEO_ID
#   - youtu.be/VIDEO_ID
#   - youtube-nocookie.com/embed/VIDEO_ID
#
class YoutubeUrlDetector
  # YouTube video IDs are always 11 characters: a-z, A-Z, 0-9, -, _
  VIDEO_ID_PATTERN = /([a-zA-Z0-9_-]{11})/

  YOUTUBE_URL_PATTERNS = [
    # Standard watch URLs (with optional www/m prefix)
    %r{(?:https?://)?(?:www\.|m\.)?youtube\.com/watch\?(?:[^&]*&)*v=#{VIDEO_ID_PATTERN}},
    # Shortened embed style: youtube.com/v/VIDEO_ID
    %r{(?:https?://)?(?:www\.|m\.)?youtube\.com/v/#{VIDEO_ID_PATTERN}},
    # Embed URLs
    %r{(?:https?://)?(?:www\.|m\.)?youtube\.com/embed/#{VIDEO_ID_PATTERN}},
    # Shorts
    %r{(?:https?://)?(?:www\.|m\.)?youtube\.com/shorts/#{VIDEO_ID_PATTERN}},
    # Short URLs: youtu.be/VIDEO_ID
    %r{(?:https?://)?youtu\.be/#{VIDEO_ID_PATTERN}},
    # Privacy-enhanced embed (no cookies)
    %r{(?:https?://)?(?:www\.)?youtube-nocookie\.com/embed/#{VIDEO_ID_PATTERN}}
  ].freeze

  # Check if URL is a YouTube URL (any format)
  def self.youtube_url?(url)
    return false if url.blank?

    YOUTUBE_URL_PATTERNS.any? { |pattern| url.match?(pattern) }
  end

  # Extract video ID from YouTube URL
  # Returns nil if not a valid YouTube URL
  def self.extract_video_id(url)
    return nil if url.blank?

    YOUTUBE_URL_PATTERNS.each do |pattern|
      match = url.match(pattern)
      return match[1] if match
    end

    nil
  end

  # Normalize any YouTube URL to canonical format
  # Returns https://www.youtube.com/watch?v=VIDEO_ID
  def self.normalize_url(url)
    video_id = extract_video_id(url)
    return nil unless video_id

    "https://www.youtube.com/watch?v=#{video_id}"
  end

  # Build an embed URL for a video ID
  def self.embed_url(video_id)
    return nil if video_id.blank?

    "https://www.youtube.com/embed/#{video_id}"
  end

  # Build a thumbnail URL for a video ID
  # Quality options: default, hqdefault, mqdefault, sddefault, maxresdefault
  def self.thumbnail_url(video_id, quality: :hqdefault)
    return nil if video_id.blank?

    "https://img.youtube.com/vi/#{video_id}/#{quality}.jpg"
  end
end
