# Detects Threads URLs and extracts post IDs
#
# Supports Threads URL formats (both threads.net and threads.com):
#   - threads.net/@user/post/POST_ID    (standard post URLs)
#   - threads.com/@user/post/POST_ID    (alternate domain)
#   - www.threads.net/@user/post/POST_ID
#   - threads.net/t/POST_ID             (short post URLs)
#   - www.threads.com/t/POST_ID
#
# Does NOT match:
#   - threads.net/@user                  (profile URLs)
#   - threads.net/search                 (search page)
#
class ThreadsUrlDetector
  # Threads post IDs are alphanumeric (typically base62-encoded)
  POST_ID_PATTERN = /([a-zA-Z0-9_-]{8,})/

  # Match both threads.net and threads.com (Meta uses both, they redirect to each other)
  DOMAIN_PATTERN = /threads\.(?:net|com)/

  THREADS_URL_PATTERNS = [
    # Standard post URLs: threads.net/@user/post/POST_ID or threads.com/@user/post/POST_ID
    %r{(?:https?://)?(?:www\.)?#{DOMAIN_PATTERN}/@[^/]+/post/#{POST_ID_PATTERN}},
    # Short post URLs: threads.net/t/POST_ID or threads.com/t/POST_ID
    %r{(?:https?://)?(?:www\.)?#{DOMAIN_PATTERN}/t/#{POST_ID_PATTERN}}
  ].freeze

  # Check if URL is a Threads post URL
  def self.threads_url?(url)
    return false if url.blank?

    THREADS_URL_PATTERNS.any? { |pattern| url.match?(pattern) }
  end

  # Extract post ID from Threads URL
  # Returns nil if not a valid Threads post URL
  def self.extract_post_id(url)
    return nil if url.blank?

    THREADS_URL_PATTERNS.each do |pattern|
      match = url.match(pattern)
      return match[1] if match
    end

    nil
  end

  # Normalize any Threads post URL to canonical format
  # Uses https://threads.net (no www) to match ContentSource.canonicalize_url
  def self.normalize_url(url)
    post_id = extract_post_id(url)
    return nil unless post_id

    "https://threads.net/t/#{post_id}"
  end
end
